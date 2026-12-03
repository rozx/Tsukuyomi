## Context

本地向量化体系由五条紧耦合路径构成：
1. **写路径维护**：`BookService` / `ChapterContentService` / `BookSync` / `ImportApplicationService` → `maintainLibraryChanges` / `maintainChapterContent` → `ChapterEmbeddingService.invalidateStaleChunksForChapter` + `markChapterDirty`（60 秒防抖）。
2. **章节向量服务**：`ChapterEmbeddingService` 负责切块、签名计算、IndexedDB `chapter-embeddings` 存取、backlog 扫描（`findChaptersNeedingEmbedding`）及混合检索（`queryChapters`）。
3. **记忆向量服务**：`MemoryService` + 叶子工具 `memory-embedding-lookup` + `memory-cache` 负责记忆持久化、stale 判定与向量写回。
4. **队列调度层**：`EmbeddingQueue`（纯内存静态类）负责合批、暂停/同步闸门、Worker 重试、进度广播与 ETA 估算。
5. **UI 消费层**：任务中心 `useEmbeddingBackground` / `TaskCenterEmbeddingSection` / `TaskCenterEmbeddingBook`、记忆面板 `MemoryPanel` / `MemoryQueueProgressBanner`、书籍详情页 `useBookDetailsPage`。

实测代码审查暴露出以下系统性根因：
- **上游过度扩散 + 中下游无新鲜度守卫**：`BookService.editTitle`（每次 AI 翻译完写回章节标题、改卷标题、改章节指令都会调用）触发 `maintainWholeBooks([book])`，对整本书所有章节无条件 `markChapterDirty`，60 秒后 `embedChapter` 不验新鲜度直接全书重算；`editParagraphTranslations` 无变化也触发维护。
- **语义签名与预览签名耦合**：章节语义编码仅用原文，但 `inputSignature` 混入了含译文的 `textSnippet` 和 `targetLanguage`，导致改任意一段译文或切换目标语言都会删除整章向量并重跑推理。
- **空章节与单段长记忆死循环**：`findChaptersNeedingEmbedding` 条件 1 未跳过空章节；`isMemoryEmbeddingStale` 用 `sourceLength > 1200 && count < 2` 与 `buildMemorySegments` 去重后的实际段数不一致。
- **队列计数与去重缺陷**：`takeNextBatch` 提前移出 `pending` 却未显式追踪 `inFlight`，造成 `completed + pending < total`、最后一项角标提前归 0、执行中项重复入队；memory/chapter 共用 ETA 窗口；单批失败或 `embedBatch` 返回 `null` 误计为 `completed`；`requeueFront` 与 `cancel` 破坏计数守恒；多标签页并发跑推理。
- **UI 统计与重建失真**：`useEmbeddingBackground` 仅看 `isChapterChunkStale`，不验 `targetLanguage`、`inputSignature`、title chunk 完整性，也不排除空章和孤儿 chunk；强制重建不显示队列会话进度；`findChaptersNeedingEmbedding` 逐章 N+1 事务扫描耗时长且无并发合并和扫描态防重入。

约束条件：
- 不升级 IndexedDB schema 版本（`chapter-embeddings` 字段保持向前兼容），不因新增字段导致存量完好向量被全库误判过期重算。
- 严格遵守 ESLint 分层规则：`services/`（除 `agent-base` 与存量例外）不得反向导入 `stores/`，保持叶子模块无环依赖。
- 必须保持 `queryChapters` 严格的语言隔离不变量：绝不向旧语言或新语言返回跨语言预览片段。

## Goals / Non-Goals

**Goals:**
- 根除所有无意义重算：编辑单章标题/指令/译文、改卷标题、切换目标语言（原文未变）、打开含空章节的书籍、同步/刷新后均不再触发多余的模型推理。
- 建立唯一的章节新鲜度与统计事实源（`inspectBookChapters`），让 `findChaptersNeedingEmbedding`、`queryChapters` 与任务中心 UI 统计 100% 一致，同时将全书扫描从 N+1 事务降为单事务批量读取。
- 重构 `EmbeddingQueue` 为严格守恒的状态机（`total === completed + failed + inFlight + pending`，`remaining === inFlight + pending`），修复去重、失败归类、重入队、取消归零、分类型 ETA 与跨标签页防并发推理。
- 让任务中心与记忆面板展示准确进度（含重建期会话进度、扫描态、失败提示、记忆面板独立维度）。

