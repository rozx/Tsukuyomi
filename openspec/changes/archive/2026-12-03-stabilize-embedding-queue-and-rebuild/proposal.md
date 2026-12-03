## Why

当前本地向量化队列与重建流程存在两类高频体验问题：一是「反复无意义重算」——修改任意一章/一卷标题或章节设置（包括每次 AI 翻译完保存章节译名）都会触发整本书所有章节 60 秒后全量重算；仅修改译文或切换目标语言也会因为 `inputSignature` 混入了预览片段而删掉整章向量重跑神经网络推理；空章节与部分单段长记忆会在每次打开书籍页或点击补齐时陷入死循环。二是「队列与进度不准确」——正在执行的批次被移出 `pending` 导致计数不守恒、最后一项提前归零且无法对执行中项去重；任务中心的「已嵌入 / 旧向量」统计与队列扫描口径分裂；记忆与章节混用同一个 ETA 窗口；单批失败与空向量被错误计入 `completed`；强制重建期间进度条停在 100% 看不出进展，且串行 N+1 事务扫描缺乏并发合并与跨标签页协调。

## What Changes

- **精准触发与语义/元数据解耦（消除无效重算）**：
  - `BookService.editTitle` 修改章节标题时只维护该章，修改卷标题仅失效全文索引，不再调用 `maintainWholeBooks` 触发全书重算；`editParagraphTranslations` / `editParagraphTranslationGroups` 仅维护实际变更的章节 ID。
  - 章节向量记录新增可选 `semanticSignature`（仅由原文切块与原始标题计算），与 `inputSignature`（含目标语言与双语预览片段）分离。原文与模型版本未变、仅译文或目标语言变化时，原子原地刷新 `textSnippet` / `targetLanguage` / `inputSignature` 并保留既有向量，零推理且不泄漏旧语言片段；未带 `semanticSignature` 的存量新鲜缓存保持有效，不因升级触发全库重算。
  - `maintainChapterContent` 改为基于缓存对账结果（`reconcileChapterCache`）仅对真正需要重新推理的章节调用 `markChapterDirty`；`ChapterEmbeddingService.embedChapter` 默认幂等跳过新鲜缓存，仅显式强制重建（`force: true`）才无条件重算。
  - 空章节（无非空段落）不再被 `findChaptersNeedingEmbedding` 或 `enqueueAllChaptersForRecompute` 入队，彻底结束空章死循环。
- **单一事实源的批量状态检查与记忆一致性修复**：
  - 新增单事务批量检查 `ChapterEmbeddingService.inspectBookChapters(bookId)` 替代逐章 N+1 事务扫描；`findChaptersNeedingEmbedding` 与任务中心 `useEmbeddingBackground` 的章节统计共用此单一事实源（统一扣除空章节、过滤孤儿 chunk，对齐模型版本、目标语言、输入签名与 `title` chunk 判定）。
  - `isMemoryEmbeddingStale` 与共享的 `buildMemorySegments` 对齐，消除 `summary === content` 或单段超长记忆的无限重算；`MemoryService.updateMemory` 与 `createMemoryWithId` 在文本变化时于同一事务清除旧 `embeddings` / `embeddingModel`（文本未变时缓存同步保留向量字段），防止刷新丢失内存队列后永久漏算。
- **精确的 `EmbeddingQueue` 状态机、守恒计数与多标签页防重算**：
  - 显式追踪 `inFlight` 批次：去重同时覆盖 `pending` 与 `inFlight`（执行中若收到新的脏标或强制重建请求，合并为最多 1 次后续重算）；进度快照新增 `inFlight`、`failed` 与 `remaining`（`pending + inFlight`），严格守恒 `total === completed + failed + inFlight + pending`。
  - 按 `memory` / `chapter` 分别维护 ETA 滑动窗口并分项估算，避免几十毫秒的记忆与数秒的章节混算导致 ETA 剧烈漂移。
  - 修复推理返回 `null` 或非 Worker 掉线失败误计为 `completed`、`requeueFront` 与外部重复入队叠加导致 `total` 漂移、以及 `cancel` 清空队列后未重置会话计数的问题。
  - 对同书并发扫描（`enqueueBacklog` / `enqueueChapterBacklog` / `enqueueAllChaptersForRecompute`）做 Promise 合并；`EmbeddingQueue.run()` 通过按轮次持有的 Web Lock 防止多标签页并发重复推理，并通过 BroadcastChannel 通知其他标签页刷新统计。
