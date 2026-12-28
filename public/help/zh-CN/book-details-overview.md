# 📖 书籍详情页概览 {#book-details-overview-section-1}

书籍详情页（路由 `/books/:id`）是单本书的核心工作区。所有翻译、术语 / 角色 / 记忆维护、导出、与 AI 互动都集中在这里。

界面语言与书籍目标独立：在书籍翻译设置选择简中、繁中或英文。段落、卷章标题按目标读取，缺译文回原文；术语、角色及别名缺目标译名时为空。旧书和未标记译文归简中，各语言成果分别保留，切换目标不自动翻译。原文不限语言，可同书混用。

> v0.12.1 起桌面端整体调整：侧栏宽度收紧、SETTINGS 入口收纳为可折叠分组、删除冗余的「返回」与「目录」副标题（顶栏 breadcrumb 替代）。章节任务的进度在顶部「任务中心」查看，跨页面均可访问。本指南按设备变体描述。
>
> v0.12 起 **AI 章节摘要功能已移除**：AI 不再为每章预生成摘要，而是在需要时通过 `query_chapter` 工具按语义检索原文（依赖[本地嵌入](/help/local-embedding)）。

---

## 🖥️ 桌面端布局 {#book-details-overview-section-2}

```
+------------------------------------------------+
|  Workbench Header (book title + breadcrumb)    |
+--------------+---------------------------------+
|              |                                 |
|  Sidebar     |   Workspace                     |
|              |   (chapter content / settings)  |
|  BOOK card   |                                 |
|   cover      |   - ChapterToolbar              |
|   + stats    |   - SearchToolbar               |
|              |   - ChapterContentPanel         |
|  SETTINGS    |     or BookNotesPanel (Terms /  |
|   - Translation |     Characters / Memory) /     |
|   - Notes    |        BookTranslationSettings /|
|   - Update   |        BookUpdatePanel          |
|              |                                 |
|  Catalog     |                                 |
|   volumes    |                                 |
|   + chapters |                                 |
|              |                                 |
+--------------+---------------------------------+
```

### 侧栏（左） {#book-details-overview-section-3}

侧栏从上到下分为三部分：

#### 1) BOOK — 书籍卡 {#book-details-overview-section-4}

显示封面 + 标题 + 卷 / 章 / 字数三联统计。点击任意位置即可打开 `BookDialog` 编辑书籍信息（标题、作者、简介、标签、封面、别名、Web URL）。书籍级特殊指令在「翻译设置」中维护。

#### 2) SETTINGS — 可折叠分组 {#book-details-overview-section-5}

展开 / 折叠按钮控制是否显示文字标签：

- **展开态**：显示 `SETTINGS` eyebrow + 收起按钮，3 个项以图标 + 文字呈现：
  - ⚙️ 翻译设置 → 进入书籍级翻译设置面板，管理书籍级特殊指令（翻译/润色/校对）、显示规则、任务分块与本书模型覆盖
  - 🔖 设定笔记 → 进入 `BookNotesPanel`，通过「术语 / 角色 / 记忆」三个页签统一管理术语库、角色设定与记忆
  - ⬇ 检查更新 → 进入 `BookUpdatePanel`，按来源配方回放目录，确认后再写入新章节与更新
- **折叠态**（默认）：3 个图标按钮 + 1 个 chevron 展开按钮。

折叠状态由 `ui.bookSettingsMenuExpanded` 持久化，跨会话保留偏好。

#### 3) 目录 — 卷 / 章节列表 {#book-details-overview-section-6}

- **新建**：「+ 新卷」「+ 新章节」按钮位于目录顶部。
- **排序与滚动位置记忆**：目录顶部支持切换**正序 / 倒序**（按书独立保存在本机）；倒序仅反转展示顺序，不影响阅读上下章、同步、导出与批量任务顺序，且倒序下自动禁用拖拽与上移/下移防止顺序错位。切书、返回目录或刷新页面会自动恢复上次目录滚动位置（切换排序时重置回顶部）。
- **卷展开 / 折叠**：点击卷名旁的箭头切换。
- **拖拽排序**：章节支持跨卷拖拽（正序模式下可用）。
- **章节标题翻译**：每章可独立设置翻译标题。
- **章节级特殊指令**：在章节项上下文菜单或编辑弹窗中维护。

> 桌面端 BOOK 卡片下方的「返回」按钮已被移除。回到书籍列表请用顶部 sysbar 的 breadcrumb，或左栏的「书籍列表」入口。

