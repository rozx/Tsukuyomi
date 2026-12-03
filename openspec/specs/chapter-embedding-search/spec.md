# chapter-embedding-search Specification

## Purpose
定义章节语义检索：章节按规则切块并嵌入存储，内容变更后防抖重算，模型变化或首次启动时补齐 backlog，通过 `query_chapter` 工具混合打分检索章节，并提供批量嵌入进度 UI。
## Requirements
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

### Requirement: query_chapter AI tool

The system SHALL expose an AI tool named `query_chapter` that performs hybrid (semantic + keyword) search over a book's chapter embeddings.

#### Scenario: Tool schema

- **GIVEN** the AI task supports book tools
- **WHEN** the tool set is registered
- **THEN** `query_chapter` accepts `{ query: string, limit?: number }` with default `limit` of 5
- **AND** the tool is scoped to the current book via the handler's injected `bookId`

#### Scenario: Hybrid ranking pipeline

- **GIVEN** a user-provided natural-language query
- **WHEN** `query_chapter` executes
- **THEN** the query is embedded using the same model/version as the stored chunks
- **AND** for each chapter the system computes a `total` score per the "Hybrid scoring for chapter retrieval" requirement
- **AND** the top `limit` chapters are returned ordered by descending `total`

#### Scenario: Response shape

