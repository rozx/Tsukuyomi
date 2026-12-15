# chapter-content-cache-efficiency Specification

## Purpose

保障章节翻译、元信息编辑和后台写回场景下的内存缓存、统计计算与索引维护效率：避免单章写回误清全书章节内容 LRU 缓存，避免全书遍历挤出阅读缓存，避免纯译文写回反复触发整书原文字数重算、全书进度重扫、实体高亮缓存失效和整书全文索引销毁。

## ADDED Requirements

### Requirement: 定向失效章节内容缓存

`booksStore.refreshBookFromStorage` SHALL 支持按需仅失效变更章节的 `chapter-contents` 内存缓存，并将本次从存储加载的章节最新正文写回缓存；省略失效范围时 SHALL 保持整书失效以保证跨标签页外部修改的安全性。

#### Scenario: 单章译文写回不驱逐其他章节缓存

- **WHEN** `booksStore.editParagraphTranslations` 保存某一章节的译文并刷新书籍
- **THEN** 仅该章节的缓存被刷新为最新正文
- **AND** 同书其他已在缓存中的章节 MUST 保留在 LRU 缓存中，后续读取不重新查询 IndexedDB

#### Scenario: 标题编辑不清空章节正文缓存

- **WHEN** `booksStore.editTitle` 修改书名、卷名或章节标题
- **THEN** 该书已缓存的章节正文 MUST 保留在 LRU 缓存中

#### Scenario: 跨标签页全量刷新默认清除旧缓存

- **WHEN** 调用 `booksStore.refreshBookFromStorage(bookId, chapterId)` 且未指定局部失效范围
- **THEN** 该书所有未重新加载的章节缓存 MUST 被清除，而已加载的目标章节 MUST 写入最新正文到缓存

### Requirement: 全书统计与扫描不污染阅读缓存

整书字数统计（`getNovelCharCountAsync`）、整书存储进度统计（`countStoredChaptersProgress`）以及全书跨章节顺序扫描（`scanChapters`）SHALL 在单事务内读取未缓存章节且不将遍历结果写入阅读 LRU 缓存。

#### Scenario: 全书字数与进度统计保留既有 LRU 热点章节

- **GIVEN** 阅读 LRU 缓存中已存在用户正在阅读的章节，且书籍总章节数超过缓存上限
- **WHEN** 执行 `getNovelCharCountAsync` 或 `countStoredChaptersProgress`
- **THEN** 计算结果 MUST 与全量读取一致
- **AND** 原先已在缓存中的热点章节 MUST 保持命中而不被全书遍历驱逐

### Requirement: 纯译文写回时跳过原文字数重算并增量更新翻译进度

书籍详情页在收到同一本书的单章纯译文写回刷新时，SHALL 跳过整书原文字数统计重算，并仅针对变更章节执行增量进度更新。

#### Scenario: 单章译文批次写回增量更新进度

- **GIVEN** 书籍详情页已完成初始整书字数统计和翻译进度统计
- **WHEN** 同一本书的某一章节通过 `editParagraphTranslations` 写入一批新译文
- **THEN** 页面 MUST NOT 重新触发全书原文字数扫描（`getNovelCharCountAsync`）
- **AND** 页面 MUST 仅基于变更章节更新 `translationProgressState` 中该章与全书的汇总进度，不重新读取其他未变章节

#### Scenario: 切换书籍、目标语言或增删章节时全量重算

- **GIVEN** 书籍详情页已缓存上一状态的字数和进度
- **WHEN** 书籍 ID 变化、目标语言变化或卷章结构发生变化
- **THEN** 页面 MUST 执行完整的字数与翻译进度重算

### Requirement: 翻译写回保持术语与角色引用稳定

当书籍对象因译文写回被刷新而术语表和角色设定内容未发生变化时，书籍详情页暴露的 `stableTerminologies` 与 `stableCharacterSettings` SHALL 维持原有数组引用不变。

#### Scenario: 仅译文变化时不改变术语与角色数组引用

- **WHEN** 刷新后的书籍包含与之前结构完全一致的 `terminologies` 和 `characterSettings`（即使为新反序列化的数组实例）
- **THEN** `stableTerminologies` 和 `stableCharacterSettings` MUST 保持原有的数组引用不变
- **AND** 当任意术语或角色的名称、译名、别名或说明发生变化时，数组引用 MUST 更新为新值

### Requirement: 既有全文索引支持小批量章节增量更新

当某本书的全文索引已存在于内存或 IndexedDB 且单次内容维护携带本次写入的 `commitRevision`、仅涉及少量现存章节（≤ 20 章）、当前库版本等于 `commitRevision` 且基线索引版本恰好为 `commitRevision - 1` 时，系统 SHALL 仅重建变更章节的索引文档并更新索引版本与签名，而非直接销毁整书索引；当内存索引缓存落后于 IndexedDB 中匹配的基线版本时，系统 SHALL 丢弃旧内存缓存并基于 IndexedDB 基线修补。

#### Scenario: 单章译文更新后原地修补既有全文索引

- **GIVEN** 书籍已建立当前目标语言的 v2 全文索引（版本为 `R`）
- **WHEN** 单章译文提交将书籍版本推进至 `R + 1` 并调用 `FullTextIndexService.patchChapters`（携带 `commitRevision: R + 1`）
- **THEN** 系统 MUST 仅读取该变更章节的正文并替换索引中该章节对应的文档
- **AND** 后续全文搜索 MUST 能立即命中更新后的译文与其他未变章节内容，且无需重建整书索引

#### Scenario: 多标签页内存缓存陈旧或存在未索引中间版本时保持一致性

- **GIVEN** 标签页 A 内存中缓存了版本 `R` 的全文索引，而另一标签页修改了其他章节将书籍推进至 `R + 1`
- **WHEN** 标签页 A 随后修改另一章并将书籍推进至 `R + 2`
- **THEN** 若 IndexedDB 已存在版本 `R + 1` 的索引，系统 MUST 丢弃陈旧内存缓存并基于 IndexedDB 的 `R + 1` 基线完成修补
- **AND** 若 IndexedDB 也不存在版本 `R + 1` 的基线索引（或缺失 `commitRevision`、索引不存在、目标语言不匹配、包含删除章节或超出增量上限），系统 MUST 安全回退至 `invalidateIndex` 逻辑，不留下不一致的索引缓存
