## MODIFIED Requirements

### Requirement: Chapter chunk embedding storage

The system SHALL store per-chapter embeddings as multiple chunk vectors in a dedicated IndexedDB object store independent from the Book / Chapter object graph. Each chunk SHALL be tagged with a `kind` discriminator distinguishing title chunks from content chunks, and SHALL store `targetLanguage`, `inputSignature`, and optional `semanticSignature` metadata to separate vector validity from localized preview/keyword freshness.

#### Scenario: Store chunk vector with metadata

- **GIVEN** a chapter has been processed by the embedding pipeline
- **WHEN** a chunk vector is persisted
- **THEN** the record includes `chapterId`, `bookId`, `kind` (`'content' | 'title'`), `chunkIndex`, 384-dimensional `vector`, `textSnippet` of the chunk's first 200 characters, `model` (`CHAPTER_MODEL_VERSION`), `targetLanguage`, `inputSignature`, `semanticSignature`, and `updatedAt` timestamp
- **AND** the record is keyed by `${chapterId}:${kind}:${chunkIndex}`
- **AND** the store exposes indexes `by-chapterId` and `by-bookId` for efficient lookup

#### Scenario: Backward compatibility for legacy records without semanticSignature

- **GIVEN** existing chapter chunks in IndexedDB were written before `semanticSignature` was introduced, and their `model`, `targetLanguage`, `inputSignature`, and chunk structure still match the current chapter state
- **WHEN** the system checks whether the chapter is stale or scans backlog
- **THEN** those chunks SHALL be treated as fresh and SHALL NOT trigger a library-wide recomputation solely due to missing `semanticSignature`

#### Scenario: Schema migration from v10 to v11

- **GIVEN** an existing IndexedDB at version 10 with `chapter-embeddings` records keyed by `${chapterId}:${chunkIndex}` and lacking the `kind` field
- **WHEN** the database opens at version 11
- **THEN** the upgrade transaction SHALL iterate every existing record
- **AND** assign `kind: 'content'` to each
- **AND** rewrite each under the new key `${chapterId}:content:${chunkIndex}`
- **AND** the `by-chapterId` and `by-bookId` indexes SHALL continue to function (field names unchanged)
- **AND** the entire migration SHALL execute within a single upgrade transaction; any failure rolls back to v10

#### Scenario: Embeddings are not part of book serialization

- **GIVEN** chapter embeddings exist in the local database
- **WHEN** the system serializes a book for Gist sync or JSON export
- **THEN** chapter embeddings SHALL NOT be included in the serialized output
- **AND** no embedding data leaves the device via sync

### Requirement: Chunk segmentation rules

The system SHALL split chapter content into chunks along paragraph boundaries based on original text length with a target size of approximately 100 characters (`CHUNK_TARGET_CHARS = 100`).

#### Scenario: Accumulate paragraphs up to target size

- **GIVEN** a chapter with multiple paragraphs
- **WHEN** building chunks
- **THEN** the system accumulates paragraphs until the running original-text character count reaches or exceeds `CHUNK_TARGET_CHARS` (100)
- **AND** the next paragraph starts a new chunk
- **AND** individual paragraphs are never split across chunks

#### Scenario: Oversized paragraph becomes a single chunk

- **GIVEN** a paragraph whose text exceeds `CHUNK_TARGET_CHARS`
- **WHEN** building chunks
- **THEN** the paragraph occupies its own chunk
- **AND** no chunk merging or truncation is performed at the paragraph level

### Requirement: Embedding input composition

The system SHALL compose each `content` chunk's semantic embedding input from original paragraph text (falling back to the target language's selected translation only when original text is empty), while composing `textSnippet` from original text plus the target language's selected translation for keyword search and preview. The system SHALL compute `semanticSignature` solely from the semantic embedding inputs (`batchInputs`), and `inputSignature` from target language, semantic inputs, content snippets, and title snippet.

#### Scenario: Paragraph has selected translation

- **GIVEN** a paragraph with non-empty original text and a non-empty language-specific selection pointing to a translation in that same target language
- **WHEN** composing a content chunk
- **THEN** the semantic embedding input uses only `${originalText}`
- **AND** the preview/keyword snippet uses `${originalText}\n${selectedTranslationText}` truncated to 200 characters
- **AND** translations in other languages SHALL be excluded

#### Scenario: Paragraph lacks translation

