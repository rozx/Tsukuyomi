# chapter-embedding-search Spec Delta

## MODIFIED Requirements

### Requirement: Batch embeddings popup UI

The system SHALL surface chapter and memory embedding progress and actions in the task center's "Background · Embeddings" section using `inspectBookChapters` as the single source of truth (excluding empty chapters and orphaned chunks), showing live session progress during rebuilds/backfills, and showing an independent deferral notice when `taskGated` is active.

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

#### Scenario: Queue held by active translation tasks

- **GIVEN** one or more chapter translation, polish, or proofreading tasks are running and have task-gated the embedding queue (`taskGated: true`, `syncGated: false`)
- **WHEN** the background embeddings section renders
- **THEN** it shows a localized deferral notice indicating embedding will resume after translation finishes
- **AND** the user's manual pause toggle continues to reflect `userPaused` independently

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
