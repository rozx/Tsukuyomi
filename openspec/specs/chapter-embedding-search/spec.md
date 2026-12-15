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
- **AND** `score` is the final hybrid `total` after any eligible reranking (range `[0, 1]`)
- **AND** `preview` is the `textSnippet` of the highest-scoring content chunk in that chapter (or the title chunk's snippet when no content chunks exist)
- **AND** the response is a JSON-serializable object

#### Scenario: Embedding service unavailable

- **GIVEN** the embedding service is not ready or has failed to load
- **WHEN** `query_chapter` is invoked
- **THEN** the tool returns a structured error indicating the service is unavailable
- **AND** the tool does not crash the surrounding AI task

#### Scenario: All chunks are stale (model version mismatch)

- **GIVEN** the book contains indexable content but no chunk matches the requested language, current input signature and either the current or explicitly compatible prior chapter layout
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

The system SHALL surface chapter and memory embedding progress and actions in the "Background · Embeddings" section of the header task center (see `header-task-center`). Per-book chapter statistics SHALL use the exact same single source of truth as backlog inspection (`inspectBookChapters`), excluding empty chapters and orphaned chunks, SHALL reflect live session progress during forced rebuilds and backfill scans, and SHALL show an independent deferral notice when `taskGated` is active.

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

### Requirement: Title chunk for chapter heading semantics

The displayed title SHALL use the requested target language with original-title fallback. The title record SHALL identify that language. Semantic inputs SHALL use the original heading and source text.

The system SHALL embed each chapter's title together with its first paragraph as a dedicated `title` chunk, distinct from the content chunks, to support title-driven and theme-driven semantic queries.

#### Scenario: Compose title chunk input

- **GIVEN** a chapter with a non-empty title and at least one non-empty paragraph
- **WHEN** the system embeds the chapter
- **THEN** the title chunk's embedding input SHALL be `[章] ${chapterTitle}\n\n${firstNonEmptyParagraphText}` truncated to 300 characters, using the original chapter title
- **AND** "first non-empty paragraph" SHALL skip leading empty/whitespace-only paragraphs
- **AND** the volume title SHALL NOT be included in the embedding input (it is reserved for the keyword channel)

#### Scenario: Title chunk persistence

- **WHEN** a title chunk is persisted
- **THEN** the record SHALL have `kind: 'title'`, `chunkIndex: 0`
- **AND** the record SHALL be keyed by `${chapterId}:title:0`
- **AND** the record SHALL include the same `chapterId`, `bookId`, 384-dimensional `vector`, `textSnippet` (up to 200 characters of the localized preview), `model`, `updatedAt` fields as content chunks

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

#### Scenario: 独立原标题和跨段摘录

- **WHEN** 为含非空原文的章节生成索引
- **THEN** 系统 SHALL 在原有标题与首段向量之外单独编码非空原标题和本地抽取的代表性段落
- **AND** 摘录 SHALL 在有足够内容时覆盖章首、中段与结尾，无需生成式模型
- **AND** 正文、标题和摘录 SHALL 作为同一版索引原子写入，不改变书籍同步格式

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

The system SHALL recognize chapter / volume identifiers (Arabic numerals, Chinese numerals, circled numbers ① – ⑳, Roman numerals Ⅰ – Ⅹ) as a distinct strong-signal class in keyword scoring, and SHALL apply the mismatch penalty only to identifiers denoting a chapter or volume. Standalone numbers, numbered chapter units and ordinal symbols qualify. Numerals inside names and ordinary phrases do not.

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

- **GIVEN** a query that contains at least one qualifying chapter or volume identifier AND a candidate chapter
- **WHEN** the candidate chapter's title (chapter title + volume title, lowercased) does NOT contain ALL of those identifiers
- **THEN** that chapter's `total` score SHALL be multiplied by `IDENTIFIER_MISMATCH_PENALTY = 0.3`
- **AND** when the title contains all identifiers, no penalty SHALL be applied
- **AND** when the query contains no identifiers, no penalty path SHALL be reached (regression guarantee for non-numeric queries)

#### Scenario: 人物头衔不触发章号惩罚

- **WHEN** 用户搜索“第三皇女御前断罪”或“三人目睹暴行”
- **THEN** 系统 SHALL NOT 因章节标题没有“三”而扣分或跳过模糊重排
- **AND** “第3章”仍 SHALL 触发显式章号处理

### Requirement: Chapter chunks use a separate version identifier

The system SHALL track chapter chunks under a `CHAPTER_MODEL_VERSION` distinct from the shared `MODEL_VERSION`, so that chunking-strategy changes (target size, splitting rules) trigger chapter re-embedding without invalidating memory embeddings.

#### Scenario: Chapter chunks store CHAPTER_MODEL_VERSION

- **WHEN** the system writes a chapter chunk via `writeChunksForChapter`
- **THEN** the `model` field SHALL be `${MODEL_VERSION}@${CHAPTER_CHUNK_LAYOUT_VERSION}` (e.g., `bekko-embedding-v1-a25m@384@mean@raw@cs100-overview-v3`)
- **AND** memory embeddings SHALL keep their own segmentation version independent of chapter layout

#### Scenario: queryChapters and backlog scan compare against CHAPTER_MODEL_VERSION

- **WHEN** filtering chunks for query or detecting stale records
- **THEN** the comparison SHALL use `CHAPTER_MODEL_VERSION` (not the bare `MODEL_VERSION`)
- **AND** chunks with old chunking layout SHALL be treated as stale and re-enqueued by the backlog scan

#### Scenario: Compatible index remains usable during backfill

- **GIVEN** 上一版 `cs100-source-v2` 分块与当前模型、查询语言及输入签名匹配
- **WHEN** 新版索引尚未补齐
- **THEN** 查询 SHALL 继续使用这些分块，其他模型、过期输入或其他目标语言的缓存不得参与查询

#### Scenario: Upgrade without redundant content inference

- **GIVEN** 上一版分块结构完整，向量非空，模型与语义签名匹配
- **WHEN** 执行增量升级
- **THEN** 系统 SHALL 复用正文和标题加首段的向量，只补算缺少的独立标题和摘录向量
- **AND** 强制重建时 SHALL 重新编码全部输入

### Requirement: Hybrid scoring for chapter retrieval

The system SHALL compute chapter retrieval scores by combining a population-aware semantic signal and a literal keyword signal, replacing the previous pure max-cosine ranking.

#### Scenario: Per-chunk semantic normalization

- **WHEN** 查询向量与全书有效分块进行比较
- **THEN** 系统 SHALL 在章节粒度聚合余弦相似度，再跨章节计算排名和语义置信度
- **AND** 缺失向量不得提供正向语义证据

#### Scenario: Per-chapter semantic aggregation (title vs content, content blends max with top-K mean)

- **WHEN** 章节有正文、标题或摘要证据
- **THEN** 正文信号 SHALL 等于最大值的 85% 加最高三块均值的 15%，不足三块按实际数量取均值，无正文则为零
- **AND** 章节初始语义信号 SHALL 取正文信号、原标题、标题与首段以及有效梗概或摘录相似度中的最大值
- **AND** 模糊查询的段落细化 SHALL 保留标题和摘要提供的独立证据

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
- **AND** the chapter keyword score SHALL be `min(1, title_kw + max(content_kw, summary_kw))`, with zero for an absent summary
- **AND** when the book has no terminologies and no characterSettings, the alias index is empty, alias-expansion is a no-op, no unit is boosted, and the keyword formula degrades to behave as before (title-only or content-only hits still score correctly)

#### Scenario: Final score and ranking

- **GIVEN** semantic rank weighted by confidence and keyword evidence weighted by rank
- **WHEN** the system computes the final ranking score
- **THEN** `total = 0.85 × semantic + 0.15 × keyword`
- **AND** the system SHALL apply identifier penalties, exact-title priority and eligible local reranking before sorting by final score
- **AND** up to `limit` eligible chapters SHALL be returned after quality filtering, without padding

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

### Requirement: 同书章节梗概

系统 SHALL 识别记忆正文中独占一行的 `@chapter <章节ID>`，只使用同一本书中与章节 ID 匹配的非空摘要。

#### Scenario: 使用明确关联的梗概

- **WHEN** 多条记忆指向同一章
- **THEN** 取最近修改的一条有效摘要，缺少修改时间时按创建时间比较，忽略其他书籍的记忆
- **AND** 该摘要 SHALL 参与关键词匹配和精排，当前记忆模型的摘要向量可用时还参与语义检索

#### Scenario: 关联记忆尚未嵌入

- **WHEN** 关联记忆向量尚未生成或使用了不同的模型版本
- **THEN** 系统 SHALL 使用章节摘录向量作为语义回退，不得使用旧记忆向量
- **AND** 当前版本的摘要向量补写后，后续查询 SHALL 能读取更新的证据

### Requirement: 精确标题保护和章节候选重排

系统 SHALL 区分精确查找和模糊事件查询，使用户指定的返回条数独立于内部候选数量。

#### Scenario: 直接搜索章名

- **WHEN** 规范化后的查询完全匹配原标题、当前语言译名或去掉常见章号前缀的章名
- **THEN** 精确命中 SHALL 优先返回，得分为 1，不受低语义分过滤
- **AND** 精确章名或显式章号查询 SHALL 跳过交叉编码器

#### Scenario: 模糊事件检索

- **WHEN** 重排已启用且有足够候选
- **THEN** 系统 SHALL 在最终过滤前从前 24 章中保留综合排名和摘要排名靠前的候选，去重后最多重排 8 章
- **AND** 每个候选 SHALL 提供可用的标题、梗概或摘录、最相关的原文片段
- **AND** 最终返回数量 SHALL 受调用方的正数上限约束

#### Scenario: 首选一致时调整其他名次

- **WHEN** 只有自动摘录，模型给出有效且有区分度的排序证据，融合后的第一名不变
- **THEN** 系统 SHALL 采用融合后的次序与分数，允许第四名进入前三

#### Scenario: 多语言多目标召回

- **WHEN** Agent 通过 query_chapter 或 search_chapters 在可选的 subqueries 中给出两个独立的目标
- **THEN** 系统 SHALL 保留原始查询并最多补充两个去重的短查询，合并有证据的候选，按章节去重后统一排序
- **AND** 子查询失败时 SHALL 保留整句检索。整句低于质量门槛时只允许有精确标题证据的子句扩召

#### Scenario: 多语言起源改写与否定

- **WHEN** 用户询问首次习得或获得某项能力
- **THEN** 工具说明 SHALL 引导 Agent 按书籍语言提供一个明确的事件改写，并核实正文。服务应融合有证据的改写与原始查询，不要求用户维护词表
- **AND** 服务 SHALL NOT 用特定语言的动作、否定或连接词表推断意图或加分，包含“没学会”“未学会”或“覚えたことがない”的描述不得仅因词面共现被判定为起源
- **AND** 未提供有效子查询、精确标题或显式章号时 SHALL 跳过扩召

#### Scenario: 单次关闭章节重排

- **WHEN** 站内 query_chapter 或 MCP search_chapters 显式传入可选布尔参数 rerank=false
- **THEN** 仅本次请求 SHALL 跳过 Horizon，保留原有召回、子查询、精确查询保护和结果上限，不读写重排偏好或干扰并发请求
- **AND** 一般查询 SHALL 返回 disabled_by_request、零个送选候选以及未执行和未融合标识。空书、精确章名和指定章号保留各自原因

#### Scenario: 不得绕过设备偏好

- **WHEN** 省略 rerank 或传入 true
- **THEN** 章节查询 SHALL 沿用设备开关与现有降级规则，不能强制启用、下载或重置模型

#### Scenario: 每次查询独立诊断

- **WHEN** 站内 query_chapter 或 MCP search_chapters 成功返回
- **THEN** 系统 SHALL 保留原结果字段，并提供 diagnostics，含内部候选数、送选数量、推理是否返回分数、融合是否生效、回退原因和子查询数量
- **AND** 诊断 SHALL 区分空库、禁用、精确标题、章号、候选不足、模型尚未可用、推理失败和弱证据，不包含书籍内容或其他查询状态

#### Scenario: 等待期间章节发生变化

- **WHEN** 推理期间书籍修订、目标语言或章节输入发生变化
- **THEN** 系统 SHALL 返回缓存重建状态，不得退回旧快照中的章节片段

#### Scenario: 解释每条结果的融合排序

- **WHEN** 助手或 MCP 返回章节查询结果
- **THEN** diagnostics SHALL 返回实际 fusionWeight 及与结果一一对齐的 ranks。initialRank 从 1 起算，表示子查询处理完成后、融合及过滤前的候选名次。rerankRank 表示包含弱证据保护的有效名次，同分允许并列
- **AND** 未融合时权重 SHALL 为 0。未参与融合的行 SHALL 以 null 表示有效名次。空结果使用空数组，诊断不包含章节标识、文本或原始模型输出

#### Scenario: 主动识别隐含的起源问题

- **WHEN** 用户问一个办法是如何想通的、何时首次领悟或决定采用，即使没有写明首次
- **THEN** 两个通道的工具说明 SHALL 引导 Agent 保留原查询，用书籍语言主动提供一条聚焦首次领悟及已知因果的改写，并查阅正文核实，普通使用不触发

#### Scenario: 无可靠匹配与相似事件

- **WHEN** Agent 通过站内或外部通道查询事件
- **THEN** 工具说明 SHALL 引导 Agent 在 low_relevance 时换用已知线索查证，对相似事件核实谁对谁做了什么，避免把主客体颠倒的场景作为答案
- **AND** 评测 SHALL 单列跨语言正例、无答案题及动作方向相反的对照，保留原有题组和指标口径

#### Scenario: 限制章节重排的影响

- **WHEN** 模型得分有足够区分度且采用重排
- **THEN** 章节融合权重上限 SHALL 为 45%，分差不足时仍按比例下调。主动记忆检索仍使用 38% 上限

#### Scenario: 保留已达到初排门槛的深层候选

- **WHEN** 重排已采用，章节初排已达质量门槛，但融合相对名次后分数低于门槛
- **THEN** 系统 SHALL 按融合分决定次序和截断，保留该章的入选资格
- **AND** 初排与融合分都不足且无强字面命中的章节 SHALL 继续排除

#### Scenario: 单条有效改写参与精排

- **WHEN** 仅有一个事件改写通过召回门槛且启用了精排
- **THEN** 交叉编码器 SHALL 在同一次推理和原有查询长度预算内同时看到原题与改写
- **AND** 无改写、改写向量不可用、未达到门槛或并列主题时 SHALL 沿用原题精排

#### Scenario: 在测试向量查询窗口核对名次

- **WHEN** 用户在测试向量查询窗口完成章节检索
- **THEN** 窗口 SHALL 提供可折叠的结果对照，展示本次有效权重、当前返回行的初排名次与有效精排名次，融合生效时显示四种上限下的前五名次。未进前五与未精排均用占位符表示，明确表格只包含当前返回行
- **AND** 对照 SHALL 复用本次查询，不修改全局偏好，不重复推理。切换书籍、关闭或查询记忆时清除对照

### Requirement: 区分首次事件与后续场景

系统 SHALL 让通过检索门槛的单条改写提供额外的原文证据。

#### Scenario: 原题和改写命中不同片段

- **WHEN** 同一章的原题命中后续使用，改写命中首次事件
- **THEN** 有效精排 SHALL 能同时看到两段证据，重复段落只保留一次。无有效改写时保持原路径
- **AND** 两个通道的工具说明 SHALL 引导 Agent 区分首次习得、首次尝试与后续使用

### Requirement: 可选事件方向对照

站内和 MCP 的章节查询 SHALL 接受可选的反向事件描述，按结果顺序提供匿名对照判断。

#### Scenario: 比较相反方向

- **WHEN** 提供有效对照，且模型成功对同一批候选完成两次打分
- **THEN** 工具 SHALL 区分原题占优、反向占优、差异不足及未参与对照，提醒 Agent 回查正文，避免直接确认反向事件
- **AND** 诊断不得包含原文、查询、章节 ID 或模型原始分数

#### Scenario: 对照不可用

- **WHEN** 对照为空、重复、过长、重排禁用、精确命中或模型失败
- **THEN** 原有结果 SHALL 继续可用，未取得有效成对证据时不得报告方向判断

