# Proposal

## Why

在运行章节翻译、润色或校对任务时，系统会出现明显的 GPU 满载、风扇狂转和整机卡顿。根因来自多条叠加路径：
1. 每次翻译批次写回（`editParagraphTranslations` → `refreshBookFromStorage`）会清空整本书的章节内容 LRU 缓存并替换 Pinia 中的 `Novel` 引用，进而触发书籍详情页并发执行整书字数重算与整书翻译进度重算，反复全量读取并解析 IndexedDB 章节内容，同时持续丢弃全文索引和术语/角色缓存引用；
2. 本地嵌入与重排依赖的 `@huggingface/transformers` 默认将 ONNX WebGPU `powerPreference` 设为 `'high-performance'`（强制唤醒独立显卡），且翻译期间后台 `EmbeddingQueue` 与前台查询竞争 GPU/CPU，`useMemoryReferences` 还会被后台 `embedding-updated` 与翻译记忆写入反复唤醒做全章向量检索；
3. 桌面端多个高不透明度（96%）悬浮层/边栏叠加了大半径 `backdrop-filter: blur()`，动态星空 `ReadingSky` 在窗口失焦与翻译高负载下仍全速重绘，桌宠头像每帧动画重算 `filter: drop-shadow`，流式日志每 100ms 叠加 `scroll-behavior: smooth`，同时存在多个常驻空转的 1Hz 定时器。

需要从数据缓存、本地推理调度、GPU 合成渲染与主线程开销四个维度系统性消除翻译期和日常闲置期的无效资源消耗。

## What Changes

- **P0-1 章节缓存保活与增量统计**：
  - `booksStore.refreshBookFromStorage` 支持按需定向失效章节缓存（`invalidateChapters?: 'all' | readonly string[]`）并把已加载章节写回缓存，记录刷新原因（`translation-only` / `metadata-only` / `full`）；`editParagraphTranslations` 仅定向失效当前写入章，`editTitle` 不清空章节缓存。
  - `getNovelCharCountAsync`、`countStoredChaptersProgress` 及全书顺序扫描改用单事务不污染 LRU 的 `readChapterContentsUncached`。
  - `useBookDetailsPage` 在同一本书的纯译文写入时跳过整书原文字数重算（`calculateStats`），并对 `translationProgressState` 执行单章增量更新；仅在结构/书籍/目标语言变化或首次计算时执行全书统计。
- **P0-2 本地 WebGPU 低功耗、翻译期后台嵌入闸门与记忆预览节流**：
  - `EmbeddingRuntime` 与 `local-reranker.worker` 在 WebGPU 探测与 ONNX 后端初始化时均显式配置 `powerPreference: 'low-power'`，避免唤醒独立显卡；扩大 `EmbeddingRuntime` 查询缓存上限至 512，放宽后台 `document` 推理冷却间隔以降低持续占空比。
  - `EmbeddingQueue` 新增独立于 `userPaused` 与 `syncGated` 的前台任务闸门 `applyTaskGate(shouldPause)`（`taskGated`），在存在运行中章节翻译/润色/校对任务时自动暂缓后台批量向量化，任务结束后自动恢复；任务中心「后台 · 向量化」区增加对应的三语言状态提示。
  - `useMemoryReferences` 在前台翻译任务运行且记忆弹窗未打开时延迟响应记忆变更事件，待弹窗打开或翻译结束后合并执行一次刷新；对后台向量化队列运行期间密集触发的 `embedding-updated` 事件延长合并窗口且不提前清零计数，避免徽标闪烁和反复全章向量化。
- **P1 GPU 合成与动画降载**：
  - 移除 `DeskPet`、`TaskCenterDesktop`、`AppRightPanelDesktop`、`TabletChatPanel`（96% 不透明表面）以及不覆盖滚动正文的 `AppHeader`、`AppFooter`、`ChapterToolbar` 上的冗余 `backdrop-filter: blur()`。
  - `ReadingSky` / `reading-sky.ts` 复用 `Euler`/`Vector3` 实例并缓存新月渐变消除逐帧分配；在窗口失焦时暂停画布与云雾动画；在存在运行中翻译任务时将画布帧间隔放宽至低帧率（约 8 FPS）；增加 `contain: layout style paint` 与云雾层 `will-change: transform` 防止逐帧模糊重栅格化。
  - `DeskPetAvatar` 将运行中动画从 `filter: drop-shadow(...)` 改为合成器友好的 `opacity` 光晕伪元素动画。
  - `TaskStream` 移除 `.stream-panel` 的 `scroll-behavior: smooth`，避免 100ms 自动滚底持续打断平滑滚动动画。