- **GIVEN** a successful hybrid search
- **WHEN** building the tool response
- **THEN** each match returns `{ chapter_id, title, score, preview }`
- **AND** `score` is the hybrid `total` (range `[0, 1]`)
- **AND** `preview` is the `textSnippet` of the highest-scoring content chunk in that chapter (or the title chunk's snippet when no content chunks exist)
- **AND** the response is a JSON-serializable object

#### Scenario: Embedding service unavailable

- **GIVEN** the embedding service is not ready or has failed to load
- **WHEN** `query_chapter` is invoked
- **THEN** the tool returns a structured error indicating the service is unavailable
- **AND** the tool does not crash the surrounding AI task

#### Scenario: All chunks are stale (model version mismatch)

- **GIVEN** every chunk in the book has a `model` field different from the current `MODEL_VERSION`
- **WHEN** `query_chapter` is invoked
- **THEN** the tool returns a structured error indicating the chapter vector space is being rebuilt
- **AND** the error message instructs the user to retry later or check the rebuild progress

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

### Requirement: Title chunk for chapter heading semantics

Title text SHALL resolve from the same target language used for the content cache, falling back to the original title when that language has no translation; title chunk metadata SHALL identify that language.

The system SHALL embed each chapter's title together with its first paragraph as a dedicated `title` chunk, distinct from the content chunks, to support title-driven and theme-driven semantic queries.

#### Scenario: Compose title chunk input

- **GIVEN** a chapter with a non-empty title and at least one non-empty paragraph
- **WHEN** the system embeds the chapter
- **THEN** the title chunk's embedding input SHALL be `[章] ${chapterTitle}\n\n${firstNonEmptyParagraphText}` truncated to 300 characters
- **AND** "first non-empty paragraph" SHALL skip leading empty/whitespace-only paragraphs
- **AND** the volume title SHALL NOT be included in the embedding input (it is reserved for the keyword channel)

#### Scenario: Title chunk persistence

- **WHEN** a title chunk is persisted
- **THEN** the record SHALL have `kind: 'title'`, `chunkIndex: 0`
- **AND** the record SHALL be keyed by `${chapterId}:title:0`
- **AND** the record SHALL include the same `chapterId`, `bookId`, 256-dimensional `vector`, `textSnippet` (first 200 chars of the embedded text), `model`, `updatedAt` fields as content chunks

#### Scenario: Chapter without paragraphs

- **GIVEN** a chapter with no non-empty paragraphs
- **WHEN** the system attempts to embed the chapter
- **THEN** no title chunk SHALL be persisted for that chapter
- **AND** the absence is not treated as an error

#### Scenario: Chapter with paragraphs but empty title

- **GIVEN** a chapter whose title is empty or whitespace-only
- **WHEN** the system embeds the chapter
- **THEN** the title chunk's embedding input SHALL be only `${firstNonEmptyParagraphText}` (no `[章]` prefix when title is missing)
- **AND** the title chunk SHALL still be persisted for content-driven heading retrieval

### Requirement: Online TF-IDF weighting for keyword scoring

The system SHALL compute per-query unit IDF weights online from the loaded book chunks and apply them in keyword scoring, replacing the fixed `PROPER_NOUN_BOOST` for non-identifier units in the chapter retrieval path.

#### Scenario: IDF computation per query

- **GIVEN** a query Q and the book's loaded chunks (content + title) for `queryChapters`
- **WHEN** the system computes IDF
- **THEN** for every non-identifier unit in `extractQueryUnits(Q)`, the system SHALL count `df` = number of distinct chapters whose ANY chunk's `textSnippet` contains the unit (case-insensitive)
- **AND** `idf = log((N+1) / (df+1)) / log(N+1)` where `N` is the total number of chapters with chunks
- **AND** the resulting weights map SHALL be in the range `[0, 1]`, with rare units close to 1 and units appearing in every chapter close to 0
- **AND** identifier units (Arabic / Chinese numerals / circled / Roman) SHALL NOT receive an IDF entry — they continue to use `IDENTIFIER_BOOST`

#### Scenario: IDF weight applied as unit multiplier

- **GIVEN** a query unit U with computed `idf` weight, AND a hit (`unitScore > 0`) in the haystack
- **WHEN** the per-unit multiplier is selected
- **THEN** the multiplier SHALL be `0.5 + 1.5 × idf`, mapping idf 0→0.5× (suppress common words) and idf 1→2.0× (boost rare words)
- **AND** the multiplier SHALL be applied via `unitScore = min(1, unitScore × multiplier)` (clamp at 1)

#### Scenario: Multiplier priority is mutually exclusive

- **GIVEN** a query unit U
- **WHEN** the per-unit multiplier is selected
- **THEN** priority SHALL be: identifier → idfWeights → properNouns (each takes precedence over the next; **no compounding**)
- **AND** when both `idfWeights` and `properNouns` would apply, only `idfWeights` is used (data-driven supersedes config-driven for the chapter retrieval path)
- **AND** when neither IDF nor properNouns apply, multiplier defaults to 1 (raw match score)

### Requirement: Identifier-aware keyword extraction and mismatch penalty

The system SHALL recognize chapter / volume identifiers (Arabic numerals, Chinese numerals, circled numbers ① – ⑳, Roman numerals Ⅰ – Ⅹ) as a distinct strong-signal class in keyword scoring, AND SHALL penalize chapters whose title misses identifiers that appear in the query.

#### Scenario: Single-character identifiers are emitted as keyword units

- **GIVEN** a query containing a circled number such as `⑥` or a Roman numeral such as `Ⅴ`
- **WHEN** the system extracts query units for keyword scoring
- **THEN** the identifier character SHALL be emitted as its own unit despite being one character long
- **AND** the partial-match routine SHALL accept length-1 units via direct `includes` check (the `length >= 2` filter SHALL apply only to general CJK / alphanumeric runs)

#### Scenario: Identifier hits are boosted above proper-noun hits

- **GIVEN** a query unit that satisfies `isIdentifierUnit` (Arabic / Chinese numeral / circled / Roman) AND that hits the haystack
- **WHEN** the per-unit score is computed
- **THEN** the unit's match score SHALL be multiplied by `IDENTIFIER_BOOST = 3.0` and clamped to `[0, 1]`
- **AND** when the same unit also matches the proper-noun set, the boost taken SHALL be `max(IDENTIFIER_BOOST, PROPER_NOUN_BOOST)`, not the product (no compounding)

#### Scenario: Chapter missing query identifier is penalized

- **GIVEN** a query that contains at least one identifier (extracted via the same identifier rules) AND a candidate chapter
- **WHEN** the candidate chapter's title (chapter title + volume title, lowercased) does NOT contain ALL of those identifiers
- **THEN** that chapter's `total` score SHALL be multiplied by `IDENTIFIER_MISMATCH_PENALTY = 0.3`
- **AND** when the title contains all identifiers, no penalty SHALL be applied
- **AND** when the query contains no identifiers, no penalty path SHALL be reached (regression guarantee for non-numeric queries)

### Requirement: Chapter chunks use a separate version identifier

The system SHALL track chapter chunks under a `CHAPTER_MODEL_VERSION` distinct from the shared `MODEL_VERSION`, so that chunking-strategy changes (target size, splitting rules) trigger chapter re-embedding without invalidating memory embeddings.

#### Scenario: Chapter chunks store CHAPTER_MODEL_VERSION

- **WHEN** the system writes a chapter chunk via `writeChunksForChapter`
- **THEN** the `model` field SHALL be `${MODEL_VERSION}@${CHAPTER_CHUNK_LAYOUT_VERSION}` (e.g., `gte-multilingual-base@256@mean@cs400`)
- **AND** memory embeddings continue to write `model: MODEL_VERSION` (no chunking suffix)

#### Scenario: queryChapters and backlog scan compare against CHAPTER_MODEL_VERSION

- **WHEN** filtering chunks for query or detecting stale records
- **THEN** the comparison SHALL use `CHAPTER_MODEL_VERSION` (not the bare `MODEL_VERSION`)
- **AND** chunks with old chunking layout SHALL be treated as stale and re-enqueued by the backlog scan

### Requirement: Hybrid scoring for chapter retrieval

The system SHALL compute chapter retrieval scores by combining a population-aware semantic signal and a literal keyword signal, replacing the previous pure max-cosine ranking.

#### Scenario: Per-chunk semantic normalization

- **GIVEN** a query embedded with the current `MODEL_VERSION`
- **WHEN** the system computes raw cosine similarity for every chunk in the book (both `content` and `title` kinds whose `model` matches `MODEL_VERSION`)
- **THEN** the system SHALL z-score normalize the raw similarities across the entire chunk pool
- **AND** the normalized values SHALL be mapped to `[0, 1]` via `(z + Z_CLAMP) / (2 × Z_CLAMP)` clamped to the bounds, where `Z_CLAMP = 2`
- **AND** if there are fewer than 2 valid chunks, OR the standard deviation of raw cosines is below `SPREAD_FLOOR = 0.02`, the normalized semantic SHALL be 0 for the entire batch (signaling semantic-unusable, fall back to keyword-only)

#### Scenario: Per-chapter semantic aggregation (title vs content, content blends max with top-K mean)

- **GIVEN** the per-chunk normalized semantic values for a chapter
- **WHEN** the system aggregates to the chapter level
- **THEN** `content_semantic` SHALL be `α × content_max + (1 - α) × content_top3_mean` with `α = 0.6` (or 0 if there are no content chunks)
- **AND** `content_max` is the maximum normalized similarity over content chunks
- **AND** `content_top3_mean` is the mean of the top-`min(3, N)` content chunk normalized similarities
- **AND** the chapter's `semantic` score SHALL be `max(title_norm, content_semantic)`
- **AND** `title_norm` is the normalized similarity of that chapter's title chunk (0 if no title chunk exists)
- **AND** because `top3_mean ≤ max` within a chapter, max-of-three-tracks would never let the "broadly relevant" signal surface — the linear blend at the content level is what gives top3_mean real weight

#### Scenario: Per-chapter keyword scoring with alias-expanded query and proper-noun boost

- **GIVEN** a query string, a book with `terminologies` and `characterSettings` (each may have `aliases`), and a chapter with title `T`, optional volume title `V`, and content chunks with `textSnippet`
- **WHEN** the system computes the keyword signal
- **THEN** the system SHALL build an alias index from the book containing:
  - a `properNouns` set: every non-empty original name plus selected-target-language terminology, character and alias translation from the book; translations in other languages SHALL be excluded
  - `aliasGroups`: each terminology / character contributes one synonym group containing its original name forms and the requested target language's translated name forms
- **AND** the system SHALL alias-expand the query: for every group whose name forms appear as a substring of the original query, append all OTHER forms in the group to the query string (separated by spaces) so that a Chinese query mentioning "莉莉花园" also matches a chunk containing "リリーガーデン" (and vice versa)
- **AND** during keyword scoring, when a query unit (CJK run / alphanumeric word) is itself a member of `properNouns`, that unit's per-unit match score SHALL be multiplied by `PROPER_NOUN_BOOST = 2.0` and clamped to `[0, 1]`
- **AND** `title_kw` SHALL be the keyword score of the alias-expanded query against `"${T} ${V}".trim()` with proper-noun boost applied
- **AND** `content_kw` SHALL be `max over content chunks of` the keyword score of the alias-expanded query against `chunk.textSnippet` with proper-noun boost applied (0 if no content chunks)
- **AND** the chapter's `keyword` score SHALL be `min(1, title_kw + content_kw × 0.4)` — title and content hits add (capped at 1.0), so a chapter that hits in BOTH title and content scores higher than one that only hits title
- **AND** when the book has no terminologies and no characterSettings, the alias index is empty, alias-expansion is a no-op, no unit is boosted, and the keyword formula degrades to behave as before (title-only or content-only hits still score correctly)

#### Scenario: Final score and ranking

- **GIVEN** per-chapter `semantic` and `keyword` values
- **WHEN** the system computes the final ranking score
- **THEN** `total = 0.65 × semantic + 0.35 × keyword`
- **AND** chapters SHALL be ranked by `total` descending
- **AND** the top `limit` chapters SHALL be returned

#### Scenario: Preview selection

- **GIVEN** a chapter selected as a top match
- **WHEN** the response includes a `preview` field
- **THEN** the preview SHALL be the `textSnippet` of the highest-scoring **content** chunk in that chapter
- **AND** when no content chunks exist (only a title chunk), the preview SHALL be the title chunk's `textSnippet`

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

