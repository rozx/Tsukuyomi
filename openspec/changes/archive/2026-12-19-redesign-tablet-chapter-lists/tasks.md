# Tasks

## 1. 共享进度工具与组件
- [x] 1.1 为 `chapterStatusPercent` 与 `countVolumeDoneChapters` 编写失败的单元测试，再在 `src/utils/chapter-status.ts` 实现并通过
- [x] 1.2 创建 `src/components/novel/ChapterProgressRing.vue` 微型 SVG 进度环组件

## 2. 阅读器平板侧栏目录改版
- [x] 2.1 为 `VolumesListTablet` / `TabletChapterRow` / `BookSidebar` 与平板竖屏抽屉自动收起编写失败的 UI 测试（覆盖合法 DOM 无嵌套 button、普通模式隐藏 `⋮`、管理模式显示 `⋮` 且拦截跳转、管理与多选互斥、骨架屏与切章 loading、竖屏选章与切设置自动收起抽屉）
- [x] 2.2 更新 `src/composables/book-details/useBookDetailsPage.ts`：新增 `isTabletCatalogManaging` / `toggleTabletCatalogManage`（与多选互斥）、暴露章节进度查询/统计函数、补齐竖屏选章与切换设置自动收起抽屉及 `onNavigateToChapterList` 打开平板侧栏
- [x] 2.3 重构 `src/components/novel/VolumesListTablet.vue` 与 `src/components/novel/TabletChapterRow.vue`（共享 `tablet-tree-more.css`）：去卡片外框、合法卷头 + chevron + 衬线名 + 卷进度、1px 引导线缩进、2 行折行标题、紧凑进度环、左竖条选中态、管理模式 `⋮`、加载骨架屏与 loading 态
- [x] 2.4 更新 `src/pages/book-details/BookSidebar.vue` 与 `src/pages/book-details/BookDetailsTablet.vue`：调整平板侧栏宽度（横屏 `18.5rem` / 竖屏 `20rem`）、目录头加入管理开关与互斥联动
- [x] 2.5 清理 `src/components/novel/volume-tree-row.css` 中不再被平板使用的 `.vt-*` 选择器，确保手机端不受影响

## 3. 书库平板详情章节树改版
- [x] 3.1 为 `BooksTabletChapterTree` 与 `useBooksTabletPage` 编写失败的 UI 测试（覆盖默认仅展开首卷、卷可彻底折叠为 0 章、全部展开/收起、新增卷/章入口触发、管理模式 `⋮` 与禁用跳转）
- [x] 3.2 更新 `src/composables/books-page/useBooksTabletPage.ts`：移除 `COLLAPSED_PREVIEW` 截断、切书默认展开首卷、新增 `allVolumesExpanded` / `toggleAllVolumes` / 卷进度与章节进度辅助函数、暴露新增卷/章方法
- [x] 3.3 重构 `src/pages/books-page/BooksTabletChapterTree.vue`、`src/pages/books-page/BooksTabletVolumeCard.vue` 与 `src/pages/books-page/BooksPageTablet.vue` 样式：按卷分区卡片 + 卷内响应式 CSS Grid（取消 `columns: 2`）、接入 `ChapterProgressRing`、头部补齐全部展开/收起 + 新建卷 + 新建章 + 管理按钮

## 4. 多语言与核验
- [x] 4.1 同步更新 `zh-CN`、`zh-TW`、`en-US` 的 `reader-ui.ts` 与 `library-ui.ts` 新增文案
- [x] 4.2 运行全量测试、`bun run lint`、`bun run type-check` 与 `bun run quality-check`，确认全部通过并核对 OpenSpec 场景