- **GIVEN** a paragraph with no translation or an empty selected translation
- **WHEN** composing a content chunk
- **THEN** both semantic input and snippet use `${originalText}`
- **AND** the chapter remains searchable via original-language queries

### Requirement: Debounced embedding update on content change

The system SHALL maintain chapter embeddings accurately and minimally in response to chapter edits: only chapters whose cache is actually stale or missing SHALL be marked dirty, metadata-only changes with unchanged semantic inputs SHALL refresh snippets in place without re-running model inference, and non-forced `embedChapter` calls SHALL skip chapters whose cache is already fresh.

#### Scenario: Chapter original text or original title changes

- **GIVEN** a paragraph's original `text` or a chapter's original title is modified
- **WHEN** the change is persisted
- **THEN** the system reconciles that chapter's cache, removes stale chunks whose `semanticSignature` no longer matches, and marks only that chapter dirty
- **AND** the chapter enters a 60-second debounce window, extended on subsequent edits
- **AND** on window expiry the chapter is enqueued for re-embedding

#### Scenario: Translation text or translated chapter title changes with unchanged original text

- **GIVEN** a chapter already has current-version chunks with a matching `semanticSignature` and complete chunk layout (content count and title chunk)
- **WHEN** a paragraph translation, translation selection, or chapter title translation changes while original text and original title remain unchanged
- **THEN** the system SHALL atomically refresh `textSnippet`, `targetLanguage`, `inputSignature`, and `updatedAt` in place while preserving existing vectors
- **AND** the chapter SHALL NOT be marked dirty for model re-inference

#### Scenario: Single chapter title or metadata edit does not dirty other chapters

- **GIVEN** a book with multiple embedded chapters
- **WHEN** `BookService.editTitle` updates one chapter's title, moves a chapter, or edits chapter instructions
- **THEN** maintenance SHALL target only that single chapter
- **AND** untouched chapters in the book SHALL NOT be marked dirty or re-embedded

#### Scenario: Volume title edit does not dirty chapter embeddings

- **GIVEN** a book with embedded chapters
- **WHEN** `BookService.editTitle` updates a volume title (`edit.kind === 'volume'`)
- **THEN** the full-text index SHALL be invalidated
- **AND** no chapter SHALL be marked dirty or re-embedded

#### Scenario: No-op paragraph translation save does not dirty chapter

- **GIVEN** `BookService.editParagraphTranslations` or `BookService.editParagraphTranslationGroups` produces no actual persisted changes
- **WHEN** the operation completes
- **THEN** unchanged chapters SHALL NOT be marked dirty or re-embedded

#### Scenario: Non-forced embedChapter is idempotent

- **GIVEN** a chapter already has fresh chunks matching `CHAPTER_MODEL_VERSION`, current `targetLanguage`, `inputSignature`, and complete chunk layout
- **WHEN** `ChapterEmbeddingService.embedChapter(chapterId)` runs without `force: true`
- **THEN** the system SHALL return without invoking `EmbeddingService.embedBatch`
- **AND** when invoked with `force: true` (explicit rebuild), it SHALL recompute and replace all chunks for that chapter

#### Scenario: Chapter deleted

- **GIVEN** a chapter is deleted
- **WHEN** the deletion is persisted
- **THEN** all embedding records whose `chapterId` matches are removed from the store
- **AND** any pending debounce timers and queue entries for that chapter are cancelled

### Requirement: Backlog scan on model change or first launch

The system SHALL inspect all chapters of a book in a single batched database read (`inspectBookChapters`), skip empty chapters that have no embeddable text, refresh metadata-only mismatches in place when vectors are reusable, and enqueue only chapters that genuinely require model inference.

#### Scenario: First load of a book after feature adoption

- **GIVEN** a book whose non-empty chapters have no embeddings yet
- **WHEN** the book detail page loads or switches to another book
- **THEN** the system inspects the book in a single batched transaction
- **AND** non-empty chapters without embeddings are enqueued in background

#### Scenario: Empty chapters are never re-enqueued

- **GIVEN** a book containing chapters with no paragraphs or only whitespace paragraphs (`batchInputs.length === 0`)
- **WHEN** backlog scan or forced chapter rebuild runs
- **THEN** those empty chapters SHALL NOT be enqueued
- **AND** repeated book loads or manual backfill clicks SHALL NOT re-enqueue them

