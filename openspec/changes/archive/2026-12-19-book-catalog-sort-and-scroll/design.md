# Design

## Context

`BookDetailsPage` 由薄分派器编排，`useBookDetailsPage` 持有状态并注入 Desktop / Tablet / Mobile 三个变体：

- **Desktop**：`BookSidebar.vue` → `VolumesList.vue`（滚动容器 `.volumes-container`）
- **Tablet**：`BookSidebar.vue` → `VolumesListTablet.vue`（滚动容器 `.vt-tree`）
- **Mobile Overview**：`BookDetailsMobileOverview.vue` → `BookMobileTabContent.vue` → `BookMobileChapterTree.vue`（主滚动在 `window`；`.mbd-scroll` 与 `.mbd-tree` 为 `overflow: visible/hidden`）
- **Mobile Reader 章节 picker**：`BookDetailsMobileReader.vue` → `MobileBottomSheet` → `BookMobileChapterTree.vue`（独立抽屉滚动容器）

`useBookDetailsStore` 已使用 `localStorage` 键 `tsukuyomi-book-details-ui` 按 `bookId` 持久化 `expandedVolumes` 与 `selectedChapter`，并在 `App.vue` 启动时同步 `loadState()`。

## Decisions

### 1. 排序与滚动位置存入 `useBookDetailsStore`（按书维度，纯本地）

- 新增 `CatalogSortOrder = 'asc' | 'desc'`、`catalogSortOrder: Record<string, CatalogSortOrder>` 与 `catalogScrollTop: Record<string, number>`。
- 默认值为 `'asc'` 与 `0`；写入默认值时删除对应键，保持 `localStorage` 体积精简。
- 读取与写入都做防御性清洗：仅接受 `'asc' | 'desc'`，滚动位置取 `Math.max(0, Math.round(v))` 并过滤 `NaN` / `Infinity` / 负数 / 损坏结构，兼容旧版本 `localStorage` 数据。

### 2. 派生视图排序，绝不修改底层 `book.volumes`

- `sortCatalogVolumes(volumes, order)` 返回新数组：`'asc'` 浅拷贝返回，`'desc'` 将卷数组及每卷的 `chapters` 数组分别倒序（不修改原数组与原对象）。
- `useBookDetailsPage` 保留 `volumes` 为规范顺序（供对话框 `volumeOptions` 等使用），新增 `sortedVolumes` 专供目录树渲染（`BookSidebar` 与 `BookMobileChapterTree`）。
- 倒序时（`isCatalogReversed === true`）：
  - 禁用 `ChapterListItem` 的拖拽与上移/下移按钮；
  - 禁用 `VolumesListTablet` 右键/更多菜单中的上移/下移；
  - 禁用 `BookDetailsMobileOverview` 章节操作抽屉中的上移/下移；
  - 在 `useBookDetailsPage` 的 `onDrop` / `onMoveChapter` 入口加守卫直接返回，避免误用视觉索引改写存储顺序。
- 编辑/删除卷与章节按 ID 定位、批量多选按 ID 与原卷对象判定，因此在倒序下完全正常。

### 3. 统一由 `useCatalogScrollMemory` 承担防抖保存与安全恢复

- **保存**：监听滚动事件（桌面/平板为 `VolumesList` / `VolumesListTablet` 通过 `defineExpose({ scrollContainer })` 暴露的 DOM 容器，手机端为 `isMobileOverviewCatalogActive` 时的 `window`）。滚动时缓存 `pendingBookId` 与 `pendingScrollTop`，150ms 防抖写入 store。
- **强制 flush**：在 `bookId` 切换（flush 上一本书）、容器解绑/变体切换、组件卸载、`beforeunload`/`pagehide`、手机端点击章节跳转或离开概览章节页签前，立即把缓存值写入 store，避免丢失最后一次滚动，也绝不从正在拆卸的 DOM 上读取 `0`。
- **安全恢复**：
  - 桌面/平板等待 `book !== undefined && !isPageLoading` 且容器已挂载，再经 `nextTick()` 将 `el.scrollTop` 设为已保存值（避免骨架屏高度过小导致被浏览器钳位并误写 `0`）。
  - 手机端等待 `isMobileOverviewCatalogActive` 为真且 `book !== undefined && !isPageLoading`，经 `nextTick()` 调用 `window.scrollTo({ top, behavior: 'instant' })`。
  - 恢复期间与赋值后的下一帧内忽略 `scroll` 事件，防止程序化滚动或加载过渡把已保存位置覆盖为 `0`。
- **排序切换重置**：用户切换正序/倒序时取消待恢复状态与防抖定时器，将当前书籍保存的滚动位置重置为 `0`，并立即滚动回顶部，确保立刻看到新排在最前面的章节。

### 4. 手机端阅读器章节 picker 的边界取舍

- `BookDetailsMobileReader` 内的章节目录底部抽屉复用 `BookMobileChapterTree`，自动使用 `sortedVolumes` 并提供轻量排序切换入口。
- 由于底部抽屉不包含概览页顶部的 Hero / 统计区，其滚动坐标系与概览页 `window.scrollY` 不同，因此不与 `catalogScrollTop[bookId]` 混用，避免恢复时产生固定像素偏移。

## Risks / Trade-offs

- **风险**：旧版本 `localStorage` 字段缺失或被篡改 → 通过 `sanitize*` 清洗函数兜底回到默认值。
- **风险**：书变短后旧的 `scrollTop` 超出当前最大滚动距离 → 浏览器原生钳位至底部，符合用户“回到原位置附近”的预期；后续用户滚动时自然更新。
- **风险**：桌面与平板断点切换导致 `VolumesList` / `VolumesListTablet` 互换挂载 → `setCatalogScrollElement` 先 flush 旧缓存再挂载新容器触发恢复，位置不丢失。