### 工作区（右） {#book-details-overview-section-7}

工作区根据当前选中状态切换显示内容：

| 选中项       | 显示内容                                                                         |
| :----------- | :------------------------------------------------------------------------------- |
| 一个章节     | `ChapterContentPanel`（按编辑模式渲染）                                          |
| 「翻译设置」 | `BookTranslationSettingsPanel`（书籍级特殊指令、书籍级设置、分块大小与模型覆盖） |
| 「设定笔记」 | `BookNotesPanel`（以页签切换术语、角色设定与记忆管理）                           |
| 「检查更新」 | `BookUpdatePanel`（同步工作区）                                                  |

进入设置面板时，工作区顶部会显示「Translation / Notes / Update」eyebrow + 名称 + 图标的上下文标签。

---

## 📱 平板端布局 {#book-details-overview-section-8}

平板端与桌面端共享侧栏 + 工作区结构，但有几个差异：

- **目录可收起**：顶部 sysbar 最左侧的「收起目录 / 展开目录」按钮开合卷 / 章节目录（`ctx.isTabletSidebarOpen`）；竖屏时目录以叠层抽屉打开（20rem，上限 86%），点选章节、切换设置项或点外侧自动关闭，横屏时以 18.5rem 宽度参与布局。页面右侧没有竖向工具栏，内容延伸到右边缘；月詠从顶部 sysbar 打开。
- **章节工具栏使用 `ChapterToolbarTablet`**：紧凑版，把次要操作收纳到溢出菜单。
- **目录使用 `VolumesListTablet`**：无外框全宽排布，卷头带折叠箭头与「已译/总章」进度，章节行以树形引导线缩进、最多两行折行标题并配微型进度环。目录头提供「管理 / 完成」开关（与「多选」互斥）：日常隐藏行尾 `⋮` 按钮，管理模式才显示并禁用行跳转防误触；同样支持按书持久化的「正序 / 倒序」排序切换与目录滚动位置记忆。
- **SETTINGS 折叠状态与桌面端共享**：在桌面端展开后切到平板端，平板侧的菜单也是展开态。

---

## 📲 移动端布局 {#book-details-overview-section-9}

移动端没有同时可见的侧栏与工作区，而是通过 `ctx.workspaceMode` 在两个全屏视图间切换：

| `workspaceMode` | 显示                          |
| :-------------- | :---------------------------- |
| `'catalog'`     | 全屏目录（书籍卡 + 章节列表） |
| `'reader'`      | 全屏章节内容                  |

切换路径：

- 主路由进入时默认 `'catalog'`，点击章节进入 `'reader'`；概览「章节」页签与阅读器章节抽屉均提供「正序 / 倒序」排序按钮，概览「章节」页签按书自动记住目录滚动位置。
- 阅读时点击工具栏左侧的「目录」按钮回到 `'catalog'`。

> 移动端 SETTINGS 不在侧栏渲染（节省空间）— 概览页提供「章节 / 术语 / 角色 / 记忆」四段式切换，并与路由 `/books/:id/settings/notes?tab=(terms|characters|memory)` 同步（旧路径自动重定向）。

> 移动端不新增「翻译设置」侧栏路由态：书籍级翻译设置位于阅读器齿轮底部抽屉的「全局设置」页签；「检查更新」从书籍概览进入 `/books/:id/settings/update`，以全屏页面显示同步工作区。桌面 / 平板则使用侧栏路由面板。

> 桌面浏览器缩窄窗口后，启用本地嵌入时仍可在任务中心的「后台 · 向量化」区查看与补齐向量。物理移动设备仍强制禁用本地嵌入，记忆只按字面证据（原文写法、章节标题、术语与角色）召回，不暴露 `query_chapter`。

---

## ✨ 核心能力（跨变体） {#book-details-overview-section-10}

下列能力在所有设备变体上都可用：

### 1) 章节结构管理 {#book-details-overview-section-11}

- 新建、编辑、删除卷与章节。
- 章节拖拽排序（含跨卷）。
- 章节标题翻译、章节级特殊指令、章节信息维护。

### 2) 三种编辑模式 {#book-details-overview-section-12}

`useEditMode` 提供三种模式（默认 `translation`）：

