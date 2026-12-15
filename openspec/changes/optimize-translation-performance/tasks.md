# Tasks

## 1. P0-1 章节缓存保活与增量书籍统计

- [x] 1.1 为 `booksStore.refreshBookFromStorage` 定向缓存失效与刷新原因元数据编写失败单元测试，再修改 `src/stores/books.ts` 与 `src/stores/task-queue.ts`（`editParagraphTranslations`、`editTitle`、`chapterWrite`）使其通过
- [x] 1.2 为 `getNovelCharCountAsync` 与大批量 `loadChapterContentsBatch`（供 `countStoredChaptersProgress`、`scanChapters` 等全书扫描使用）不污染 LRU 缓存编写失败单元测试，再修改 `src/utils/novel-utils.ts` 与 `src/utils/chapter-content-loader.ts` 使其通过
- [x] 1.3 为书籍详情页纯译文写回跳过原文字数重算并单章增量更新 `translationProgressState` 编写失败 UI 测试，再修改 `src/composables/book-details/useBookDetailsPage.ts` 使其通过

## 2. P0-2 WebGPU 低功耗、后台嵌入任务闸门与记忆预览优化

- [x] 2.1 为 `EmbeddingRuntime` 的 WebGPU `low-power` 偏好、512 条查询缓存与后台冷却时间编写失败单元测试，再修改 `src/services/embedding-runtime.ts` 与 `src/workers/local-reranker.worker.ts` 使其通过
- [x] 2.2 为 `EmbeddingQueue.applyTaskGate` 与 `taskGated` 状态（独立于 `userPaused` 和 `syncGated`）编写失败单元测试，再修改 `src/services/embedding-queue.ts`、`src/composables/main-layout/useMainLayoutShell.ts`、`src/composables/task-center/useEmbeddingBackground.ts`、`src/components/task-center/TaskCenterEmbeddingSection.vue` 及三语言 `embedding-ui.ts` 使其通过
- [x] 2.3 为 `useMemoryReferences` 在翻译运行且弹窗关闭时的延迟合并刷新及 `EmbeddingQueue` 运行期 `embedding-updated` 防抖不闪烁编写失败 UI 测试，再修改 `src/composables/book-details/useMemoryReferences.ts` 与 `src/composables/book-details/useBookDetailsPage.ts` 使其通过

## 3. P1 GPU 合成、动态星空、桌宠光晕与流式滚动优化

- [x] 3.1 移除高不透明度面板与非覆盖边栏（`DeskPet.vue`、`TaskCenterDesktop.vue`、`AppRightPanelDesktop.vue`、`TabletChatPanel.vue`、`AppHeader.vue`、`AppFooter.vue`、`ChapterToolbar.vue`）的冗余 `backdrop-filter`
- [x] 3.2 为 `ReadingSky` 窗口失焦暂停动画与 `throttled` 节流帧间隔编写失败 UI 测试，再优化 `src/components/novel/reading-sky.ts`、`src/components/novel/ReadingSky.vue`、`src/components/novel/ReadingBackground.vue` 与 `src/layouts/MainLayout.vue` 使其通过
- [x] 3.3 将 `src/components/desk-pet/DeskPetAvatar.vue` 的 `writing-glow` 改为合成器友好的 `opacity` 伪元素动画，并移除 `src/components/novel/translation-progress/TaskStream.vue` 的 `scroll-behavior: smooth`

## 4. P2 实体引用稳定、全文索引增量修补与按需 1Hz 时钟

- [x] 4.1 为术语/角色结构相等稳定性检查编写失败单元测试，实现 `src/composables/book-details/stable-entities.ts` 并接入 `src/composables/book-details/useBookDetailsPage.ts`
- [x] 4.2 为 `FullTextIndexService.patchChapters` 编写失败单元测试，修改 `src/services/full-text-index-service.ts` 与 `src/services/chapter-content-maintenance.ts` 实现小批量单章增量更新并在不满足条件时安全回退 `invalidateIndex`
- [x] 4.3 为 `useNowClock(active)` 按需启停定时器编写失败 UI 测试，再修改 `src/composables/translation-progress/useNowClock.ts`、`src/composables/task-center/useTaskCenter.ts` 与 `src/components/layout/AppHeader.vue` 使其通过

## 5. 全量验证与核对

- [x] 5.1 运行 `bun run test`（unit / ui / integration 全量测试）全部通过
- [x] 5.2 运行 `bun run lint`、`bun run type-check`、`bun run quality-check` 与 `bun x @fission-ai/openspec validate optimize-translation-performance --strict --no-interactive` 全部通过
