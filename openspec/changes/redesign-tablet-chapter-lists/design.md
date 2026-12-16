# Design

## Architecture & Component Structure

### 1. 共享进度状态与微进度环
- 在 `src/utils/chapter-status.ts` 增加纯函数：
  - `chapterStatusPercent(byChapter, chapterId): number | null`：返回章节已译百分比（0–100，无段落或未加载时返回 `null`）。
  - `countVolumeDoneChapters(byChapter, chapters): number`：统计指定卷内状态为 `'done'` 的章节数。
- 新增无状态叶子组件 `src/components/novel/ChapterProgressRing.vue`：
  - Props：`status: ChapterStatus`、`percent?: number | null`。
  - 渲染 14×14 SVG：已完成为绿色轻填充圆环+对勾，翻译中为按 `percent` 绘制的圆弧，未翻译为淡灰虚线圆。
  - 由 `TabletChapterRow.vue` 与 `BooksTabletChapterTree.vue` 共同使用，不引入外部依赖。

### 2. 阅读器平板侧栏目录（`BookDetailsTablet` / `BookSidebar` / `VolumesListTablet` / `TabletChapterRow`）
- **侧栏尺寸与去框化**：
  - `BookDetailsTablet.vue` 横屏 `.book-sidebar` 设为 `18.5rem`，竖屏 overlay 抽屉设为 `20rem`（`max-width: 86%`）。
  - `VolumesListTablet.vue` 移除 `.vt-tree` 的圆角边框、背景卡片和 `margin: 6px 12px 10px`，改为全宽可滚动区域（`padding: 4px 10px 12px`），与 `TabletChapterRow.vue` 通过 `tablet-tree-more.css` 共享行尾 `⋮` 按钮样式；`volume-tree-row.css` 仅保留手机端 `.mbd-tree-row*` 供 `BookDetailsMobile` 使用。
- **管理模式与多选模式互斥**：
  - `useBookDetailsPage.ts` 新增本地状态 `isTabletCatalogManaging = ref(false)` 与 `toggleTabletCatalogManage()`。
  - 进入多选模式时自动退出管理模式；进入管理模式时若处于多选模式则先退出多选。切书时重置管理模式。
  - `BookSidebar.vue` 在平板目录头部提供：
    - 普通模式：`管理` 按钮（切换 `isTabletCatalogManaging`）、`多选`、`添加新卷`、`添加新章节`。
    - 管理模式：高亮的 `完成` 按钮、`添加新卷`、`添加新章节`（隐藏多选，降低工具栏拥挤度）。
    - 多选模式：保持既有 `选未翻译` 与 `退出`。
- **行结构与可访问性**：
  - `VolumesListTablet.vue` 卷头改用 `<div role="button" tabindex="0" :aria-expanded="...">`（支持 Enter / Space 切换折叠），彻底消除 `<button>` 内嵌 `<button>` 的非法结构；左侧为随展开状态旋转 90° 的 `pi-chevron-right`，标题用衬线体，右侧显示卷级完成统计（有进度快照时显示 `done/total`，否则显示章数）；仅在 `managing && !selecting` 时显示 `⋮` 按钮。
  - 展开后的章节包在带 1px 左侧引导线的 `.vt-chapters-group` 内。
  - `TabletChapterRow.vue` 支持最多 2 行标题（`-webkit-line-clamp: 2`）；选中态渲染左侧 2.5px `--tsukuyomi-300` 指示条与轻渐变底色；左侧按优先级展示加载旋转图标（`isLoading`）→ 复选框（`selecting`）→ `ChapterProgressRing`；右侧在多选模式渲染 `ChapterBatchBadge`（遵守 `batch-chapter-tasks` 规格），在管理模式渲染 `⋮`，在普通模式仅当状态为 `'inProgress'` 且百分比有效时显示紧凑百分比胶囊。管理模式下点击章节行不触发跳转。
  - 当 `isPageLoading` 为 true 时渲染骨架屏占位。
- **平板竖屏抽屉闭环**：
  - `useBookDetailsPage.ts` 在 `navigateToChapterInternal`、`navigateToNotesSetting`、`navigateToTranslationSetting`、`navigateToUpdateSetting` 中，当 `isTablet.value && isPortrait()` 时自动将 `isTabletSidebarOpen.value = false`。
  - `onNavigateToChapterList` 中当 `isTablet.value` 时将 `isTabletSidebarOpen.value = true`。

### 3. 书库平板详情章节树（`BooksPageTablet` / `BooksTabletChapterTree` / `BooksTabletVolumeCard` / `useBooksTabletPage`）
- **按卷分区卡片 + 响应式 Grid**：
  - 移除 `.tl-tree` 的 `columns: 2` 和 `break-inside: avoid`。
  - 每卷由 `BooksTabletVolumeCard.vue` 渲染为 `.tl-vol-card` 纵向分区卡片（降低 `BooksTabletChapterTree.vue` 模板复杂度）：头部含旋转 `pi-chevron-right`、衬线卷名、内联微型进度条（`done / total`）、`已译 done/total` 计数，以及编辑模式下的 `⋮`。
  - 展开的卷内渲染 `.tl-vol-grid`（`display: grid; grid-template-columns: repeat(auto-fill, minmax(248px, 1fr)); gap: 6px;`），每章为独立网格项：左侧 `ChapterProgressRing`，主体为最多 2 行章节标题 + 序号与状态副文本（如 `#01 · 已译完` / `进行中 65%` / `未开始`），编辑模式下右侧显示 `⋮` 且点击不跳离页面。
- **真正可折叠与默认展开策略**：
  - 移除 `COLLAPSED_PREVIEW = 5` 与 `visibleChapters` 截断逻辑。
  - 切书时初始化 `expandedVolumes`：默认展开第一卷（单卷书即全部展开），其余卷收起；用户可自由点击卷头彻底收起为 0 章。
  - `useBooksTabletPage.ts` 新增 `allVolumesExpanded`、`toggleAllVolumes()`、`volDoneCount(vol)`、`volProgressPercent(vol)`、`chStatus(id)`、`chPercent(id)`，并暴露 `openAddVolume()` / `openAddChapter()` 驱动已挂载的 `AddVolumeDialog` / `AddChapterDialog`。
- **章节区头部操作栏**：
  - 保留标题与统计加载提示，右侧依次放置「全部展开 / 全部收起」「+ 卷」「+ 章」「管理 / 完成」。

## Trade-offs & Risks
- 平板横屏侧栏从 `17rem` 微增至 `18.5rem`（增加 24px），在 1024px 横屏下正文双栏仍有 672px 可用空间，且随时可通过顶部开关折叠；换来标题可视区大幅提升且告别截断。
- `volume-tree-row.css` 原先供平板与手机共享；改版后平板使用独立的新结构与样式，`volume-tree-row.css` 仍完整服务 `BookDetailsMobile`（清理掉未使用的 `.vt-*` 选择器避免死样式）。