**Non-Goals:**
- 不将 `EmbeddingQueue` 队列本身持久化到 IndexedDB（依赖数据库层面的精确 stale 状态 + 记忆写事务清旧向量，刷新后 backlog 扫描即可精准恢复所有未完成工作，无需维护第二份持久化队列状态）。
- 不改变嵌入模型（`hotchpotch/bekko-embedding-v1-a25m`）、向量维度（384）、切块长度（100 字）或混合检索打分公式。
- 不将任务中心的「后台 · 向量化」区并入章节任务队列（保持两者独立，遵循 `header-task-center` 规格）。

## Decisions

### Decision 1: 拆分 `semanticSignature` 与 `inputSignature`，实现「原文未变零推理原地刷新」
- **方案**：在 `ChapterEmbedding` 模型增加可选字段 `semanticSignature?: string`（`hashString(JSON.stringify(batchInputs))`），与现有 `inputSignature`（`hashString(JSON.stringify({ language, batchInputs, contentSnippets, titleSnippet }))`）并行保存。
  - 抽取统一的 `ChapterEmbeddingService.reconcileChapterCache(chapterId)`：在单次 `readwrite` 事务内校验当前章节状态与已有 chunk：
    1. 无章节或 `batchInputs.length === 0` → 删除残留 chunk，返回 `'empty'`；
    2. 全部 chunk 满足 `!isChapterChunkStale(row)`、`row.targetLanguage === snapshot.targetLanguage`、`row.inputSignature === snapshot.inputSignature` 且结构完整（`content` 数量等于 `contentDrafts.length`，且有/无 `title` 与 `Boolean(titleInput)` 一致） → 返回 `'fresh'`；
    3. 不满足 (2)，但全部 chunk 满足 `row.model === CHAPTER_MODEL_VERSION`、`row.semanticSignature === snapshot.semanticSignature` 且结构完整 → **原地更新**每个 chunk 的 `textSnippet`、`targetLanguage`、`inputSignature`、`updatedAt`（保留 `vector` 与 `semanticSignature`），失效 `querySnapshots` 并广播，返回 `'refreshed'`；
    4. 否则 → 删除过时 chunk，失效 `querySnapshots`，返回 `'needs-embed'`。
- **为什么不把 `inputSignature` 改成仅哈希原文**？
  - 译文变化和目标语言切换必须更新存储的 `textSnippet` 与 `targetLanguage`，否则关键词检索与预览会残留旧译文甚至其他语言文本，破坏「章节检索缓存具有语言归属」约束。双签名既保证语言与片段严格一致，又避免重复跑模型推理。
- **存量兼容策略**：`isChapterChunkStale` 不强制要求已有 `semanticSignature`。旧记录在内容/语言未变时直接命中 (2) 返回 `'fresh'`，零全库重算；仅当旧记录首次发生译文/语言改动时走一次 (4) 重算并写入 `semanticSignature`，此后永久享受零推理原地刷新。

### Decision 2: 上游精准维护 + 中游按对账结果标脏 + 下游 `embedChapter` 默认幂等
- **方案**：
  - `BookService.editTitle`：`edit.kind === 'chapter'` 仅维护 `[edit.id]`；`edit.kind === 'volume'` 仅调 `FullTextIndexService.invalidateIndex(bookId)`。
  - `LibraryPersistence.editParagraphTranslationGroups` 返回 `changedChapterIds: string[]`，`BookService.editParagraphTranslations` / `editParagraphTranslationGroups` 仅在 `changedChapterIds.length > 0` 时维护这些章节。
  - `maintainChapterContent` 用 `reconcileChapterCache(id)` 替代 `invalidateStaleChunksForChapter(id)`，**只有返回 `'needs-embed'` 时才调 `markChapterDirty(id)`**；返回 `'empty'` 时取消已有防抖和队列条目。
  - `ChapterEmbeddingService.embedChapter(chapterId, shouldContinue, options?: { force?: boolean })`：默认 `force = false` 时在推理前先执行 `reconcileChapterCache(chapterId)`，非 `'needs-embed'` 直接返回 `'skipped'`（等价于已完成，不调 `embedBatch`）；显式重建传入 `force: true` 强制全量重算。
  - `writeChunksForChapter` 返回 `'written' | 'stale-input'`；当推理期间章节被改写导致提交被丢弃时，`embedChapter` 返回 `'stale-input'`，由 `EmbeddingQueue` 重新入队（或在已由写路径标脏时由最新状态收口），不再误算成功。
- **备选方案对比**：仅修复 `BookService.editTitle` 而不加中游/下游守卫无法解决 `replaceBooks`、并发防抖与多标签页后的重复推理。三层一起收口最彻底且逻辑简单清晰。

