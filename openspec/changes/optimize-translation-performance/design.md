# Design

## Context

详见 [proposal.md](./proposal.md) 中的问题诊断。当前应用存在以下约束：
- 章节正文按章节 ID 独立保存在 IndexedDB `chapter-contents` 表，由叶子模块 `src/utils/chapter-content-loader.ts` 维护 100 条 LRU 内存缓存；跨标签页变更通过 `useBookCommitNotifications` 与 `refreshBookFromStorage` 对账。
- `EmbeddingQueue` 已通过 `syncGateActive`（`applySyncGate`）与 `userPaused` 解耦云同步挂起和用户手动暂停；前台检索（记忆注入与 `query_chapter`）直接走 `EmbeddingService.embed` / `embedBatch(..., 'query')`，不经过 `EmbeddingQueue`。
- `@huggingface/transformers` 在模块初始化时将 `ONNX_ENV.webgpu.powerPreference` 硬编码为 `"high-performance"`，通过 `env.backends.onnx.webgpu` 暴露同一对象引用。
- 页面和布局遵循 dispatcher + Desktop/Tablet/Mobile 三变体架构，一次性全局副作用集中在 `useMainLayoutShell()`。
- 现有测试套件包含对 `EmbeddingRuntime` 冷却时间、`useMemoryReferences` 防抖、`FullTextIndexService.invalidateIndex` 与 `ReadingSky` 星点绘制次序的严格断言，改动必须保持契约兼容。

## Goals / Non-Goals

**Goals:**
- 将翻译批次写回时的章节读取与进度更新从 $O(N_{\text{chapters}})$ 降为 $O(1)$，不再驱逐阅读与查重 LRU 缓存。
- 避免本地嵌入与重排唤醒独立显卡，翻译进行期间自动暂缓后台批量嵌入并消除记忆预览的重复全章检索风暴。
- 消除高不透明度面板与无关边栏的逐帧 `backdrop-filter` 重模糊、桌宠逐帧 `drop-shadow` 重栅格化、动态星空失焦空转和流式平滑滚动冲突。
- 稳定术语/角色数组引用、增量更新既有全文索引、按需启停 1Hz 定时器。

**Non-Goals:**
- 不改动 IndexedDB 数据库版本、表结构或云端同步数据格式。
- 不改变本地嵌入模型（`bekko-embedding-v1-a25m`）、重排模型（`Horizon-Labs/multilingual-reranker-small`）或检索打分公式。
- 不移除用户可配置的动态星空背景、桌宠或任务中心功能，仅消除无效计算与重绘。

## Decisions

### 1. 定向缓存失效与刷新元数据（P0-1）
- **决策**：`booksStore.refreshBookFromStorage(id, chapterId?, options?)` 增加可选参数 `{ invalidateChapters?: 'all' | readonly string[]; reason?: 'translation-only' | 'metadata-only' | 'full'; editedChapterId?: string }`（默认 `invalidateChapters: 'all'`、`reason: 'full'` 保证跨标签页通知和外部调用的向后兼容）。
  - `editParagraphTranslations` 传入 `{ invalidateChapters: [chapterId], reason: 'translation-only', editedChapterId: chapterId }`；
  - `editTitle` 传入 `{ invalidateChapters: [], reason: 'metadata-only' }`；
  - `task-queue` 跨标签页收到 `chapterWrite` 通知时传入 `{ invalidateChapters: [message.chapterId], reason: 'translation-only', editedChapterId: message.chapterId }`。
  - 当 `refreshBookFromStorage` 从存储加载了 `chapterId` 的正文时，用 `setCacheEntry(chapterId, content.content)` 写回最新缓存，而非删除后留空。
  - 在 `booksStore` 上记录最近一次刷新元信息 `lastRefreshMeta`（非持久化内存状态），供 `useBookDetailsPage` 识别纯译文更新。
- **替代方案**：仅靠比较新旧 `Novel` 对象字段推断是否为纯译文更新。由于 `Novel` 顶层不含章节正文且每次刷新会重建所有章节对象，无法区分「正文改了」与「仅译文改了」；由写入源显式携带 `reason` 更准确且零额外遍历开销。