- **P2 主线程抖动消除**：
  - `useBookDetailsPage` 对 `stableTerminologies` 与 `stableCharacterSettings` 做结构相等比较后再决定是否替换数组引用，保留下游术语/角色筛选和高亮 WeakMap 缓存。
  - `FullTextIndexService` 新增小批量章节增量更新接口 `patchChapters(bookId, chapterIds)`，在索引已存在且单次修改少量章节时仅重建变更章节的索引文档而非销毁整书索引。
  - `useNowClock` 支持按需开关（`active?: MaybeRefOrGetter<boolean>`），`useTaskCenter` 仅在任务中心可见且存在运行中任务时运行 1Hz 时钟，`AppHeader` 仅在已同步且存在下次同步时间时运行倒计时定时器。

## Capabilities

### New Capabilities
- `chapter-content-cache-efficiency`: 保证单章写回与元信息编辑不误清空全书章节内容缓存，全书统计/扫描不污染阅读 LRU，书籍详情页在纯译文写回时跳过原文字数重算并增量更新进度，稳定术语/角色引用，以及对既有全文索引执行单章增量更新。

### Modified Capabilities
- `semantic-memory-embedding`: 增加 WebGPU `low-power` 偏好设置、放宽后台推理冷却并扩大查询缓存，新增独立于用户暂停和同步闸门的翻译任务闸门 `taskGated`。
- `chapter-embedding-search`: 任务中心后台向量化区展示因翻译任务暂缓的状态提示，不影响用户手动暂停状态。
- `local-search-reranking`: 本地重排 Worker 初始化 WebGPU 时显式使用 `low-power` 功耗偏好。
- `translation-memory-visibility`: 记忆预览在翻译运行且弹窗关闭时延迟合并刷新，后台批量嵌入写回期间避免高频全章重算与计数闪烁。
- `moonlit-reading-background`: 动态阅读背景在窗口失焦时暂停动画，在翻译任务运行期间降低画布刷新帧率。

## Impact

- **Stores & Services**: `src/stores/books.ts`, `src/utils/novel-utils.ts`, `src/services/chapter-content-service.ts`, `src/services/agent-base/chapters/chapter-progress.ts`, `src/services/agent-base/chapters/paragraph-scan.ts`, `src/services/full-text-index-service.ts`, `src/services/chapter-content-maintenance.ts`, `src/services/embedding-runtime.ts`, `src/services/embedding-queue.ts`, `src/workers/local-reranker.worker.ts`
- **Composables**: `src/composables/book-details/useBookDetailsPage.ts`, `src/composables/book-details/useMemoryReferences.ts`, `src/composables/main-layout/useMainLayoutShell.ts`, `src/composables/task-center/useEmbeddingBackground.ts`, `src/composables/task-center/useTaskCenter.ts`, `src/composables/translation-progress/useNowClock.ts`
- **UI & i18n**: `src/layouts/MainLayout.vue`, `src/components/novel/ReadingBackground.vue`, `src/components/novel/ReadingSky.vue`, `src/components/novel/reading-sky.ts`, `src/components/desk-pet/DeskPet.vue`, `src/components/desk-pet/DeskPetAvatar.vue`, `src/components/task-center/TaskCenterDesktop.vue`, `src/components/task-center/TaskCenterEmbeddingSection.vue`, `src/components/novel/translation-progress/TaskStream.vue`, `src/components/layout/AppHeader.vue`, `src/components/layout/AppFooter.vue`, `src/components/layout/AppRightPanelDesktop.vue`, `src/components/layout/TabletChatPanel.vue`, `src/components/novel/ChapterToolbar.vue`, `src/i18n/{zh-CN,zh-TW,en-US}/embedding-ui.ts`
- **无破坏性变更**：所有公开方法的新参数均为可选且保持向后兼容默认值；不改变 IndexedDB schema 或云端同步格式。