### Decision 3: 单事务 `inspectBookChapters(bookId)` 作为扫描与 UI 统计的唯一事实源
- **方案**：在 `ChapterEmbeddingService` 新增单次 `readonly` 事务批量检查函数 `inspectBookChapters(bookId)`：
  - 一次读 `books.get(bookId)` + `chapter-embeddings.index('by-bookId').getAll(bookId)` + 并行 `chapter-contents.get(id)`，在事务外并行计算哈希签名。
  - 按当前有效章节列表（自动过滤已删章节孤儿 chunk）逐章输出分类：`{ empty, current, refreshable, needsEmbed, staleCount }`：
    - `empty`：`batchInputs.length === 0`（无非空文本，不计入 `embeddableTotal`）；
    - `current`：chunk 完整且模型、语言、输入签名全匹配；
    - `refreshable`：chunk 结构、模型、`semanticSignature` 全匹配，仅 `targetLanguage` / `inputSignature` 需原地刷新；
    - `needsEmbed`：缺失 chunk、模型/原文/结构过期或无 `semanticSignature` 且签名不匹配。
  - `findChaptersNeedingEmbedding(bookId)` 先对 `refreshable` 批量执行原地刷新，再仅返回 `needsEmbed`（可选保留同步返回列表的调用语义）。
  - `getBookEmbeddingStats(bookId)` 返回 `{ embedded: current.length + refreshableIfRefreshed, total: embeddableChapters.length, stale: staleCount }`，供 `useEmbeddingBackground` 直接调用。
  - `enqueueAllChaptersForRecompute(bookId)` 复用同一判空规则，跳过 `empty` 章节并对剩余章节以 `force: true` 入队。
- **性能**：300 章书籍从 300 次串行 IDB 事务 + 300 次全书元数据反序列化，降至 **1 次事务 + 1 次书元数据读取**，扫描耗时从数秒降至数十毫秒级。

### Decision 4: `EmbeddingQueue` 显式 `inFlight` 追踪、守恒进度与分类型 ETA
- **数据结构**：
  - `QueueItem`: `{ kind: QueueKind; id: string; bookId?: string | null; force?: boolean }`
  - `private static pending: QueueItem[] = []`
  - `private static inFlight: QueueItem[] = []`
  - `private static dirtyWhileInFlight = new Map<string, { bookId?: string | null; force: boolean }>()`（key 为 `${kind}:${id}`，用于合并执行期间新到达的编辑标脏或强制重建请求）
  - `private static totalEnqueued = { memory: 0, chapter: 0 }`
  - `private static completed = { memory: 0, chapter: 0 }`
  - `private static failed = { memory: 0, chapter: 0 }`
  - `private static recentTimings: { memory: BatchTiming[]; chapter: BatchTiming[] } = { memory: [], chapter: [] }`
- **进度快照（`EmbeddingQueueProgress` & `EmbeddingQueueBreakdown`）**：
  - 保留原有 `total`、`completed`、`pending` 字段语义以兼容现有消费者与测试，同时新增：
    - `inFlight: number`（正在执行的项数）
    - `failed: number`（当前会话内失败的项数）
    - `remaining: number`（`pending + inFlight`，未完成总数）
  - 守恒铁律：在任意时刻（包括批次执行中、失败、重入队、取消），对总计和每个 `kind` 的 breakdown 均满足：
    - `total === completed + failed + inFlight + pending`
    - `remaining === inFlight + pending`
- **去重与重入队规则**：
  - `enqueue*` 接收 `{ force?: boolean; fromBacklog?: boolean }`（保持原有位置参数向后兼容，第三个参数可选 options）：
    1. 若在 `pending` 中：若新请求 `force: true` 则将已有项升级为 `force: true`；不新增，不改 `totalEnqueued`。
    2. 若在 `inFlight` 中：若 `fromBacklog: true` 且 `!force` 直接忽略；若是主动标脏或 `force: true`，写入 `dirtyWhileInFlight`（不立刻 `push` 到 `pending`，不虚增 `totalEnqueued`）。批次结束清理 `inFlight` 时若命中 `dirtyWhileInFlight`，将该项放入 `pending` 并使 `totalEnqueued += 1`（重新算 1 次）。
    3. 否则 push 到 `pending`，`totalEnqueued += 1`。
  - `requeueFront(items)`：仅在 `items` 从 `inFlight` 退回 `pending` 时调用，因为项原本已在 `totalEnqueued` 中，退回 `pending` **不改变 `totalEnqueued`**（且由于去重保证了 `inFlight` 与 `pending` 互斥，不可能撞到重复项）。
  - `cancelMemory` / `cancelChapter`：移除 `pending` 项并 `totalEnqueued -= 1`；若同时清除该项在 `dirtyWhileInFlight` 中的标记；若取消后 `pending.length === 0 && inFlight.length === 0 && !this.processing`，重置会话统计并派发 `idle`。
