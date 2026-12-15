# semantic-memory-embedding Specification

## Purpose
定义本地语义嵌入（`embedding-service.ts` + `embedding-queue.ts`）：基于 Transformers.js 在本机生成记忆与章节向量，异步排队批量处理，向量带版本号存储并在版本变化时重算，且只保存在本地、不参与远端同步。
## Requirements
### Requirement: Local embedding service

The system SHALL generate L2-normalized 384-dimensional mean-pooled embeddings locally in a Web Worker using `@huggingface/transformers` (dynamically imported) with `hotchpotch/bekko-embedding-v1-a25m`. On WebGPU, it SHALL apply the device-local `powerPreference` setting (default `'low-power'`, configurable to `'high-performance'`), keep at least 512 query-cache entries, and pace background `'document'` batches while allowing immediate `'query'` preemption.

#### Scenario: Vector version identifier

- **GIVEN** the embedding service is ready
- **WHEN** it reports its model version
- **THEN** the version string encodes model, dimensions, pooling, and raw-input mode (`bekko-embedding-v1-a25m@384@mean@raw`)
- **AND** memory vectors are tagged with that version plus the memory segmentation suffix (`@ms2`)

#### Scenario: WebGPU initialization uses low-power preference

- **GIVEN** WebGPU is available and no custom WebGPU power preference has been saved on the device
- **WHEN** `EmbeddingRuntime.init()` probes the adapter and initializes `@huggingface/transformers`
- **THEN** `navigator.gpu.requestAdapter` SHALL be invoked with `{ powerPreference: 'low-power' }` first
- **AND** `env.backends.onnx.webgpu.powerPreference` SHALL be set to `'low-power'` before pipeline creation

#### Scenario: WebGPU initialization honors high-performance preference

- **GIVEN** WebGPU is available and the device-local WebGPU power preference is set to `'high-performance'`
- **WHEN** `EmbeddingRuntime.init('high-performance')` or `EmbeddingService.init()` runs
- **THEN** `navigator.gpu.requestAdapter` SHALL be invoked with `{ powerPreference: 'high-performance' }` first
- **AND** `env.backends.onnx.webgpu.powerPreference` SHALL be set to `'high-performance'` before pipeline creation

#### Scenario: Changing WebGPU power preference in settings recreates active worker without syncing

- **GIVEN** the user opens desktop Embedding settings with local embedding enabled
- **WHEN** the user switches the WebGPU power preference between `'low-power'` and `'high-performance'`
- **THEN** the preference SHALL be saved locally on the device (`localStorage`) without modifying synced `AppSettings`
- **AND** if `EmbeddingService` is not idle, it SHALL dispose the existing Worker and initialize a fresh Worker with the new preference
- **AND** if `EmbeddingService` is idle, it SHALL NOT trigger model download or warmup automatically

### Requirement: Global local-embedding switch

`settings.enableLocalEmbedding` SHALL gate all local embedding work and SHALL default to off.

#### Scenario: Switch is off

- **GIVEN** `enableLocalEmbedding` is `false`
- **WHEN** the app starts or embedding jobs are enqueued
- **THEN** the model is not downloaded or warmed up
- **AND** queued jobs are kept but not processed until the switch is turned on
- **AND** memory scoring runs in fallback mode and `query_chapter` reports the feature as disabled

### Requirement: Asynchronous embedding queue

`EmbeddingQueue` SHALL embed memories and chapters in the background without blocking the UI, with exact in-flight tracking, strict count conservation, per-kind ETA estimation, accurate failure accounting, coalesced backlog scans, cross-tab single-runner coordination, and an independent foreground-task gate (`applyTaskGate`) that pauses background embedding while chapter translation, polishing, or proofreading tasks are actively running.

#### Scenario: Memory batching

- **GIVEN** memories waiting in the queue
- **WHEN** the queue runs
- **THEN** each memory's summary is embedded as its own segment and its content is split into at most 12 short segments using the shared `buildMemorySegments` helper
- **AND** segments are embedded in batches of 8 and the vectors are written back to the memory with the current version

#### Scenario: Chapter jobs

- **GIVEN** a chapter waiting in the queue
- **WHEN** the queue runs
- **THEN** the chapter is embedded on its own by `ChapterEmbeddingService`, never mixed into a memory batch

#### Scenario: Deduplication across pending and in-flight items

- **GIVEN** an item (memory or chapter) is currently in `inFlight` being embedded
- **WHEN** a backlog scan attempts to enqueue the same item with `force: false`
- **THEN** the duplicate backlog entry SHALL be ignored without incrementing `total`
- **AND** if a mutation or forced rebuild enqueues the same item while it is in `inFlight`, the queue SHALL mark at most one follow-up pass (preserving `force: true` if requested) instead of pushing duplicate entries

#### Scenario: Progress count conservation across in-flight, requeue, failure, and cancel

- **GIVEN** items are enqueued, moved to `inFlight`, completed, failed, requeued, or cancelled
- **WHEN** `EmbeddingQueue.getProgress()` is inspected
- **THEN** `total === completed + failed + inFlight + pending` and `remaining === inFlight + pending` SHALL hold for both the overall queue and each kind's breakdown
- **AND** when the last remaining item starts processing, `remaining` SHALL stay `1` until it finishes rather than dropping to `0` prematurely
- **AND** when `cancelMemory` or `cancelChapter` empties the queue while nothing is in flight, session counters and timings SHALL reset and `idle` SHALL be dispatched

#### Scenario: Failures and null vectors are never counted as completed