- **任务中心与记忆面板进度展示准确化**：
  - 任务中心「后台 · 向量化」区头徽标显示未完成总数 `remaining`；增加扫描态（`scanning`）防重复点击，重建/执行期间清晰展示队列本次会话的进度（含完成/总数与失败提示）而非仅依赖静态满格的已嵌入条；暂停/恢复与旧向量提示状态与队列真实状态对齐。
  - `MemoryPanel` 的进度横幅改为按 `breakdown.memory` 展示记忆维度进度，暂停按钮对齐 `userPaused`，不再混显章节与其他书籍计数；书籍详情页切换 `bookId` 时同步触发当前书的幂等 backfill。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `chapter-embedding-search`: 精准化章节变更维护范围；拆分 `semanticSignature` 与 `inputSignature`，使原文未变时的译文修改与目标语言切换可在原子刷新语言/片段元数据后复用向量；空章节不入队且不计入可嵌入总数；`embedChapter` 支持默认幂等跳过与显式强制重建；任务中心章节统计与单事务 backlog 扫描共用同一事实源；同步修正规格中已滞后于实现的切块长度（100 字）、向量维度（384 维）与原文语义输入描述。
- `semantic-memory-embedding`: `EmbeddingQueue` 追踪 `inFlight` 与 `failed`，保证 `total === completed + failed + inFlight + pending`、`remaining === inFlight + pending` 且去重覆盖 `pending + inFlight`；按 `memory` / `chapter` 拆分 ETA 估算；修复失败/空向量/重入队/取消的计数偏差；增加并发扫描合并与跨标签页单执行者防重算；记忆 stale 判定与分段器对齐并在文本更新事务内清除旧向量。
- `header-task-center`: 后台向量化区头徽标展示含进行中项在内的未完成总数（`remaining`），在扫描与重建期间提供防重入状态与会话进度反馈，记忆面板进度横幅按记忆维度独立展示。

## Impact

- **数据模型与持久化**：[chapter-embedding.ts](file:///F:/Projects/Tsukuyomi/Tsukuyomi/src/models/chapter-embedding.ts) 新增可选字段 `semanticSignature?: string`（无需升级 IndexedDB 版本，存量记录向前兼容）；[library-persistence.ts](file:///F:/Projects/Tsukuyomi/Tsukuyomi/src/services/library-persistence.ts) 暴露实际变更的 `changedChapterIds`。
- **服务层**：[book-service.ts](file:///F:/Projects/Tsukuyomi/Tsukuyomi/src/services/book-service.ts)、[chapter-content-maintenance.ts](file:///F:/Projects/Tsukuyomi/Tsukuyomi/src/services/chapter-content-maintenance.ts)、[chapter-embedding-service.ts](file:///F:/Projects/Tsukuyomi/Tsukuyomi/src/services/chapter-embedding-service.ts)、[embedding-queue.ts](file:///F:/Projects/Tsukuyomi/Tsukuyomi/src/services/embedding-queue.ts)、[memory-service.ts](file:///F:/Projects/Tsukuyomi/Tsukuyomi/src/services/memory-service.ts)、[memory-embedding-lookup.ts](file:///F:/Projects/Tsukuyomi/Tsukuyomi/src/utils/memory-embedding-lookup.ts)、[chapter-embedding-debouncer.ts](file:///F:/Projects/Tsukuyomi/Tsukuyomi/src/utils/chapter-embedding-debouncer.ts)。
- **界面与 Composable**：[useEmbeddingBackground.ts](file:///F:/Projects/Tsukuyomi/Tsukuyomi/src/composables/task-center/useEmbeddingBackground.ts)、[TaskCenterEmbeddingSection.vue](file:///F:/Projects/Tsukuyomi/Tsukuyomi/src/components/task-center/TaskCenterEmbeddingSection.vue)、[TaskCenterEmbeddingBook.vue](file:///F:/Projects/Tsukuyomi/Tsukuyomi/src/components/task-center/TaskCenterEmbeddingBook.vue)、[MemoryPanel.vue](file:///F:/Projects/Tsukuyomi/Tsukuyomi/src/components/novel/MemoryPanel.vue)、[MemoryQueueProgressBanner.vue](file:///F:/Projects/Tsukuyomi/Tsukuyomi/src/components/novel/MemoryQueueProgressBanner.vue)、[useBookDetailsPage.ts](file:///F:/Projects/Tsukuyomi/Tsukuyomi/src/composables/book-details/useBookDetailsPage.ts)。
- **文案与测试**：三套 i18n（`zh-CN` / `zh-TW` / `en-US`）中 `embedding-ui.ts` / `memory-ui.ts` 少量补充文案；需更新并新增覆盖上述所有场景的 Vitest 回归测试（`embedding-queue.test.ts`、`chapter-embedding-languages.test.ts`、`chapter-embedding-service.test.ts`、`use-embedding-background.test.ts`、`book-service.test.ts`、`memory-service-queue.test.ts` 等）。