### 2. 全书统计/扫描不污染 LRU 与单章增量进度（P0-1）
- **决策**：
  - `getNovelCharCountAsync` 一次收集全书缺失正文的章节 ID，调用 `readChapterContentsUncached` 单事务读取。
  - `loadChapterContentsBatch`（位于 `src/utils/chapter-content-loader.ts`，供 `ChapterContentService.loadChapterContentsBatch`、`countStoredChaptersProgress` 与 `scanChapters` 共用）在未命中缓存的章节数超过 20 时直接委托 `readChapterContentsUncached` 单事务读取而不写入 100 条 LRU，既复用命中缓存的热章、保持既有调用契约，又不挤出正在阅读和查重的章节。
  - `useBookDetailsPage` 在 `watch(book)` 中校验：若 `book.id`、卷章结构与 `targetLanguage` 均未变，且 `lastRefreshMeta` 标记为针对单个 `editedChapterId` 的 `'translation-only'` 刷新：
    - 若 `stats.value` 已就绪，跳过 `calculateStats()`（纯译文不会改变原文字数与卷章数）；
    - 若 `translationProgressState.value` 已就绪且目标语言一致，仅读取该单章段落（优先内存中的 `fresh` 章节正文，其次 `loadChapterContent(editedChapterId)` 命中 LRU），用 `countChapterProgress` 更新 `byChapter` 中该章条目并调用 `summarizeBookProgress` 刷新汇总。
- **替代方案**：在章节元数据持久化字数与已译段数。需改动持久化模型与同步协议，违背 Non-Goals；单章内存增量计算耗时 < 0.1ms，已足够消除瓶颈。

### 3. WebGPU 低功耗与翻译期后台嵌入闸门（P0-2）
- **决策**：
  - 在 `EmbeddingRuntime.init()` 与 `local-reranker.worker.ts` 的 `load()` 中均设置 `env.backends.onnx.webgpu.powerPreference = 'low-power'`；`EmbeddingRuntime.pickConfig()` 探测适配器时优先调用 `requestAdapter({ powerPreference: 'low-power' })`（返回空时回退无参探测）。
  - `EmbeddingRuntime.QUERY_CACHE_LIMIT` 从 256 提升到 512（约 768KB 内存，防止 192 段重排挤掉活跃翻译块查询向量）；后台 `document` 冷却公式调整为 `Math.min(500, Math.max(24, Math.round(elapsed * 1.5)))`（降低持续占空比同时保留前台查询立即抢占唤醒）。
  - `EmbeddingQueue` 新增 `taskGateActive` 与 `applyTaskGate(shouldPause: boolean)`，进度快照新增 `taskGated: boolean`，`paused = userPaused || syncGateActive || taskGateActive`。由 `useMainLayoutShell` 监听 `taskQueue.runningItems.length > 0 || aiProcessingStore.activeTranslationTaskCount > 0` 驱动。
  - `taskGated` 与 `syncGated` 的语义区分：`syncGated` 会阻止写盘并禁用补齐/重建按钮；`taskGated` 仅暂缓后台推理执行（允许继续入队，待翻译结束立即自动消费），不改写 `userPaused`，任务中心后台区展示独立提示文案。
- **替代方案**：仅延长冷却时间而不暂停后台队列。在多章连续翻译且同时有数百章向量 backlog 时，后台队列仍会持续唤醒 WebGPU 和反复写盘；使用独立任务闸门可在翻译期间把后台向量化 GPU/CPU 占用降至 0，同时保留前台 `'query'` 向量检索实时可用。

### 4. `useMemoryReferences` 延迟合并与防闪烁（P0-2）
- **决策**：`useMemoryReferences` 新增可选 `options?: { deferRefresh?: MaybeRefOrGetter<boolean> }`（在 `useBookDetailsPage` 中传入 `() => activeTranslationTaskCount.value > 0 && !isMemoryPopoverOpen.value`）。
  - 当 `deferRefresh` 为 `true` 时，收到本书记忆变更事件（`created`/`updated`/`deleted`/`embedding-updated`）不再立即执行全章向量化检索，而是标记 `deferredDirty = true` 并保留现有计数；当 `deferRefresh` 转为 `false`（用户打开记忆弹窗或翻译任务结束）时合并执行一次刷新。
  - 当 `EmbeddingQueue.isRunning()` 时收到 `embedding-updated` 事件，使用更长的合并防抖（2000ms）且不提前清零 `usedMemoryReferences`，避免后台批量嵌入期间频繁触发全章查询及徽标在 `N ↔ 0` 间闪烁；空闲时保持 500ms 响应。
