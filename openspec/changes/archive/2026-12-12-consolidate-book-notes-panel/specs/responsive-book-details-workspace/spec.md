## MODIFIED Requirements

### Requirement: 工作区模式切换可恢复

系统 MUST 在不同工作模式间切换时保留当前编辑状态与阅读位置，避免重复操作；当用户在跨断点切换导致工作区变体换挂载时，系统 MUST 同样保留当前选中的章节、面板标签与滚动定位。手机端书籍概览页 MUST 继续提供平级的四段式分段标签（章节 / 术语 / 角色 / 记忆），不引入二级嵌套页签，并在切换到术语/角色/记忆时同步更新至统一路由 `/books/:id/settings/notes?tab=terms|characters|memory`。

#### Scenario: 模式切换后保留段落定位

- **WHEN** 用户从正文模式切换到术语或角色模式后再返回正文
- **THEN** 系统 MUST 恢复到先前段落位置与当前选中翻译版本

#### Scenario: 手机端四段标签与统一路由同步

- **WHEN** 用户在手机端书籍概览页依次点击「术语」「角色」「记忆」分段标签
- **THEN** 概览页 MUST 在当前分段内分别展示对应面板而不嵌套二级页签
- **AND** 路由 MUST 同步更新为 `/books/:id/settings/notes?tab=terms`、`?tab=characters`、`?tab=memory`

#### Scenario: 断点切换后保留工作区状态

- **WHEN** 用户在 BookDetailsPage 中选中章节或打开设定笔记的某一页签后，发生断点切换导致工作区变体重新挂载
- **THEN** 系统 MUST 在新变体中保留原先选中的章节、当前打开的页签（术语 / 角色 / 记忆）与滚动定位
