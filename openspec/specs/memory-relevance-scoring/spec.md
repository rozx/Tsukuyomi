# memory-relevance-scoring Specification

## Purpose
定义翻译上下文注入记忆时的相关性打分与选取（`memory-scoring.ts`）：语义、关键词、时间衰减三信号融合，语义不可用时降级为关键词 + 时间衰减，再经绝对阈值、相对排名和字符预算三道筛选决定注入哪些记忆。

## Requirements

### Requirement: Three-signal relevance score

Each memory SHALL receive a `ScoreBreakdown` with raw `semantic`, `keyword`, and `recency` signals, their weighted values, and a `total` in `[0, 1]`.

#### Scenario: Semantic mode weights

- **GIVEN** query embeddings are available for the chunk
- **WHEN** memories are scored
- **THEN** `total = 0.85 × semantic + 0.10 × keyword + 0.05 × recency`
- **AND** `scoringMode` is `'semantic'`

#### Scenario: Fallback mode weights

- **GIVEN** no query embeddings are available (embedding disabled, not ready, or the semantic sub-switch is off)
- **WHEN** memories are scored
- **THEN** `semanticWeighted` is 0 and `total = 0.75 × keyword + 0.25 × recency`
- **AND** `scoringMode` is `'fallback'`

#### Scenario: Recency decay

- **GIVEN** a memory whose `lastAccessedAt` is `ageDays` in the past
- **WHEN** its recency signal is computed
- **THEN** `recency = exp(-ageDays / 30)`, falling back to `createdAt` when `lastAccessedAt` is missing

### Requirement: Semantic signal from segmented embeddings

The semantic signal SHALL compare the memory's segment vectors with the query segment vectors, and only vectors produced by the current embedding version SHALL count.

#### Scenario: Summary and content segments

- **GIVEN** a memory whose first vector is its summary and the rest are content segments
- **WHEN** similarity to one query vector is computed
- **THEN** the score is `max(summarySimilarity, 0.7 × bestContent + 0.3 × secondBestContent)`

#### Scenario: Multiple query vectors

- **GIVEN** several query vectors (chapter title context plus chunk segments)
- **WHEN** the memory's semantic similarity is aggregated
- **THEN** it equals `0.6 × bestQueryScore + 0.4 × meanQueryScore`

#### Scenario: Outdated memory embedding

- **GIVEN** a memory whose `embeddingModel` differs from the current memory embedding version
- **WHEN** it is scored in semantic mode
- **THEN** its semantic signal is 0

### Requirement: Batch scoring calibrates ranks

When scoring all memories of a book together, the system SHALL convert semantic and keyword signals into rank-fusion scores and SHALL calibrate the semantic rank by absolute and relative confidence.

#### Scenario: Semantic confidence calibration

- **GIVEN** raw cosine similarities for a batch of memories
- **WHEN** the semantic signal is computed
- **THEN** it is the normalized RRF rank score (`k = 10`) multiplied by a confidence that is 0 at or below cosine 0.3 and saturates at 0.65
- **AND** for batches of 4 or more, the confidence is further scaled by how far the value is above the batch median (full at +0.08)

#### Scenario: Keyword rank fusion

- **GIVEN** raw keyword hit ratios for a batch of memories
- **WHEN** the keyword contribution is computed
- **THEN** it is the raw hit ratio multiplied by its normalized RRF rank score and the mode's keyword weight
- **AND** memories with no keyword hit get no keyword contribution

### Requirement: Keyword signal

记忆的字面信号 SHALL 取适用证据中的最高置信度。证据包括原文写法、章节标题、主动查询的字面重合以及缺少可用向量时的条目命中。显式短词沿用原文写法证据。

#### Scenario: Entity and query sources

- **GIVEN** 本块命中的术语、角色、别名和查询文本
- **WHEN** 系统计算记忆的字面证据
- **THEN** 主动检索 SHALL 计算查询和记忆的字面重合，翻译阶段 SHALL 只把完整的章节标题匹配作为标题证据
- **AND** 记忆有可用语义相似度时，单独提及角色或术语不得直接成为字面准入证据

#### Scenario: Agent 创建或修改记忆

- **WHEN** 站内助手使用 `create_memory`、`update_memory` 或外部 Agent 使用 `upsert_memory`
- **THEN** 工具说明 SHALL 要求 Agent 自行从原文选择能触发该约定的写法，在正文单独一行填写 `@trigger`，不等用户提出要求
- **AND** 修改时 SHALL 保留仍适用的写法、补充遗漏、删除过时写法并去重，不得编造原文或让用户维护
- **AND** 编辑提示 SHALL 说明由 AI 助手维护触发词，无需用户输入标记或专门发出指令
- **AND** 关联章节摘要的 `@chapter` 标记独立处理，工具说明 SHALL 要求先核实本书章节 ID，不能猜测或使用章节序号

#### Scenario: 翻译流程中由模型补充触发词

- **WHEN** 站内批量翻译或外部 Agent 维护可复用的翻译约定，且原文中的短写法对再次召回该约定有帮助
- **THEN** 共用的记忆管理规则 SHALL 指导模型主动从原文选取必要写法，在记忆正文中单独一行填写 `@trigger`，更新时保留有效标记并去重
- **AND** 模型不得为普通词批量加标记或为触发词另建重复记忆，仍遵守各通道原有的可写阶段和工具权限

#### Scenario: 显式指定短触发词

- **GIVEN** 记忆正文某行写有 `@trigger 俺, 銀貨、銅貨`
- **WHEN** 查询或翻译原文出现其中一个写法
- **THEN** 系统 SHALL 允许单字或双字提供字面证据，并在打分明细中记录命中的写法
- **AND** 英文逗号、中文逗号和顿号均可分隔触发词，空项忽略，多个触发词匹配时优先最长者
- **AND** 正常的相关性阈值、仅靠写法命中的条数上限和注入预算仍然生效