#### Scenario: Embedding model version upgrade

- **GIVEN** the persisted chunk records have a `model` field different from `CHAPTER_MODEL_VERSION`
- **WHEN** a book is opened or scanned
- **THEN** non-empty chapters with stale chunks are enqueued for re-embedding
- **AND** stale records are replaced atomically per chapter on completion

#### Scenario: Missing title chunk after backfill

- **GIVEN** a chapter with up-to-date content chunks (matching `CHAPTER_MODEL_VERSION`) but lacking a title chunk
- **WHEN** the backlog scan runs
- **THEN** if the chapter has at least one non-empty paragraph (can produce a title chunk), the chapter SHALL be enqueued for full re-embedding
- **AND** chapters that genuinely have no non-empty paragraphs SHALL NOT be enqueued

#### Scenario: Translation-only mismatch discovered during backlog scan

- **GIVEN** a chapter whose chunks have matching `CHAPTER_MODEL_VERSION`, `semanticSignature`, and complete chunk layout, but stale `inputSignature` or `targetLanguage`
- **WHEN** backlog scan runs
- **THEN** the system SHALL refresh the chapter's chunk metadata (`textSnippet`, `targetLanguage`, `inputSignature`) in place without enqueuing model inference

### Requirement: Unified embedding queue scheduling

The system SHALL reuse the existing embedding queue to schedule both memory and chapter embeddings under a consistent state machine that tracks `pending`, `inFlight`, `completed`, `failed`, and `remaining` (`pending + inFlight`) counts with strict conservation (`total === completed + failed + inFlight + pending`).

#### Scenario: Queue accepts chapter targets with forced vs incremental mode

- **GIVEN** a chapter needs embedding or forced rebuild
- **WHEN** the embedding queue enqueues the chapter
- **THEN** the queue item identifies `kind: 'chapter'`, `id`, optional `bookId`, and `force` flag
- **AND** the queue processes memory and chapter items under the same pipeline warmup and pause/resume controls

#### Scenario: Progress event breakdown and conservation

- **GIVEN** the queue emits progress events while processing items
- **WHEN** UI subscribers consume the event
- **THEN** the event payload includes `total`, `completed`, `failed`, `inFlight`, `pending`, and `remaining` (`pending + inFlight`) for both the combined queue and per-kind `breakdown` (`memory` and `chapter`)
- **AND** `total === completed + failed + inFlight + pending` SHALL hold at every transition

### Requirement: Batch embeddings popup UI

The system SHALL surface chapter and memory embedding progress and actions in the "Background · Embeddings" section of the header task center (see `header-task-center`). Per-book chapter statistics SHALL use the exact same single source of truth as backlog inspection (`inspectBookChapters`), excluding empty chapters and orphaned chunks, and SHALL reflect live session progress during forced rebuilds and backfill scans.

#### Scenario: Popup shows accurate single-source chapter and memory stats

- **GIVEN** local embedding is enabled and the user opens the task center on a book detail page
- **WHEN** the background embeddings section is expanded
- **THEN** chapter stats report `embedded / embeddableTotal` and `stale` computed by the same rules as `findChaptersNeedingEmbedding` (checking `CHAPTER_MODEL_VERSION`, current book `targetLanguage`, `inputSignature`, and title chunk completeness, while excluding empty chapters and orphaned chunks)
- **AND** memory stats report `embedded / total` and `stale` using `isMemoryEmbeddingStale`

#### Scenario: Backfill action prevents duplicate concurrent scans

- **GIVEN** a book has chapters or memories lacking embeddings
- **WHEN** the user clicks "Backfill missing" in the background embeddings section
- **THEN** the action enters a scanning state until backlog discovery completes, preventing duplicate clicks
- **AND** if the user had manually paused the queue (and sync gate is not active), explicitly clicking backfill or rebuild resumes queue execution
- **AND** all missing or stale non-empty targets are enqueued

#### Scenario: Recompute all chapters shows live rebuild progress

- **GIVEN** the user chooses "Rebuild this book's chapter embeddings" from the section's overflow menu
- **WHEN** the forced rebuild runs
- **THEN** every non-empty chapter of the current book is enqueued with `force: true`
- **AND** the section displays the live queue session progress (`completed / total`, remaining count, and ETA) so rebuild progress is clearly visible even while previously embedded chapters remain at 100% in stored stats