| 模式                          | 用途                                                                             |
| :---------------------------- | :------------------------------------------------------------------------------- |
| **原始文本（`original`）**    | 编辑任意语言的章节原文，原文变化使该段所有语言译文与选用失效；未变化段落保留成果 |
| **翻译模式（`translation`）** | 段落级原文 / 译文操作，是默认工作模式                                            |
| **预览模式（`preview`）**     | 面向阅读的译文预览；未翻译段落会以提示样式呈现                                   |

### 3) 段落与章节操作 {#book-details-overview-section-13}

- 段落级：重译、润色、校对、添加翻译版本（每段支持多版本切换）。
- 章节级：全章翻译 / 润色 / 校对，或仅翻译未翻译段落。
- 点击工具栏的术语 / 角色 / 记忆按钮（带使用计数徽章）打开本章对应面板，复核一致性。

### 4) 搜索与快捷键 {#book-details-overview-section-14}

桌面端 `ChapterToolbar` 保留以下快捷键：

| 快捷键              | 功能                |
| :------------------ | :------------------ |
| `Ctrl+F`            | 打开 / 关闭查找     |
| `Ctrl+H`            | 打开 / 关闭替换     |
| `F3` / `Shift+F3`   | 下一个 / 上一个匹配 |
| `Esc`               | 关闭搜索工具栏      |
| `Ctrl+Z` / `Ctrl+Y` | 撤销 / 重做         |
| `Ctrl+Shift+C`      | 复制本章已翻译文本  |

撤销 / 重做按钮上会显示具体的操作描述（如「撤销: 翻译第 12 段」）。

### 5) 导出能力 {#book-details-overview-section-15}

章节工具栏的「导出」菜单支持：

- **格式**：原文 / 译文 / 双语
- **目标**：复制到剪贴板 / 导出 JSON / 导出 TXT

支持以单章为单位导出，也可在书籍列表页针对整本书批量导出。

译文与双语导出使用书籍当前目标的选用，缺失处保留原文。英文译文不强制套用中文标点，原文回退不作为译文规范化；完整备份则包含所有语言成果。

### 6) AI 上下文检索 {#book-details-overview-section-16}

- **`search_memories` 工具**：AI 可按自然语言搜索记忆库，命中的条目临时注入翻译上下文。
- **`query_chapter` 工具**（依赖本地嵌入开启）：AI 可按自然语言搜索本书章节内容（包括标题型、剧情型、人物型 query），无需用户预先生成章节摘要。

详见 [AI 翻译功能](/help/book-details-translation) 与 [本地嵌入](/help/local-embedding)。

---

## 🚀 基本使用流程 {#book-details-overview-section-17}

1. 在主页 / 书籍列表选中一本书进入。
2. 在侧栏目录中选择章节，或点开 SETTINGS 维护翻译设置 / 术语 / 角色 / 记忆及检查更新。
3. 在工具栏选择编辑模式（一般是默认的「翻译模式」）。
4. 进行段落翻译与修订；可用搜索替换批量改译文。
5. 通过术语 / 角色 / 记忆按钮（带使用计数）随时复核一致性。
6. 完成后用导出菜单输出章节，或在书籍列表页批量导出。

---

## ℹ️ 与全局 sysbar 的关系 {#book-details-overview-section-18}

- 顶部 sysbar（[详见此处](/help/toolbar-guide)）提供任务中心、同步状态、消息历史等全局入口，跨页面始终可见。
- 「**任务中心**」显示所有书籍的翻译 / 润色 / 校对任务队列与进度；开始新任务时只闪动提示，不会自动弹出。详见 [任务队列与任务中心](/help/book-details-translation#book-details-translation-section-9)。
- 章节列表的「**多选**」可以一次把多个章节加入队列，详见 [批量启动](/help/book-details-translation#book-details-translation-batch)。
- 本地嵌入有效启用时，任务中心的「**后台 · 向量化**」区在书籍详情页显示本书的章节 / 记忆向量进度，可「补齐缺失」，「⋯」菜单里有重建与测试查询，桌面 / 平板 / 窄屏布局均可使用。

---

## 📚 相关文档 {#book-details-overview-section-19}

- [章节管理详解](/help/book-details-chapters)
- [内容编辑功能](/help/book-details-editing)
- [AI 翻译功能](/help/book-details-translation)
- [术语管理](/help/book-details-terminology)
- [角色设定管理](/help/book-details-characters)
- [记忆管理](/help/book-details-memory)
- [本地嵌入](/help/local-embedding)
- [系统栏与导航](/help/toolbar-guide)