#### Scenario: 显式触发词和普通写法同时匹配

- **GIVEN** 正文包含 `「ヴァシリ殿」译为「瓦西里阁下」` 和单独一行 `@trigger 俺`
- **WHEN** 原文为 `俺はヴァシリ殿に会いに行く。`
- **THEN** 系统 SHALL 在摘要、正文和显式触发词中选择最长的有效写法 `ヴァシリ殿`，按五字计算证据强度
- **AND** 同长时优先摘要，显式触发词允许命中条目名，普通写法仍须排除条目名及其子串

#### Scenario: 未指定短触发词

- **WHEN** 一条记忆只在普通正文中提到“俺”或“銀貨”，没有显式短词标记
- **THEN** 系统 SHALL 保持普通正文原有的最短写法限制，不把该短词自动视为用户指定的原文写法

### Requirement: Selection pipeline

Memories SHALL be selected for injection by an absolute threshold, then relative ranking, then a character budget.

#### Scenario: Absolute threshold

- **GIVEN** scored memories
- **WHEN** selection starts
- **THEN** memories with `total` below `minScoreThreshold` (default 0.3) are discarded

#### Scenario: Relative ranking

- **GIVEN** memories that passed the absolute threshold
- **WHEN** relative ranking is applied
- **THEN** only the top 8 by `total` are kept
- **AND** any of those scoring more than 0.06 below the top score are discarded

#### Scenario: Character budget

- **GIVEN** the ranked candidates
- **WHEN** they are filled greedily in score order
- **THEN** filling stops once the summaries would exceed `charBudget` (default 2000 characters) or 25 items
- **AND** the first candidate is always kept even if it alone exceeds the budget

#### Scenario: No relevant memories

- **GIVEN** no memory passes the threshold
- **WHEN** selection finishes
- **THEN** no memories are injected; the system does not pad the list with recently accessed memories

### Requirement: User-configurable injection settings

`settings.memoryInjection` SHALL let the user set `charBudget`, `minScoreThreshold`, and `enableSemantic`.

#### Scenario: Settings override defaults

- **GIVEN** the user set a positive `charBudget` or a numeric `minScoreThreshold`
- **WHEN** memories are selected
- **THEN** those values replace the defaults

#### Scenario: Semantic sub-switch off

- **GIVEN** `memoryInjection.enableSemantic` is `false`
- **WHEN** memories are scored
- **THEN** no query embeddings are computed and scoring runs in fallback mode

### Requirement: 旧翻译约定中的短原文

系统 SHALL 在翻译召回时为缺少显式触发词的旧约定补充明确原文证据，保留记忆原文、版本和向量。

#### Scenario: 单词和并列译法

- **WHEN** 约定明确写出引号中的原文及其译法，或一一对应的并列原词和译词
- **THEN** 翻译时命中的短原词 SHALL 沿用字面证据与预算规则。Agent 在允许维护记忆的阶段核实并为旧约定补齐触发词
- **AND** 已有显式标记、梗概、普通叙述、否定、条目名和只有译文匹配时 SHALL 跳过短词补齐

### Requirement: 记忆变更后及时刷新

界面 SHALL 在当前书记忆变动后更新检索相关视图，不将访问时间更新当成内容变化。

#### Scenario: 打开详情时完成向量化

- **WHEN** 同书同条记忆的向量写入完成
- **THEN** 详情 SHALL 以最新状态和模型版本替换旧状态，保留正在编辑的内容。其他书、其他记忆及过期请求不得覆盖当前详情

#### Scenario: 搜索或预览期间更新记忆

- **WHEN** 当前书记忆内容或向量变化
- **THEN** 活动搜索和章节预览 SHALL 合并连续通知并重新检索，不依赖全局队列空闲，不接受过期结果
- **AND** 无关书籍、访问时间更新及卸载后的事件 SHALL NOT 触发重查

### Requirement: 主动记忆搜索的可选重排

主动搜索 SHALL 在原模式的筛选之后、按调用方条数截断之前，选择最多四条记忆的摘要和正文片段参与本地重排。注入打分明细与主动搜索排序分必须保持独立。

#### Scenario: 请求一条结果

- **WHEN** 查询有可用的本地语义向量、至少两条合格候选，且原首选未按完整查询命中原文写法，用户启用了重排序并请求一条结果
- **THEN** 至多四条候选 SHALL 有机会成为首选，最终只返回一条
- **AND** 工具 SHALL 优先展示重排后的排序分，未重排时沿用原分数

#### Scenario: 附带记忆、翻译注入和明确命中

- **WHEN** 记忆来自其他工具的附带查找、翻译自动注入，或主动查询已精确命中首选的原文写法
- **THEN** 系统 SHALL NOT 为该请求启动交叉编码器推理

#### Scenario: 迟到的搜索结果

- **WHEN** 用户在记忆面板连续输入、清空查询或切换书籍
- **THEN** 过期请求 SHALL NOT 覆盖当前列表和当前查询的加载状态

### Requirement: 并列箭头映射的翻译召回

翻译时系统 SHALL 识别旧约定中并列成组的原词和译词，沿用现有的预算与匹配顺序。

#### Scenario: 单向且完整的对应表

- **WHEN** 同一行有多项明确的原词到译词映射且原文命中短原词
- **THEN** 对应约定 SHALL 获得字面证据，单独的短词箭头、译文侧、已有显式触发词和章节摘要不触发此补充
