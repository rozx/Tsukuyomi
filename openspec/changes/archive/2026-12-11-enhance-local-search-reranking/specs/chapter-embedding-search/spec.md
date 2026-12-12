# Spec Delta

## MODIFIED Requirements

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

## ADDED Requirements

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