- **失败与空向量处理**：
  - `processMemoryBatch` 中若 `EmbeddingService.embedBatch` 返回 `null` 向量：
    - 先检查 `!EmbeddingService.isReady() || this.serviceRevision !== serviceRevision`，若是则抛错触发整批 `requeueFront`（等待 Worker 恢复）；
    - 若 Worker 仍就绪但单条向量为 `null`，归入失败计数 `failed.memory += 1` 并派发 `error`，**绝不计入 `completed`**。
  - `runNextBatch` catch 分支中，若 Worker 掉线/重载则 `requeueFront`；否则将本批计入 `failed` 而非 `completed`。
- **分类型 ETA**：
  - 仅在某 `kind` 批次成功完成（`completed` 推进）时记录到 `recentTimings[kind]`。
  - `estimateEtaMs()`：对 `memory` 和 `chapter` 分别检查 `remainingKind = pendingKind + inFlightKind`：
    - 若 `memory` 和 `chapter` 均为 0 → 返回 `0`；
    - 对每个 `remainingKind > 0` 的类型，若该类型 `recentTimings[kind]` 为空 → 返回 `null`（避免用记忆耗时估算章节，或反之）；
    - 否则按各自窗口的 `totalMs / totalCount * remainingKind` 累加返回。
- **并发扫描合并**：
  - 为 `enqueueBacklog`、`enqueueChapterBacklog`、`enqueueAllChaptersForRecompute` 维护按 `${kind}:${mode}:${bookId}` 索引的 `inflightScans: Map<string, Promise<number>>`，同书并发调用共享同一 Promise，结束后 `finally` 清理。

### Decision 5: 跨标签页按轮次 Web Lock + BroadcastChannel 统计同步
- **方案**：在 `EmbeddingQueue.run()` 中引入轻量级单执行者锁（`navigator.locks.request('tsukuyomi:embedding-queue-runner', ...)`）：
  - 若环境支持 `navigator.locks`：进入 `run()` 获取排他锁（非阻塞等待队列，拿到锁才跑推理，轮次结束后立刻释放锁）；不支持时（如 jsdom 单测）直接执行。
  - 每当本标签页 `batch-complete` 或 `idle` 时，通过 `BroadcastChannel('tsukuyomi:embedding-queue')` 广播 `{ type: 'stats-changed', bookId }`，其他标签页的 `useEmbeddingBackground` 收到后触发节流刷新。
  - 若两标签页同时扫描同一本书并入队：Tab A 先拿到锁跑完写库，Tab B 拿到锁后执行 `embedChapter`（默认 `force: false`）与 `processMemoryBatch`（消费前检查 `isMemoryEmbeddingStale`）→ 全部 0 推理直接跳过！
- **为什么选按轮次锁而非长生命周期 Leader Election + RPC**？
  - 向量化队列未持久化，各标签页只在内存中持有自己扫描到的项；长连接选举需要复杂的跨标签页任务转发协议。按轮次排他锁 + 下游幂等跳过只需 ~30 行代码，无主从切换 bug，同样能杜绝并发双倍 GPU/CPU 推理和 IDB 写竞争。

