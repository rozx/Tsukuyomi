# Design

## Context

当前 `BookDetailsPage` 通过路由 `books/:id/settings/:setting(terms|characters|memory|translation|update)` 分别挂载 5 个面板；桌面与平板在侧栏 `BookSidebarSettingsMenu` 提供 5 个入口，手机端在 `BookDetailsMobileOverview` 通过 `BookMobileSegTabs` 提供「章节 / 术语 / 角色 / 记忆」四段式切换。`TerminologyPanel`、`CharacterSettingPanel`、`MemoryPanel` 各自包含完整的搜索、导入/导出、新增/编辑/删除、撤销与告警提示逻辑，并在顶部渲染各自的 `.panel-header`。

## Goals / Non-Goals

**Goals**
- 将术语、角色、记忆在桌面/平板端合并为「设定笔记」单一侧栏入口与单页 Tab 面板。
- 统一 URL 为 `/books/:id/settings/notes?tab=terms|characters|memory`，旧路径 `/books/:id/settings/(terms|characters|memory)` 通过路由重定向平滑兼容。
- 手机端维持现有四段式概览标签，避免二级嵌套 Tab，同时与新路由保持同步，跨断点切换保留当前 Tab。
- 复用既有三个子面板的完整业务逻辑，避免代码分叉，并在内嵌态下消除重复标题区。

- 统一三个子面板的工具栏、卡片网格、空状态与编辑/详情/删除弹窗视觉风格，并在共享 `AdaptiveDialog` / `useAdaptiveDialog` 中修复平板端弹窗默认被撑满 `92vw × 92vh` 的全局问题。

**Non-Goals**
- 不修改术语、角色、记忆的批量操作、筛选、导入导出与记忆向量化核心业务逻辑。
- 不修改 `BookTranslationSettingsPanel` 与 `BookUpdatePanel` 的路由与交互。
- 不改变外部 Agent / MCP 的工具名与数据结构（`describeAppPage` 继续识别 `/books/:id/settings/notes` 为 `kind: 'book_settings', section: 'notes'`）。

## Decisions

1. **路由设计与旧路径重定向**：
   - 保留静态重定向规则 `books/:id/settings/:legacyTab(terms|characters|memory)` → `/books/:id/settings/notes?tab=<legacyTab>`（保留原有其他 query 参数并规范 `tab` 为小写），置于 `books/:id/settings/:setting(notes|translation|update)` 之前。
   - 新增纯函数工具模块 `src/composables/book-details/book-notes-route.ts` 集中负责 `BookNotesTab` 类型守卫、`parseBookNotesTab`（处理单值、数组、大小写与非法值回退至 `'terms'`）、`buildBookNotesRoute` 和 `buildLegacyBookSettingRedirect`，便于直接进行边界单测。
2. **状态同步与 Tab 记忆**：
   - `SettingMenu` 收缩为 `'notes' | 'translation' | 'update'`。
   - `useBookDetailsPage` 维护 `activeNotesTab: Ref<BookNotesTab>`（默认 `'terms'`）。路由命中 `notes` 时以 `parseBookNotesTab(route.query.tab)` 为准；切换书籍且新路由未显式指定有效 `tab` 时重置为 `'terms'`。从侧栏点击「设定笔记」时跳转至当前记住的 `activeNotesTab` 并写入 `?tab=...`，避免用户切去章节再返回时丢失刚刚编辑的 Tab。
3. **合并面板结构与窄窗适配**：
   - 新建 `src/components/novel/BookNotesPanel.vue`，接收 `book` 与 `activeTab` props，向上 emit `update:activeTab`，不直接耦合页面 `inject`，便于独立测试与复用。
   - 面板顶部为 `.panel-header`（显示「设定笔记」标题 + 当前 Tab 的简短说明）紧接独立的水平 `<nav role="tablist">`（术语 / 角色 / 记忆，带图标与数量角标，支持 `ArrowLeft` / `ArrowRight` / `Home` / `End` 键盘切换）。Tab 栏放在 `.panel-header` 之外，确保 Electron 桌面窗口拉窄到 `<= 640px` 隐藏 `.panel-header` 时，Tab 栏依然可见可用。
   - 为 `TerminologyPanel`、`CharacterSettingPanel`、`MemoryPanel` 增加可选 `embedded?: boolean` prop（默认 `false`），`embedded` 为 `true` 时不渲染子面板自身的 `.panel-header`，仅保留操作栏与内容列表。
4. **记忆条数轻量统计**：
   - 在 `MemoryService` 增加 `countBookMemories(bookId)`，通过 IndexedDB `by-bookId` 索引的 `countFromIndex` 直接计数，不读取或反序列化正文与嵌入向量。
   - `BookNotesPanel` 监听 `book.id` 变更与 `MemoryService.addMemoryChangeListener`（忽略 `accessed` 事件），用递增请求号避免切书竞态，保持记忆 Tab 角标与数据实时一致。
5. **弹窗表单基底与 `AdaptiveDialog` 平板默认尺寸修复**：
   - 抽取 `DialogFormField.vue` 与 `entity-dialog.css` 统一术语、角色、记忆弹窗的字段布局、单星号必填标记、轻量提示与底栏动作。
   - 在共享的 `src/composables/useAdaptiveDialog.ts`（以及 `AdaptiveDialog.vue` 响应式透传）修正平板默认尺寸策略：未显式传入 `tabletWidth` / `tabletHeight` 时，继承 `desktopWidth`（`maxWidth: '92vw'`）与可选 `desktopHeight`（未设置时省略 `height` 让高度自适应内容，`maxHeight: '92vh'`）；桌面端补充 `maxWidth: '96vw'` 避免窄窗溢出；显式传入 `tabletWidth` / `tabletHeight` 时继续生效（上限 `96vw` / `96vh`）。全站所有基于 `AdaptiveDialog` 的弹窗自动受益，并移除各弹窗中冗余的 `tablet-width` / `tablet-height="auto"` 补丁。

## Risks / Trade-offs

- **旧路径书签与截图脚本**：旧路径 `/books/:id/settings/terms|characters|memory` 通过 Vue Router 重定向继续可用，同时更新 `scripts/screenshots/shots.ts` 直接指向新路径 `/settings/notes?tab=characters`。
- **子面板切换状态**：每次切 Tab 时仅挂载当前激活的子面板，避免三个面板同时订阅和渲染大量卡片造成内存/性能开销；术语、角色、记忆自身的数据均由 Pinia store / IndexedDB 持久保存，不丢数据。
