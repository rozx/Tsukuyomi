## 1. 章节缓存双签名与精准维护（消除无效重算）

- [x] 1.1 在 `src/models/chapter-embedding.ts` 为 `ChapterEmbedding` 添加可选 `semanticSignature?: string` 字段，保持现有记录向前兼容。
- [x] 1.2 先写失败测试（`chapter-embedding-languages.test.ts`、`chapter-embedding-service.test.ts`）：覆盖 `semanticSignature` 写入、存量无 `semanticSignature` 新鲜缓存不触发重算、原文未变时改译文/改译名/切目标语言原地刷新 `textSnippet`/`targetLanguage`/`inputSignature` 且零推理（旧语言查询仍报 `CHAPTER_CACHE_REBUILDING`）、以及 `embedChapter` 默认幂等跳过与 `force: true` 强制重算。
- [x] 1.3 在 `src/services/chapter-embedding-service.ts` 拆出 `semanticSignature`（仅 `batchInputs`）并实现 `reconcileChapterCache(chapterId)`；更新 `writeChunksForChapter` 返回 `'written' | 'stale-input'`；更新 `embedChapter` 支持 `options?: { force?: boolean }` 与默认幂等校验。
- [x] 1.4 先写失败测试（`book-service.test.ts`、`chapter-embedding-languages.test.ts`）：覆盖 `BookService.editTitle` 改单章标题仅维护该章、改卷标题不标脏任何章节、`editParagraphTranslations`/`editParagraphTranslationGroups` 无实际变更不标脏、`maintainChapterContent` 仅对 `reconcileChapterCache` 返回 `'needs-embed'` 的章节调 `markChapterDirty`。
- [x] 1.5 更新 `src/services/library-persistence.ts`（返回 `changedChapterIds`）、`src/services/book-service.ts`（收敛 `editTitle` 与段落编辑的维护范围）和 `src/services/chapter-content-maintenance.ts`（改用 `reconcileChapterCache` 决定标脏或取消防抖/队列）。

## 2. 单事务章节状态检查与记忆一致性修复

- [x] 2.1 先写失败测试（`chapter-embedding-service.test.ts`、`chapter-embedding-backlog-title.test.ts`）：覆盖空章节不进入 `findChaptersNeedingEmbedding` 与 `enqueueAllChaptersForRecompute`、单事务批量检查排除已删章节孤儿 chunk、正确识别模型过期/语言不匹配/签名不匹配/缺 `title` chunk，以及扫描时原地刷新可复用元数据的章节。
- [x] 2.2 在 `src/services/chapter-embedding-service.ts` 实现单事务分批读取的 `inspectBookChapters(bookId)` 与 `getBookEmbeddingStats(bookId)`，重构 `findChaptersNeedingEmbedding(bookId)` 复用同一事实源（消除 N+1 事务）。
- [x] 2.3 先写失败测试（`embedding-queue.test.ts`、`memory-service-queue.test.ts`）：覆盖长单段记忆（`summary === content` 或空正文+超长摘要）不被 `isMemoryEmbeddingStale` 死循环判旧；`MemoryService.updateMemory` 与 `createMemoryWithId` 文本修改后在写事务内清除旧 `embeddings`/`embeddingModel`，文本未变时保留缓存与持久化向量。
- [x] 2.4 将 `buildMemorySegments` 下沉到 `src/utils/memory-embedding-lookup.ts`，让 `isMemoryEmbeddingStale` 与之对齐；更新 `src/services/memory-service.ts` 的 `updateMemory`、`createMemoryWithId` 与 `syncCachesAfterMutation`。

## 3. EmbeddingQueue 状态机、计数守恒、分类型 ETA 与跨标签页协调

- [x] 3.1 先写失败测试（`embedding-queue.test.ts`）：覆盖 `inFlight`/`failed`/`remaining` 计数守恒（`total === completed + failed + inFlight + pending` 且 `remaining === inFlight + pending`）、执行中项的去重与 `dirtyWhileInFlight` 合并（含 `force` 升级）、最后一项执行中 `remaining` 不提前归 0、非 Worker 掉线失败与 `embedBatch` 返回 `null` 计入 `failed` 而非 `completed`、`requeueFront` 不虚增 `total`、`cancel` 清空队列时重置统计并派发 `idle`。
- [x] 3.2 先写失败测试（`embedding-queue.test.ts`）：覆盖分 `memory`/`chapter` 独立 ETA 滑动窗口估算（缺失某类样本返回 `null`、混合队列按类型加总）、同书并发扫描 Promise 合并、`enqueueAllChaptersForRecompute` 过滤空章节并以 `force: true` 入队、以及 Web Lock 单执行者与 BroadcastChannel 通知行为。
- [x] 3.3 重构 `src/services/embedding-queue.ts`：落地 `inFlight`、`dirtyWhileInFlight`、`failed`、`remaining`、`force` 透传、分类型 `recentTimings`、精确失败/空向量/重入队/取消处理、并发扫描合并、非强制记忆幂等跳过，以及按轮次 Web Lock 与 `tsukuyomi:embedding-queue` BroadcastChannel 广播。

## 4. 任务中心、记忆面板与书籍页对齐

- [x] 4.1 先写失败测试（`use-embedding-background.test.ts`、`memory-panel` 相关测试）：覆盖任务中心章节统计走 `getBookEmbeddingStats`、区头计数使用 `remaining`、扫描态防重复点击与同步闸门禁用、主动点击补齐/重建在 `userPaused` 时自动恢复、强制重建期展示队列会话进度（含完成/总数与失败提示）、BroadcastChannel 触发跨标签页统计刷新，以及 `MemoryPanel` 横幅仅反映 `breakdown.memory` 与 `userPaused`。
- [x] 4.2 更新 `src/composables/task-center/useEmbeddingBackground.ts`、`src/components/task-center/TaskCenterEmbeddingSection.vue`、`src/components/task-center/TaskCenterEmbeddingBook.vue` 与三套 i18n（`zh-CN`/`zh-TW`/`en-US` 的 `embedding-ui.ts`）。
- [x] 4.3 更新 `src/components/novel/MemoryPanel.vue`、`src/components/novel/MemoryQueueProgressBanner.vue`（按记忆维度展示进度并修复暂停切换）与 `src/composables/book-details/useBookDetailsPage.ts`（监听 `bookId` 切换触发幂等 backfill）。

## 5. 回归验证与质量门禁

- [x] 5.1 运行全部相关及完整测试套件：`bun run test`，确保全部测试通过且无回归。
- [x] 5.2 运行覆盖率与完整质量检查：`bun run test:coverage && bun run lint && bun run type-check && bun run quality-check`，确保全部通过且无未抑制的 Fallow / ESLint 告警。