### Decision 6: 记忆 stale 判定统一与写事务清旧向量
- **方案**：
  - 将 `buildMemorySegments(memory)` 下沉到叶子模块 [memory-embedding-lookup.ts](file:///F:/Projects/Tsukuyomi/Tsukuyomi/src/utils/memory-embedding-lookup.ts)，由 `EmbeddingQueue` 和 `isMemoryEmbeddingStale` 共同导入。
  - `isMemoryEmbeddingStale(memory)`：
    1. `segmentEmbeddingCount === 0` → `true`
    2. `memory.embeddingModel !== MEMORY_EMBEDDING_VERSION` → `true`
    3. 计算 `expectedSegments = buildMemorySegments(memory).length`：仅当 `expectedSegments >= 2 && segmentEmbeddingCount < expectedSegments` 时返回 `true`（当文本实际只产生 0 或 1 段时，1 个有效向量即为新鲜，彻底杜绝死循环）。
  - `MemoryService.updateMemory` 与 `createMemoryWithId` 更新分支：当 `content !== existing.content || summary !== existing.summary` 时，在同一写事务内显式剔除 `embeddings` 与 `embeddingModel` 再 `store.put`；当文本未变时保留既有字段，且 `syncCachesAfterMutation` 同步保留 `storage.embeddings` / `storage.embeddingModel` 到单条缓存，防止缓存读出假缺失。
  - `EmbeddingQueue.processMemoryBatch` 在推理前若非 `force: true` 且 `mem` 已满足 `!isMemoryEmbeddingStale(mem)`，直接跳过推理（支撑多标签页锁接管与重复入队幂等）。

### Decision 7: 任务中心与记忆面板 UI 对齐
- **任务中心**：
  - `TaskCenterEmbeddingSection.vue`：区头 `:count="progress.remaining"`；队列行运行中展示 `已完成 X / Y`（含失败数提示如有）与分类型 ETA；无 `currentTask` 且 `remaining > 0` 时展示 `remaining`。
  - `useEmbeddingBackground.ts`：
    - `loadChapterBreakdown` 改为调用 `ChapterEmbeddingService.getBookEmbeddingStats(bookId)`；
    - 新增 `scanning` ref 包裹 `backfill` / `rebuildChapters` / `rebuildStale` 异步扫描；
    - `actionsDisabled` 覆盖 `embeddingStatus !== 'ready' || progress.running || scanning || progress.syncGated`；当 `progress.userPaused` 且非 `syncGated` 时，用户主动点击「补齐缺失 / 重建 / 重建旧向量」自动调用 `EmbeddingQueue.resume()` 启动消费；
    - 订阅 `BroadcastChannel('tsukuyomi:embedding-queue')` 在其他标签页完成批次时触发节流刷新；
    - `staleDismissed` 仅在确实入队成功且队列处于活跃状态时隐藏，队列结束回到空闲后复位（若仍有 stale 自动重新展示）。
- **记忆面板**：
  - `MemoryPanel.vue`：`showProgressBanner` 改为 `embeddingEnabled && (mem.remaining > 0 || (queueProgress.running && currentTask?.kind === 'memory') || (queueProgress.userPaused && mem.remaining > 0))`；百分比与计数取 `queueProgress.breakdown.memory`；`toggleQueuePause` 切换 `userPaused`。
- **书籍详情页**：
  - `useBookDetailsPage.ts`：增加对 `bookId` 变化的 watch，当服务已就绪时触发幂等 `triggerBackfill()`（由并发合并 + 单事务扫描 + 幂等检查保障零浪费）。

## Risks / Trade-offs

- **[Risk] 存量单元测试依赖旧行为（例如切目标语言后旧测试断言 `getChunksForChapter` 为空，或单测 mock `getChunksForBook` 而非 `getBookEmbeddingStats`）**
  → **Mitigation**：逐一审计受影响测试（`chapter-embedding-languages.test.ts`、`use-embedding-background.test.ts`、`embedding-queue.test.ts`、`book-service.test.ts`、`memory-service-queue.test.ts`），对属于旧缺陷或被新设计取代的断言按新规格更新，同时为每个新场景补充 TDD 回归测试（特别是「存量无 `semanticSignature` 切目标语言仍删旧重建」与「带 `semanticSignature` 切目标语言原地刷新且旧语言查询仍报 `CHAPTER_CACHE_REBUILDING`」两条路径都覆盖）。
- **[Risk] 首次部署后，未带 `semanticSignature` 的历史章节在第一次改译文或切语言时仍会触发一次重算**
  → **Mitigation**：这是刻意取舍——避免升级当天全库重算；只要该章重算一次后即带上 `semanticSignature`，此后所有译文/语言变更全部零推理原地刷新。
- **[Risk] `inspectBookChapters` 在超大书籍（如 1000+ 章）上一次性读取全书 `chapter-contents` 带来瞬时内存峰值**
  → **Mitigation**：单事务内按 50 章分批读取并只保留计算 `ChapterInputState` 所需的精简摘要/签名后立即释放段落对象；且 `useEmbeddingBackground` 仅在任务中心可见且后台区展开时才触发（100ms 节流）。
- **[Risk] Web Lock 在某些极端情况（如浏览器标签页冻结）阻塞其他标签页**
  → **Mitigation**：锁只在单次 `run()` 循环或单批维度持有，若标签页被关闭浏览器自动释放锁；若需进一步降低锁持有粒度，可按批次（或短窗口）释放再获取，避免长任务独占。

## Migration Plan

- 无需 IndexedDB 版本迁移或用户手动操作：`semanticSignature` 为可选字段，现有 `chapter-embeddings` 与 `memories` 数据完全向前兼容。
- 回滚策略：若需回退代码，旧代码忽略多余的 `semanticSignature` 字段且仍兼容 `inputSignature` / `targetLanguage`，无数据破坏风险。

## Open Questions

（无——所有关键边界与规格冲突已在设计与 delta specs 中明确收口。）
