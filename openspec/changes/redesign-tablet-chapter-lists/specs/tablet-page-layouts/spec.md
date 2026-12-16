# tablet-page-layouts Specification (Delta)

## MODIFIED Requirements

### Requirement: 平板书库主从布局

`BooksPageTablet` MUST 采用主从布局：左侧书籍列表（~320px 宽，包含搜索与收藏筛选），右侧详情区展示选中书籍的封面、标题、标签、进度、统计五项与按卷分区卡片组织的章节目录（卷内使用响应式 CSS Grid，不得使用 CSS multi-column 瀑布流），并提供「继续翻译 / 编辑元数据 / 导出」以及章节区的「全部展开/收起 / 新建卷 / 新建章节 / 管理」操作。

#### Scenario: 点击列表项切换详情

- **WHEN** 用户点击书籍列表中的某本书
- **THEN** 详情区 MUST 立即更新为该书内容，路径 MUST NOT 改变（无需跳转），选中态 MUST 通过内联高亮（左侧薄藍 inset-shadow）体现

#### Scenario: 详情区按钮仅绑定现有行为

- **WHEN** 用户点击详情区的「继续翻译」或「编辑元数据」或「导出」
- **THEN** 每个按钮 MUST 调用 `injectBooksPage()` 中已存在的方法或触发现有路由跳转，MUST NOT 新增 store action 或 service 调用

#### Scenario: 搜索与计数

- **WHEN** 用户在左侧搜索框输入
- **THEN** 列表 MUST 用 `ctx.filteredBooks` / `ctx.searchQuery` 过滤，并在表头展示总数与收藏数（与 `BooksPageMobile` 规则一致）

#### Scenario: 卷卡片折叠、全展开与响应式网格排布

- **WHEN** 选中书籍包含一个或多个卷
- **THEN** 切换书籍时默认仅展开第一卷（单卷书即展开该卷）；点击任意卷头 MUST 完整展开或彻底收起为 0 章（不得保留强制截断预览）；展开卷内的章节 MUST 以响应式 CSS Grid 自适应铺满容器宽度（单卷书不留右半屏空白），头部「全部展开 / 全部收起」按钮 MUST 一键展开或收起所有卷

#### Scenario: 书库章节区新增卷与新增章节入口

- **WHEN** 用户在平板书库详情的章节区头部点击「新建卷」或「新建章节」
- **THEN** 系统 MUST 打开已挂载的 `AddVolumeDialog` 或 `AddChapterDialog`（由 `useChapterManagement` 驱动），保存后立即反映在章节列表中

#### Scenario: 书库章节区管理模式

- **WHEN** 用户点击章节区头部的「管理」按钮进入管理模式
- **THEN** 卷头与章节卡片 MUST 显示行尾 `⋮` 操作菜单按钮，点击章节卡片主体 MUST NOT 跳转到阅读器；再次点击「完成」后隐藏 `⋮` 并恢复点击进入阅读器

## ADDED Requirements

### Requirement: 平板阅读器侧栏章节目录

平板书籍详情页侧栏的章节目录（`VolumesListTablet` 与 `TabletChapterRow`）SHALL 采用无外框卡片的全宽目录排布，优先保障章节标题可读性，并在普通阅读、管理与批量多选三种模式间清晰切换；平板竖屏下通过叠层抽屉选择章节或切换书籍设定后 MUST 自动收起抽屉。

#### Scenario: 无外框全宽布局与多行标题展示

- **WHEN** 平板阅读器侧栏渲染卷与章节列表
- **THEN** 目录列表 MUST 不包裹在带外边距和边框的独立卡片框内，卷头 MUST 使用无嵌套 `<button>` 的合法交互容器并带展开状态箭头、衬线卷名与卷级完成进度（`已译/总章` 或章数），章节行 MUST 允许标题最多 2 行折行显示，选中章节 MUST 以左侧高亮指示条标示，普通阅读模式下仅对翻译中章节展示紧凑百分比徽章并隐藏行尾 `⋮`

#### Scenario: 管理模式与多选模式互斥

- **WHEN** 用户在平板目录头部点击「管理」进入管理模式
- **THEN** 卷头与章节行 MUST 显示行尾 `⋮` 动作菜单按钮，点击章节行主体 MUST NOT 触发章节跳转；若此前处于批量多选模式 MUST 先退出多选；当用户进入批量多选模式时 MUST 自动退出管理模式，并按 `batch-chapter-tasks` 规格展示复选框与完成度/队列徽章

#### Scenario: 页面加载骨架屏与切章加载反馈

- **WHEN** 书籍页面正在加载（`isPageLoading === true`）或正在加载当前选中的章节内容
- **THEN** 页面加载时目录 MUST 显示骨架屏占位；切章加载期间目标章节行 MUST 显示加载旋转图标并阻止重复点击

#### Scenario: 平板竖屏抽屉选章或切换设置后自动收起

- **WHEN** 平板处于竖屏朝向且左侧目录抽屉处于打开状态，用户点击任意章节（非多选、非管理模式）或点击侧栏中的翻译设置 / 设定笔记 / 检查更新入口
- **THEN** 系统 MUST 完成导航并自动将 `isTabletSidebarOpen` 设为 `false` 收起抽屉；当触发返回章节列表动作时 MUST 在平板端将 `isTabletSidebarOpen` 设为 `true` 打开目录
