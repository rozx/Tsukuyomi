# book-catalog-navigation Specification

## Purpose

定义书籍详情页目录的正序/倒序排序（含按书持久化、不修改源数据及倒序禁重排保护）与滚动位置记忆（防抖持久化、安全恢复、切书与跨变体保留）。

## Requirements

### Requirement: 书籍目录支持按书持久化排序

系统 MUST 在 `BookDetailsPage` 的目录（桌面侧栏、平板侧栏、手机端概览章节标签页与手机端阅读器章节抽屉）中支持正序（`'asc'`，默认）与倒序（`'desc'`，最新在前）切换，并按书籍 ID 将排序偏好持久化到本地 `localStorage`（`tsukuyomi-book-details-ui`）。

#### Scenario: 切换为倒序后卷与章节倒序显示且不修改源数据

- **WHEN** 用户在某本书的目录头点击排序切换按钮从正序切换为倒序
- **THEN** 卷列表与每卷内的章节列表 MUST 同时按倒序渲染（最新卷和最新章排在最前）
- **AND** 底层 `book.volumes` 与 `volume.chapters` 的顺序 MUST 保持不变，阅读器上一章/下一章、对话框卷选项、批量顺序、同步与导出不受影响

#### Scenario: 排序偏好按书持久化并在重开时恢复

- **WHEN** 用户将书籍 A 设为倒序、保持书籍 B 为正序，随后刷新或重新打开应用
- **THEN** 书籍 A 的目录 MUST 仍为倒序，书籍 B 的目录 MUST 仍为正序
- **AND** 旧版本 `localStorage` 缺少 `catalogSortOrder` 或包含非法值时 MUST 安全回退为 `'asc'`

#### Scenario: 倒序模式下禁用重排操作

- **WHEN** 书籍目录处于倒序显示模式
- **THEN** 桌面端拖拽重排与触屏上移/下移按钮、平板端与手机端章节操作菜单中的上移/下移项 MUST 被禁用
- **AND** `onDrop` / `onMoveChapter` 逻辑层 MUST 拒绝执行重排，编辑、删除、批量多选与章节跳转 MUST 继续可用

#### Scenario: 切换排序时目录回到顶部

- **WHEN** 用户在目录滚动到中部或底部后点击切换正序/倒序
- **THEN** 系统 MUST 将当前书籍的目录滚动位置重置为 `0` 并持久化，使新排在最前的章节立即可见

### Requirement: 书籍目录支持按书持久化滚动位置记忆

系统 MUST 按书籍 ID 在本地 `localStorage`（`tsukuyomi-book-details-ui`）中记录目录滚动位置（`catalogScrollTop`），并在重新打开书籍、切换回目录或跨设备变体切换后恢复到上次滚动的位置。

#### Scenario: 滚动位置防抖保存并在重开书籍时恢复

- **WHEN** 用户在桌面或平板侧栏目录（或手机端概览「章节」页签）滚动到指定位置并等待防抖完成，然后离开并重新打开同一本书
- **THEN** 系统 MUST 在书籍加载完成且目录退出骨架屏加载态后恢复到上次保存的 `scrollTop`
- **AND** 加载骨架屏期间或程序化恢复过程中触发的 `scroll` 事件 MUST NOT 把已保存的位置覆盖为 `0`

#### Scenario: 切换书籍或卸载前立即刷写待保存滚动位置

- **WHEN** 用户滚动目录后立即切换到另一本书、打开章节（手机端）、离开页面或切换桌面/平板断点（防抖尚未触发）
- **THEN** 系统 MUST 立即将上一本书/上一视口缓存的滚动位置写入 store，不得丢失或读取拆卸中 DOM 的 `0`

#### Scenario: 手机端非章节页签与阅读器不污染目录滚动记忆

- **WHEN** 用户在手机端从「章节」页签切换到「术语/角色/记忆」页签，或进入章节阅读器并滚动正文
- **THEN** 系统 MUST NOT 用其他页签或阅读器的滚动位置覆盖该书已保存的目录滚动位置
- **AND** 返回手机端概览「章节」页签时 MUST 恢复先前保存的目录滚动位置

#### Scenario: 损坏或负数滚动位置安全兜底

- **WHEN** `localStorage` 中保存的 `catalogScrollTop` 包含负数、`NaN`、`Infinity` 或非数值
- **THEN** 读取与写入 MUST 安全清洗为非负有限整数（异常值回退为 `0`）