#### Scenario: Opened outside a book page

- **GIVEN** local embedding is enabled and the user is not on a book detail page
- **WHEN** the user opens the task center
- **THEN** the background embeddings section shows only the global queue status (remaining count, the book and kind being processed, session progress, ETA) and a hint that per-book actions are available after opening a book

#### Scenario: Local embedding disabled

- **GIVEN** local embedding is disabled
- **WHEN** the user opens the task center
- **THEN** the background embeddings section is not rendered

#### Scenario: Pause and resume the embedding queue

- **GIVEN** the embedding queue has remaining items
- **WHEN** the user pauses or resumes from the section header
- **THEN** the embedding queue pauses or resumes, independently of the chapter task queue

#### Scenario: Queue held by cloud sync

- **GIVEN** a cloud sync is in progress and has gated the embedding queue
- **WHEN** the section renders
- **THEN** it shows that embedding is waiting for the sync to finish
- **AND** backfill/rebuild actions are disabled while sync-gated
- **AND** pressing resume does not start processing until the sync gate is released, while the user's own pause state is still recorded

#### Scenario: Stale vectors after a model version, language, or content mismatch

- **GIVEN** stored chapter or memory vectors are stale per the unified inspection rules
- **WHEN** the section renders
- **THEN** it shows how many vectors are stale with a "Rebuild" action that enqueues them
- **AND** clicking "Rebuild" hides the banner only while the resulting rebuild is active, reappearing if stale records remain after the queue finishes

#### Scenario: Test query from the overflow menu

- **GIVEN** the user is on a book detail page with local embedding enabled
- **WHEN** the user chooses "Test query" from the section's overflow menu
- **THEN** the system opens the test query dialog for the current book

#### Scenario: Model backend status lives in settings

- **WHEN** the user wants to see the active embedding backend (WebGPU or WASM) and the model / chapter model versions
- **THEN** the system shows them in the embedding settings, not in the task center

### Requirement: 章节检索缓存具有语言归属

章节向量、标题及片段缓存 SHALL 标记其目标语言及相关内容版本；每次查询现算的别名索引 SHALL 使用执行目标语言；仅匹配查询执行目标语言的缓存可参与检索。书籍目标语言改变后，若既有向量仍匹配当前模型版本、分块结构及 `semanticSignature`（原文未变），系统 SHALL 原子原地刷新目标语言与预览片段并保留向量，否则 SHALL 使不匹配缓存失效并通过现有后台队列重建；查询旧目标语言时 SHALL 明确返回重建/不可用状态而不泄漏其他语言片段。共享记忆向量 SHALL 保留。

#### Scenario: 目标语言变化后查询（原文未变且具备语义签名）

- **GIVEN** 缓存包含简中译文且已记录 `semanticSignature`，书籍目标已切英文
- **WHEN** 目标语言变更提交完成
- **THEN** 系统 SHALL 原子刷新缓存的 `targetLanguage` 为英文并更新英文 `textSnippet` 与 `inputSignature`，复用既有原文向量而不触发模型重推理
- **AND** 英文任务查询章节立即可用且不含简中片段
- **AND** 仍请求简中目标的旧任务查询 SHALL 返回 `CHAPTER_CACHE_REBUILDING` 而不借用英文缓存

#### Scenario: 目标语言变化后查询（旧缓存无语义签名或原文已变）

- **GIVEN** 缓存缺少 `semanticSignature` 或原文/模型版本已变化，书籍目标已切英文
- **WHEN** 英文任务查询章节
- **THEN** 旧缓存 SHALL 被失效并通过后台队列重建
- **AND** 重建完成前查询 SHALL 返回重建状态，不能把简中片段当作英文参考

#### Scenario: 旧任务仍查询旧目标

- **GIVEN** 英文任务仍在运行，书籍切繁中且缓存已刷新或重建为繁中
- **WHEN** 旧任务执行章节语义查询
- **THEN** SHALL 明确表示英文缓存不可用，并允许任务用原文及英文读取工具继续，不使用繁中缓存代替

#### Scenario: 旧语言计算晚于新语言完成

- **GIVEN** 英文向量开始计算后书籍切换繁中，新的繁中向量已完成
- **WHEN** 旧英文计算尝试提交
- **THEN** 系统 SHALL 核对语言和输入版本并丢弃过时结果，不覆盖当前繁中缓存
