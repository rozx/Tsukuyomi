# Proposal

## Why

平板端的两处章节列表——阅读器侧栏目录（`VolumesListTablet` + `TabletChapterRow`）与书库详情章节树（`BooksTabletChapterTree`）——存在明显的排版、空间利用与交互问题，且两处视觉与操作模式彼此割裂：

1. **阅读器侧栏目录**：在 `17rem`（272px）窄侧栏内套用手机端带外边距和圆角边框的 `.vt-tree` 卡片，且每行同时塞入 28px 左缩进、状态图标、百分比文字与常驻 `⋮` 按钮，导致单行截断的章节标题可用宽度仅约 105px（约 8～9 个汉字）；卷头缺少折叠箭头、层级对比弱且存在 `<button>` 嵌套 `<button>` 的非法 HTML 结构；竖屏抽屉下点选章节或设置入口后抽屉不会自动收起；缺少加载骨架屏与切章加载指示。
2. **书库详情章节树**：采用 CSS `columns: 2` 搭配 `.tl-tree-group { break-inside: avoid }`，单卷书会空掉整个右半屏，多卷书展开时后续卷在左右列之间跳动，竖屏窄宽下也未降为单列；默认“折叠”仍强制展示前 5 章无法真正收起；头部缺少新增卷 / 新增章节触发入口（尽管对话框已挂载）。

## What Changes

- **统一平板章节进度视觉**：新增轻量 `ChapterProgressRing` SVG 组件与 `chapter-status.ts` 纯函数（百分比计算、卷完成章数统计），阅读器侧栏与书库详情共用同一套进度环语言。
- **改版阅读器平板侧栏目录**：
  - 侧栏宽度微调为横屏 `18.5rem`、竖屏抽屉 `20rem`（上限 `86%`）；取消 `.vt-tree` 的外框、圆角与左右 margin，让目录全宽融入侧栏。
  - 目录头新增「管理 / 完成」开关（与批量「多选」互斥）：普通阅读模式下隐藏行尾 `⋮` 按钮，仅在管理模式显示 `⋮` 并禁用行跳转防误触；多选模式照常保留复选框与 `ChapterBatchBadge`。
  - 卷头改为合法交互容器 + 旋转折叠箭头 + 衬线卷名 + 卷级完成进度（`已译/总章`）；章节行改用 1px 树形引导线缩进、最多 2 行折行标题、紧凑进度环（仅翻译中显示百分比徽章）、左侧 2.5px 薄蓝选中竖条；补齐页面加载骨架屏与切章 loading 指示。
  - 平板竖屏下点选章节或侧栏设置快捷项后自动收起目录抽屉；触发返回章节列表时在平板上打开目录侧栏。
- **改版书库平板详情章节树**：
  - 取消 CSS `columns: 2` 瀑布流，改为按卷纵向分区卡片，每卷含折叠箭头、衬线卷名、卷级进度条与 `已译/总章` 计数，支持真正折叠为 0 章（切书时默认展开首卷）。
  - 卷内章节采用响应式 CSS Grid（`repeat(auto-fill, minmax(248px, 1fr))`），单卷自动多列铺满、竖屏自然退化为单列，增删展开绝不跳列；每张章节卡展示进度环、最多 2 行标题与序号/状态副文本。
  - 章节区头部补齐「全部展开 / 全部收起」「+ 卷」「+ 章」与「管理 / 完成」按钮，复用已挂载的 `AddVolumeDialog` / `AddChapterDialog`。
- **同步三语（zh-CN / zh-TW / en-US）新增文案**。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `tablet-page-layouts`: 更新平板书库主从布局中的章节树规范（按卷分区卡片 + 卷内响应式网格 + 完整卷折叠与增删入口），并新增平板阅读器侧栏章节目录的排版、管理/多选模式与竖屏抽屉闭环交互要求。

## Impact

- 样式与组件：`src/pages/book-details/BookDetailsTablet.vue`、`src/pages/book-details/BookSidebar.vue`、`src/components/novel/VolumesListTablet.vue`、`src/components/novel/TabletChapterRow.vue`、`src/components/novel/ChapterProgressRing.vue`、`src/components/novel/tablet-tree-more.css`、`src/components/novel/volume-tree-row.css`、`src/pages/books-page/BooksPageTablet.vue`、`src/pages/books-page/BooksTabletChapterTree.vue`、`src/pages/books-page/BooksTabletVolumeCard.vue`
- Composable 与工具：`src/utils/chapter-status.ts`、`src/composables/book-details/useBookDetailsPage.ts`、`src/composables/books-page/useBooksTabletPage.ts`
- 多语言：`src/i18n/{zh-CN,zh-TW,en-US}/reader-ui.ts`、`src/i18n/{zh-CN,zh-TW,en-US}/library-ui.ts`
- 测试：`src/__tests__/chapter-status.test.ts`、`src/__tests__/tablet-chapter-lists.ui.test.ts`
- 不修改数据模型、同步协议、桌面端 `VolumesList` 或手机端 `BookMobileChapterTree`。