- **GIVEN** a memory batch receives `null` vectors from `EmbeddingService.embedBatch` while the service remains ready, or a chapter/memory batch throws a non-worker-disconnect error
- **WHEN** the batch concludes
- **THEN** failed items SHALL increment `failed` (not `completed`) and emit an `error` event
- **AND** if `EmbeddingService` disconnected or reloaded mid-batch, items SHALL be requeued to the front without inflating `total`

#### Scenario: Per-kind ETA estimation

- **GIVEN** the queue contains both memory and chapter items
- **WHEN** `estimateEtaMs()` computes ETA
- **THEN** memory and chapter batch timings SHALL be tracked in separate sliding windows
- **AND** ETA SHALL be estimated per kind against each kind's `remaining` count (`pending + inFlight`) and summed; if a kind has remaining items but no timing samples yet, ETA SHALL return `null` instead of extrapolating from the other kind's duration

#### Scenario: Concurrent backlog scans for the same book are coalesced

- **GIVEN** `enqueueBacklog(bookId)`, `enqueueChapterBacklog(bookId)`, or `enqueueAllChaptersForRecompute(bookId)` is already scanning `bookId`
- **WHEN** the same scan method is invoked again for `bookId` before the first scan resolves
- **THEN** the second call SHALL reuse the in-flight scan promise instead of opening duplicate IndexedDB scans

#### Scenario: Cross-tab single-runner execution and refresh broadcast

- **GIVEN** multiple browser tabs are open on the same origin with Web Locks available
- **WHEN** more than one tab attempts to run `EmbeddingQueue`
- **THEN** execution SHALL acquire a per-run exclusive Web Lock (`tsukuyomi:embedding-queue-runner`) so only one tab performs inference and writes at a time
- **AND** completed batches SHALL notify peer tabs via BroadcastChannel so their UI stats refresh automatically
- **AND** when a peer tab later acquires the lock, already-fresh chapters/memories SHALL be skipped idempotently without re-running model inference

#### Scenario: Progress and completion events

- **GIVEN** the queue is processing jobs
- **WHEN** a batch completes
- **THEN** progress events with memory and chapter counts are emitted
- **AND** each embedded memory dispatches an `embedding-updated` memory change event

#### Scenario: Foreground translation task gate defers background embedding

- **GIVEN** `EmbeddingQueue` has pending memory or chapter items and `userPaused` is `false`
- **WHEN** `EmbeddingQueue.applyTaskGate(true)` is called because a foreground translation, polish, or proofreading task is running
- **THEN** `getProgress()` SHALL report `taskGated: true`, `paused: true`, and `userPaused: false`
- **AND** the queue SHALL NOT start new background batches while `taskGated` is `true`
- **AND** when `EmbeddingQueue.applyTaskGate(false)` is called after foreground tasks end, the queue SHALL automatically resume consuming pending items unless `userPaused` or `syncGated` is `true`

### Requirement: Stale embedding detection

A memory's embeddings SHALL be treated as stale when they are missing, were produced by a different version, or have fewer vectors than the expected segment count produced by the shared `buildMemorySegments` helper; modifying a memory's text SHALL clear stale embeddings atomically within the write transaction.

#### Scenario: Version changed

- **GIVEN** a memory embedded with an older version string
- **WHEN** the backlog is scanned
- **THEN** the memory is enqueued again

#### Scenario: Long single-segment memory does not loop forever

- **GIVEN** a memory whose `summary` and `content` deduplicate to 1 segment in `buildMemorySegments` (for example identical 700-character `summary` and `content`, or empty `content` with a long `summary`) and already has 1 valid vector for `MEMORY_EMBEDDING_VERSION`
- **WHEN** `isMemoryEmbeddingStale` evaluates that memory
- **THEN** it SHALL return `false` and SHALL NOT repeatedly re-enqueue the memory

#### Scenario: Memory text update clears old embeddings atomically

- **GIVEN** an existing memory with current-version embeddings
- **WHEN** `MemoryService.updateMemory` or `MemoryService.createMemoryWithId` modifies its `content` or `summary`
- **THEN** the persisted IndexedDB record SHALL clear `embeddings` and `embeddingModel` inside the same write transaction before enqueuing recomputation
- **AND** if the page reloads before the in-memory queue finishes, the next backlog scan SHALL detect the memory as missing embeddings and recompute it
- **AND** if `content` and `summary` did not change, existing `embeddings` and `embeddingModel` SHALL be preserved in both IndexedDB and in-memory caches

### Requirement: Embeddings excluded from remote sync

Embedding vectors SHALL stay local.

#### Scenario: Uploading memories

- **GIVEN** memories with `embeddings` and `embeddingModel`
- **WHEN** data is uploaded to the sync backend
- **THEN** those fields (and translation `memoryScoreBreakdown`) are stripped from the payload
- **AND** each device recomputes embeddings locally

### Requirement: Memory panel queue progress banner

The memory panel's embedding progress banner SHALL display memory-specific queue progress (`breakdown.memory`) rather than mixing chapter or combined queue totals, and its pause/resume toggle SHALL reflect `userPaused`.

#### Scenario: Chapter jobs running do not pollute memory panel banner

- **GIVEN** the embedding queue is only processing chapter embeddings (`breakdown.memory.remaining === 0`, `breakdown.chapter.remaining > 0`)
- **WHEN** the user views the Memory panel
- **THEN** the memory queue progress banner SHALL NOT display chapter progress as memory progress

#### Scenario: Memory jobs show memory-only counts and percentage

- **GIVEN** the embedding queue has 10 memory items and 50 chapter items queued
- **WHEN** the user views the Memory panel
- **THEN** the progress banner SHALL display progress computed strictly from `breakdown.memory` (`completed` / `total`)
- **AND** clicking pause/resume SHALL toggle `userPaused` without being confused by `syncGated`

