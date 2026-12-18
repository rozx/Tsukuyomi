# Proposal

## Why

在章节数量较多的书籍中，目录默认按正序从第一章开始排列，且每次打开书籍页面或从阅读返回目录时，滚动位置都会回到顶部。用户需要反复长距离下滑才能定位到最新章节或上次浏览的位置，影响阅读与翻译效率。

## What Changes

- **按书持久化的目录排序（正序 / 倒序）**：
  - 在 `useBookDetailsStore` 中新增按书籍 ID 存储的 `catalogSortOrder`（`'asc' | 'desc'`，默认 `'asc'`），持久化到 `localStorage`（`tsukuyomi-book-details-ui`）。
  - 新增纯函数 `sortCatalogVolumes(volumes, order)`：倒序时仅生成倒序展示视图（卷列表与每卷内章节列表同时倒序），不修改底层 `book.volumes` / `volume.chapters` 数据，不影响阅读上下章、AI 工具、同步、导出与对话框选项顺序。
  - 在桌面/平板侧栏目录头、手机端概览章节操作栏、手机端阅读器章节目录底部抽屉中同步展示排序结果，并在桌面/平板侧栏与手机端提供排序切换按钮；切换排序时将目录滚动位置重置为 `0` 并持久化。
  - 倒序展示模式下禁用拖拽重排与上移/下移操作，并在 composable 层加守卫，防止视觉索引与底层存储索引不一致导致误排序。
- **按书持久化的目录滚动位置记忆**：
  - 在 `useBookDetailsStore` 中新增按书籍 ID 存储的 `catalogScrollTop`（非负有限整数），持久化到 `localStorage`。
  - 新增 `useCatalogScrollMemory` composable：统一管理桌面/平板侧栏目录容器（`VolumesList` / `VolumesListTablet`）与手机端概览章节页（`window` 滚动）的防抖保存、切书/离开/卸载/断点切换前强制 flush，以及加载完成（`!isPageLoading && book`）后的安全恢复（恢复期间忽略程序化与布局截断触发的 `scroll` 事件，避免误覆盖已保存位置）。
- **三语文案同步**：在 `src/i18n/{zh-CN,zh-TW,en-US}/reader-ui.ts` 中新增目录排序按钮文案。

## Capabilities

### New Capabilities

- `book-catalog-navigation`: 定义书籍详情页目录的正序/倒序排序（含持久化、不修改源数据及倒序禁重排保护）与滚动位置记忆（防抖持久化、安全恢复、切书与跨变体保留）。

### Modified Capabilities

（无）

## Non-goals

- 不改动 `BooksPageTablet`（书库主从页）的章节树，本次聚焦于打开书籍后的 `BookDetailsPage`（桌面、平板、手机三个变体）。
- 不新增跨设备云端同步字段，排序与滚动位置仅作为本地 UI 状态保存在 `localStorage`。
- 不改变章节正文阅读区内部的滚动与段落虚拟化行为。

## Impact

- Store：`src/stores/book-details.ts`
- 工具与 composable：`src/components/novel/volumes-list-utils.ts`、`src/composables/book-details/useCatalogScrollMemory.ts`、`src/composables/book-details/useBookDetailsPage.ts`
- 组件与页面：`src/pages/book-details/BookSidebar.vue`、`src/components/novel/VolumesList.vue`、`src/components/novel/VolumesListTablet.vue`、`src/components/novel/ChapterListItem.vue`、`src/pages/book-details/BookMobileCatalogSortButton.vue`、`src/pages/book-details/BookMobileTabContent.vue`、`src/pages/book-details/BookMobileChapterTree.vue`、`src/pages/book-details/BookDetailsMobile.vue`、`src/pages/book-details/BookDetailsMobileOverview.vue`、`src/pages/book-details/BookDetailsMobileReader.vue`
- 多语言：`src/i18n/{zh-CN,zh-TW,en-US}/reader-ui.ts`
- 测试：`src/__tests__/book-details-store.test.ts`、`src/__tests__/volumes-list-utils.test.ts`、`src/__tests__/use-catalog-scroll-memory.ui.test.ts`、`src/__tests__/tablet-chapter-lists.ui.test.ts`
