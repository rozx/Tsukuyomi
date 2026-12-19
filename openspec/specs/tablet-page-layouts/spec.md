# tablet-page-layouts Specification

## Purpose
定义平板端各页面布局（首页、书库、书籍详情、设置、AI 模型、帮助、NotFound），并复用移动端的 composable。

## Requirements

### Requirement: 平板首页双列仪表盘

`IndexPageTablet` MUST 呈现双列仪表盘：顶部问候区 + 两栏卡片区（左侧为正在进行的翻译任务 / 右侧为继续阅读）+ 五列统计条 + 四列快速操作 + 三列最近阅读网格，所有数据 MUST 从 `injectIndexPage()` 直接读取，不得新增字段。

#### Scenario: 有正在进行任务时渲染任务卡

- **WHEN** `useAIProcessingStore().hasActiveTasks === true` 并且能从现有数据解析出当前书籍 / 章节 / 段落进度
- **THEN** 首页 MUST 在左侧卡片中渲染任务元数据（章节名、书名、进度条、ETA 占位），并提供跳转到该书籍的按钮；该按钮 MUST 复用 `ctx.navigateToBookDetails` 或等价现有行为

#### Scenario: 无正在进行任务时降级

- **WHEN** 没有正在进行的任务
- **THEN** 首页 MUST NOT 渲染任务卡，继续阅读卡 MUST 占满 `grid` 宽度或按双列布局退化为单列

#### Scenario: 统计与最近阅读直接绑定 composable

- **WHEN** 渲染统计条与最近阅读网格
- **THEN** 数据 MUST 来自 `ctx.totalBooks`、`ctx.totalChapters`、`ctx.totalWords`、`ctx.starredBooks`、`ctx.recentBooks`；平板 MUST NOT 引入新的计算属性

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

### Requirement: 平板书籍详情工作区

`BookDetailsTablet` MUST 通过复用 `BookDetailsDesktop` 的响应式分支（`isSmallScreen === true` 时的小屏工作区）呈现书籍详情页：左侧卷/章节 sidebar、基于 `workspaceMode` 切换的主内容区（目录 / 内容 / 术语 / 人物 / 记忆 / 设置）、顶部工作区 Tab 条。MUST NOT 引入新的 `Paragraph*` / `VolumesList*` / `ChapterContentPanel*` 子组件或拷贝。

#### Scenario: 平板宽度下激活小屏工作区

- **WHEN** 设备变体为 `tablet`
- **THEN** `BookDetailsTablet` MUST 渲染 `BookDetailsDesktop`；由于 `useBookDetailsPage().isSmallScreen = isPhone || isTablet`，桌面变体内部 MUST 自动进入 `workspaceMode` 切换模式（目录 / 内容 / 设置），而不是并列三栏

#### Scenario: 工作区 Tab 之间切换

- **WHEN** 用户在平板工作区切换 Tab（目录 / 内容 / 设置 / 术语 / 人物 / 记忆）
- **THEN** 切换 MUST 调用现有 `ctx.workspaceMode` / `ctx.selectedSettingMenu` setter，MUST NOT 引入新的 store 字段或 composable 方法

#### Scenario: 章节选择触发内容加载

- **WHEN** 用户在左侧卷/章节 sidebar 点击章节
- **THEN** 章节加载 MUST 走现有 `ctx.loadChapter` 或等价 action；内容呈现 MUST 使用既有 `ChapterContentPanel`（段落原文/译文按当前实现纵向堆叠，tablet 不引入新的双栏段落组件）

#### Scenario: 段落操作复用现有 action

- **WHEN** 用户在内容区选中段落并触发重新翻译 / 润色 / 校对等操作
- **THEN** 调用 MUST 映射到 `useParagraphTranslation` 或等价 composable 中已暴露的 action，MUST NOT 新增操作入口

### Requirement: 平板设置页居中模态与横向 Tab

`SettingsPageTablet` MUST 将设置呈现为壳层内的一张居中卡片（约 820px × 640px），含标题「设置」、横向 Tab 条（AI 模型 · 代理设置 · API Keys · 同步设置 · 爬虫设置 · 导入/导出 · 记忆注入），以及对应 Tab 的内容面板。

#### Scenario: 默认选中 AI 模型 Tab

- **WHEN** 用户进入 `/settings`
- **THEN** 横向 Tab 条 MUST 默认高亮「AI 模型」，下方内容区 MUST 渲染 `AIModelSettingsTab`

#### Scenario: 横向 Tab 切换

- **WHEN** 用户点击其他 Tab（如「API Keys」）
- **THEN** 内容区 MUST 切换到对应的现有组件（`ApiKeysSettingsTab` / `ProxySettingsTab` / `SyncSettingsTab` / `ScraperSettingsTab` / `ImportExportTab` / `MemoryInjectionTab`），并通过路由或 `injectSettingsPage()` 暴露的当前 Tab 状态保持同步

#### Scenario: AI 模型 Tab 双列表单网格