- **替代方案**：完全改为打开弹窗才计算。会导致工具栏上的记忆计数徽标始终为 0，与现有阅读器工具栏体验不符。

### 5. GPU 合成、星空动画、桌宠光晕与流式滚动（P1）
- **决策**：
  - 移除 `DeskPet`、固定 `TaskCenterDesktop`、`AppRightPanelDesktop`、`TabletChatPanel`（均已为 96% 不透明深色底）以及作为 flex 兄弟层不覆盖滚动区的 `AppHeader`、`AppFooter`、`ChapterToolbar` 上的 `backdrop-filter`。
  - `reading-sky.ts` 模块级复用 `Euler`、`Vector3` 并按半径缓存新月 `LinearGradient`；保留全部星点绘制次序不变以兼容视差测试。
  - `ReadingSky.vue` 添加 `.reading-sky { contain: layout style paint }` 及 `.sky-mist::before, .sky-mist::after { will-change: transform }`；监听 `window` 的 `blur`/`focus`（非预览模式下失焦暂停 rAF 与 CSS 云雾动画 `.sky-paused`）；新增可选 `throttled?: boolean` 属性，由 `MainLayout` 在前台翻译任务运行时传入，将画布最小帧间隔从 48ms 放宽到 120ms。
  - `DeskPetAvatar.vue` 用 `.dpa::after` 静态径向光晕层 + `opacity` 关键帧替代 `.dpa-face` 的 `filter: drop-shadow(...)` 动画。
  - `TaskStream.vue` 移除 `.stream-panel` 的 `scroll-behavior: smooth`。

### 6. 实体引用稳定、全文索引增量修补与按需 1Hz 时钟（P2）
- **决策**：
  - 新增纯函数模块 `src/composables/book-details/stable-entities.ts`，对 `Terminology[]` 与 `CharacterSetting[]` 做字段级结构相等判断，内容未变时复用旧数组引用。
  - `FullTextIndexService` 新增 `patchChapters(bookId, chapterIds, { commitRevision })`：仅当写入源传入本次提交版本 `commitRevision`、当前库版本等于 `commitRevision`、且内存缓存或 IndexedDB 已存在当前目标语言且 `sourceRevision === commitRevision - 1` 的 v2 基线索引（内存缓存版本落后时丢弃旧缓存改读 IndexedDB 基线）且变更均为少量未删除章节（≤ 20 章）时，仅重算这些章节的 `IndexDocument` 并原地替换，保存新 `sourceRevision` 与 `inputSignature`；否则安全回退 `invalidateIndex(bookId)`。
  - `useNowClock(active?: MaybeRefOrGetter<boolean>)` 仅在 `active` 为 `true` 时挂载 `setInterval`，切换为 `true` 时立即同步一次 `Date.now()`。`useTaskCenter` 仅在面板可见且有运行中任务时启用；`AppHeader` 复用 `useNowClock` 仅在 `syncState === 'ok' && Boolean(nextSyncTime)` 时计时。

## Risks / Trade-offs

- **[Risk] `refreshBookFromStorage` 漏失效某个已被修改的章节缓存** → **Mitigation**: `invalidateChapters` 默认值仍为 `'all'`，仅在确知变更章集合的写路径（`editParagraphTranslations`、`editTitle`、`chapterWrite`）显式收窄；`BookService` 写盘后本身也会经 `maintainLibraryChanges` 刷新变更章缓存。
- **[Risk] 翻译期间长时间运行导致新创建记忆未及时在后台生成向量** → **Mitigation**: 翻译任务的 `query` 检索不受 `EmbeddingQueue` 闸门影响，已有记忆与关键词/时间回退照常生效；翻译一结束 `taskGate` 立即释放，所有待嵌入记忆与章节自动补算。
- **[Risk] `ReadingSky` 监听 `window` blur 可能在部分测试环境（jsdom）误判失焦** → **Mitigation**: `windowFocused` 初始值为 `true`，仅响应实际的 `blur`/`focus` 事件（且 `preview` 模式不受影响），不会破坏现有单元测试。
- **[Risk] `FullTextIndexService.patchChapters` 遭遇并发写入或结构变化** → **Mitigation**: 复用 `openIndexIdentity` 与 `assertIndexIdentity` 在事务内校验 `sourceRevision` 与 `targetLanguage`，任意不匹配或异常自动回退 `invalidateIndex(bookId)`。
