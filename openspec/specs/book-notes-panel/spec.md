# book-notes-panel Specification

## Purpose

定义书籍详情页「设定笔记」合并页面的路由、标签切换、计数展示、子面板内嵌与旧路径兼容行为。

## Requirements

### Requirement: 设定笔记统一路由与旧路径重定向

系统 SHALL 使用 `/books/:id/settings/notes` 承载书籍的术语、角色与记忆设置，并通过查询参数 `tab`（取值 `terms`、`characters`、`memory`）标识当前激活的页签。未提供 `tab` 或提供非受支持取值时，系统 SHALL 默认选中 `terms`。历史路径 `/books/:id/settings/terms`、`/books/:id/settings/characters`、`/books/:id/settings/memory` MUST 自动重定向到 `/books/:id/settings/notes?tab=<对应页签>`。

#### Scenario: 直接访问带 tab 参数的设定笔记路由

- **WHEN** 用户访问 `/books/:id/settings/notes?tab=characters`
- **THEN** 系统 SHALL 渲染该书的设定笔记页面并激活「角色」页签

#### Scenario: 缺少或非法 tab 参数时回退到术语页签

- **WHEN** 用户访问 `/books/:id/settings/notes` 或 `/books/:id/settings/notes?tab=unknown`
- **THEN** 系统 SHALL 渲染该书的设定笔记页面并默认激活「术语」页签

#### Scenario: 访问旧路径自动重定向

- **WHEN** 用户访问 `/books/:id/settings/terms`、`/books/:id/settings/characters` 或 `/books/:id/settings/memory`
- **THEN** 路由 SHALL 重定向到 `/books/:id/settings/notes?tab=terms`、`?tab=characters` 或 `?tab=memory`，并保留其他原有查询参数

### Requirement: 设定笔记合并面板与页签切换

桌面和平板端 SHALL 通过 `BookNotesPanel` 在同一页面内提供「术语」「角色」「记忆」三个水平页签，顶部使用固定标题与固定总述，切换页签时不引起页签栏上方内容跳动。页签栏 MUST 具备无障碍语义（`tablist` / `tab` / `tabpanel` 与 `aria-selected`），支持鼠标点击与键盘左右方向键切换，并在切换页签时同步更新 URL 的 `tab` 查询参数。内嵌渲染的三个子面板 MUST 隐藏各自重复的顶部标题区，并统一工具栏搜索框宽度、操作按钮尺寸与图标加文字样式、内容区 `DataView` 网格与按需分页（仅超过单页条目数时显示分页器）、空状态风格及卡片标题层级；在窄桌面窗口下页签栏 MUST 保持可见。

#### Scenario: 点击或按键切换页签并同步路由

- **GIVEN** 用户在桌面或平板端位于设定笔记页面的「术语」页签
- **WHEN** 用户点击「记忆」页签（或通过键盘方向键切换到「记忆」）
- **THEN** 主内容区 SHALL 切换为 `MemoryPanel`（内嵌模式，不重复显示大标题）
- **AND** URL SHALL 同步更新为 `/books/:id/settings/notes?tab=memory`

#### Scenario: 页签显示实时数量角标

- **GIVEN** 某书籍有 2 条术语、1 位角色与 3 条记忆
- **WHEN** 用户打开该书的设定笔记页面
- **THEN** 三个页签 SHALL 分别显示对应数量角标（术语 2、角色 1、记忆 3）
- **AND** 当记忆新增或删除时，记忆页签的计数 SHALL 随之更新

#### Scenario: 窄窗口下页签栏保持可见

- **GIVEN** 应用处于桌面布局且窗口宽度不大于 640px
- **WHEN** 用户位于设定笔记页面
- **THEN** 顶部水平页签栏 MUST 保持可见，用户仍可切换三个页签

### Requirement: 记忆按书轻量计数

`MemoryService` SHALL 提供按书籍 ID 统计记忆总数的 `countBookMemories(bookId)` 方法，仅通过索引计数而不读取记忆正文或嵌入向量；空书返回 `0`。

#### Scenario: 统计单本书籍记忆数量

- **GIVEN** 数据库中书籍 `b1` 有 2 条记忆、书籍 `b2` 有 1 条记忆
- **WHEN** 调用 `MemoryService.countBookMemories('b1')` 与 `MemoryService.countBookMemories('b3')`
- **THEN** 返回值 SHALL 分别为 `2` 与 `0`
