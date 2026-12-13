# Proposal

## Why

书籍详情页左侧栏的 `SETTINGS` 菜单目前平铺了 5 个入口（翻译设置、术语设置、角色设置、记忆管理、检查更新），既占用目录区垂直空间，也让术语、角色与记忆这三类关系紧密的翻译参考资料被迫分散在三个独立面板之间频繁往返切换。将三者合并为单一「设定笔记」页面并以 Tab 区分，可以让侧栏结构更精简，并提升集中维护书籍参考资料的体验。

## What Changes

- 桌面与平板端书籍详情页侧栏 `SETTINGS` 菜单由 5 项精简为 3 项：翻译设置、设定笔记、检查更新（展开态与折叠态同步精简）。
- 新增合并面板 `BookNotesPanel`，以统一标题区与水平 Tab 栏（术语 / 角色 / 记忆，带各分类计数角标与键盘无障碍支持）承载既有 `TerminologyPanel`、`CharacterSettingPanel`、`MemoryPanel` 的全部功能，内嵌时隐藏子面板重复的顶部标题区。
- 统一路由为 `/books/:id/settings/notes?tab=terms|characters|memory`（缺省或非法 `tab` 默认回退到 `terms`）；旧路由 `/books/:id/settings/(terms|characters|memory)` 自动重定向到新路由并保留对应 `tab` 查询参数。
- 手机端书籍详情概览页保持现有的四段式分段标签（章节 / 术语 / 角色 / 记忆），不引入二级嵌套 Tab；点击术语/角色/记忆时同步更新至统一的 `/books/:id/settings/notes?tab=...` 路由，跨断点切换时保留当前标签。
- 新增 `MemoryService.countBookMemories(bookId)` 用于按书籍索引轻量统计记忆条数，并监听记忆变更事件实时更新角标。
- 统一三个子面板的工具栏、卡片网格、空状态与编辑/详情/删除弹窗风格，并在共享 `AdaptiveDialog` / `useAdaptiveDialog` 修复平板端弹窗默认被撑满 `92vw × 92vh` 的全局尺寸问题。
- 同步更新三语 i18n、帮助文档及截图脚本路径。

## Capabilities

### New Capabilities

- `book-notes-panel` — 将术语、角色与记忆设置合并为统一「设定笔记」页，支持 Tab 切换、数量角标、统一路由查询参数与旧路径自动重定向。

### Modified Capabilities

- `desktop-book-details-workspace` — 桌面与平板侧栏将术语/角色/记忆三入口合并为「设定笔记」，上下文条与主内容区对应切换。
- `responsive-book-details-workspace` — 手机端保持四段式概览标签并与统一路由同步，保证跨断点切换后标签不丢失。
- `tablet-component-variants` — 共享 `AdaptiveDialog` / `useAdaptiveDialog` 在平板端默认继承 `desktopWidth`（上限 `92vw`）与可选 `desktopHeight`（未设置时自适应内容高度，上限 `92vh`），避免全站平板弹窗被强撑满屏。

## Impact

涉及路由配置、`useBookDetailsPage` 组合式函数、书籍详情桌面/平板/手机端组件、`TerminologyPanel`/`CharacterSettingPanel`/`MemoryPanel` 内嵌模式与弹窗基底、`AdaptiveDialog`/`useAdaptiveDialog` 平板尺寸策略、`MemoryService` 按书计数方法、三语 i18n、帮助文档、截图清单及相关单元测试。不改变 IndexedDB 表结构、同步协议或 Agent 基底数据写入逻辑。