- **WHEN** 用户停留在 AI 模型 Tab
- **THEN** 内容区 MUST 以双列网格呈现四个任务下拉（翻译 / 校对和润色 / 术语翻译 · 章节摘要 / 助手），并提供指向 API Keys 的信息提示卡

### Requirement: 平板 AI 模型与帮助页布局

`AIPageTablet` 与 `HelpPageTablet` MUST 复用各自 `*Desktop` 变体（已内置响应式断点），平板宽度下自动渲染 `p-3 sm:p-4 lg:p-6` 的紧凑网格（AI）与 `w-64` 侧边栏 + 主文档双栏（Help）。MUST NOT 拷贝 DataView、编辑对话框或文档渲染组件为 tablet 专用副本。

#### Scenario: AI 模型页复用 DataView 响应式网格

- **WHEN** 设备变体为 `tablet`
- **THEN** `AIPageTablet` MUST 渲染 `AIPageDesktop`；其 `DataView` MUST 自然适配 tablet 视口，模型卡片按单列布局渲染，添加 / 编辑 / 删除等交互 MUST 走既有 dialogs

#### Scenario: 帮助页两栏导航

- **WHEN** 用户在 `HelpPageTablet` 左侧点击某篇文档
- **THEN** 右侧文章区 MUST 加载对应文档（通过现有 `useHelpPage()` 暴露的 `navigateToDocument`），路由 MUST 更新为 `/help/:docId`；`HelpPageTablet` MUST 渲染 `HelpPageDesktop`（已含 `w-64` 侧栏与 `w-60` TOC 的响应式布局）

### Requirement: 平板 NotFound 页居中呈现

`NotFoundPageTablet` MUST 在壳层内居中渲染 404 状态，含图标、主标题、描述文字，以及「返回首页 / 打开书库」两个按钮。

#### Scenario: 404 页按钮导航

- **WHEN** 用户点击「返回首页」或「打开书库」
- **THEN** 系统 MUST `router.push('/')` 或 `router.push('/books')`，MUST NOT 引入新的路由

### Requirement: 平板页面复用移动端 composable

所有 `*Tablet.vue` 页面 MUST 通过与 `*Mobile.vue` 相同的 `injectXxx()` 获取数据与行为，MUST NOT 新增 composable、store 字段或 service 方法。

#### Scenario: 注入复用而非新建

- **WHEN** 任意平板页面需要书籍 / 章节 / 设置 / AI 模型 / 帮助文档数据
- **THEN** 平板变体 MUST 调用 `injectIndexPage` / `injectBooksPage` / `injectBookDetailsPage` / `injectAIPage` / `injectSettingsPage` / `injectHelpPage`（或等价现有入口），并且 MUST NOT 新增 provide / inject key

#### Scenario: 无可用特性时不渲染

- **WHEN** 设计稿中出现的数据点（例如 ETA、sim 相似度、每模型统计）在现有 mobile 或 desktop 变体中没有绑定
- **THEN** 平板变体 MUST 用静态占位符或直接省略该区块，MUST NOT 新增数据源来填充

### Requirement: 平板左侧面板开关位于顶部信息条

平板书库页的书籍列表开关与书籍详情页的卷 / 章节目录开关 SHALL 显示在平板顶部实用信息条的最左侧（由页面渲染到顶部信息条提供的挂载点），页面 MUST NOT 再渲染右侧竖向图标栏。开关状态与横竖屏默认值仍由页面自己的 composable 持有；竖屏打开时列表 / 目录为叠层（点外侧关闭），横屏打开时参与布局。

#### Scenario: 开合书籍列表

- **WHEN** 用户在平板书库页点击顶部信息条最左侧的开关
- **THEN** 书籍列表 MUST 打开或收起，按钮 MUST 反映当前状态：打开时标题为「收起书籍列表」、图标为 `pi-angle-double-left`、`aria-pressed` 为 true；收起时标题为「展开书籍列表」、图标为 `pi-bars`

#### Scenario: 开合目录

- **WHEN** 用户在平板书籍详情页点击顶部信息条最左侧的开关
- **THEN** 卷 / 章节目录 MUST 打开或收起，按钮标题 MUST 在「收起目录」与「展开目录」之间切换，并同样反映 `aria-pressed` 与图标

#### Scenario: 竖屏叠层仍可点外侧关闭

- **WHEN** 平板竖屏下列表或目录以叠层打开，用户点击叠层外侧
- **THEN** 叠层 MUST 关闭，顶部信息条的开关 MUST 同步变为收起状态

#### Scenario: 其他页面不显示开关

- **WHEN** 用户从书库页或书籍详情页导航到首页、设置等其他页面，或窗口切换到桌面 / 手机断点
- **THEN** 顶部信息条 MUST NOT 保留该开关，挂载点 MUST NOT 占用宽度

#### Scenario: 页面右侧没有竖栏

- **WHEN** 平板书库页或书籍详情页渲染
- **THEN** 页面 MUST NOT 渲染右侧竖向图标栏，内容区 MUST 延伸到窗口右边缘；助手入口在顶部信息条（见 `tablet-shell-chrome`），向量化在任务中心（见 `header-task-center`）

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
