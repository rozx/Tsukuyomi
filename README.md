<div align="center">

<h1>
  <a href="https://tsukuyomi.rozx.moe/"><img src="docs/assets/tsukuyomi.svg" alt="Tsukuyomi · 月詠，AI 小说翻译工作台" width="100%" /></a>
</h1>

**「今夜，想和妾身一起读哪一本？」**

**Tsukuyomi（月詠）是一款 AI 小说翻译工作台。** 逐段对照原文，试几种译法，留下最喜欢的那句。<br />
原文不限语言，可译为简中、繁中或英文。特别支持日文网络小说和轻小说。

<sub>自带 API 密钥 · 书库保存在本机 · 可选跨设备同步</sub>

[![Release](https://img.shields.io/github/v/release/rozx/Tsukuyomi?style=flat-square&labelColor=36344f&color=7770b6)](https://github.com/rozx/Tsukuyomi/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/rozx/Tsukuyomi/total?style=flat-square&labelColor=36344f&color=536f9c)](https://github.com/rozx/Tsukuyomi/releases)
[![Stars](https://img.shields.io/github/stars/rozx/Tsukuyomi?style=flat-square&labelColor=36344f&color=a17558)](https://github.com/rozx/Tsukuyomi/stargazers)
[![License](https://img.shields.io/badge/license-Apache_2.0-blue?style=flat-square&labelColor=36344f&color=6561a1)](LICENSE)
[![Last commit](https://img.shields.io/github/last-commit/rozx/Tsukuyomi?style=flat-square&labelColor=36344f&color=546281)](https://github.com/rozx/Tsukuyomi/commits/main)

[**打开网页版**](https://tsukuyomi.rozx.moe/) · [**下载桌面版**](https://github.com/rozx/Tsukuyomi/releases/latest) · [**快速开始**](#-快速开始)<br />
[使用文档](#-文档) · [更新日志](https://github.com/rozx/Tsukuyomi/releases) · [反馈问题](https://github.com/rozx/Tsukuyomi/issues)

**简体中文** · [繁體中文](README.zh-TW.md) · [English](README.en-US.md)

<a href="https://tsukuyomi.rozx.moe/">
  <img src="public/screenshots/zh-CN/desktop-reader-chat.webp" alt="Tsukuyomi 的双语阅读器与月詠助手" width="100%" />
</a>

<sub>读到《银河铁道之夜》，你也可以问月詠：「『銀河』和『天の川』都译成『银河』，会不会少了点什么？」</sub>

</div>

## ✨ 特性

<table>
<tr>
<td width="50%" valign="top">

### [📥 AI 导入工作台](public/help/zh-CN/import-guide.md)

给月詠一个小说网址，或交给她 TXT、Markdown、HTML、EPUB 文件。她会提取正文、整理卷章，等你确认后再入库。导错了也可以撤销。

</td>
<td width="50%" valign="top">

### [📖 双语阅读与多版本译文](public/help/zh-CN/book-details-translation.md)

同一句话，直译好还是意译好？保留多个模型的译文，逐段对照、切换，也可以选一段或整章翻译、润色和校对。

</td>
</tr>
<tr>
<td valign="top">

### [🧩 术语、角色与记忆](public/help/zh-CN/book-details-memory.md)

把译名记进术语表，在角色设定里记录性别、别名和说话习惯。翻译时，月詠会自动参考这些条目和相关记忆，照应前文埋下的伏笔。

</td>
<td valign="top">

### [📋 任务中心](public/help/zh-CN/book-details-translation.md)

在目录里选好几章，让翻译、润色和校对排队进行。你可以调整并发数，暂停或停止任务，也可以展开日志看进展。

</td>
</tr>
<tr>
<td valign="top">

### [💬 月詠助手](public/help/zh-CN/chat-assistant-guide.md)

「她第一次叫他哥哥，是在哪一章？」让月詠回书里找线索，帮你更新术语、角色、记忆和特殊指令。问起软件用法，她还会翻阅内置帮助。

</td>
<td valign="top">

### [🔌 外部 Agent / MCP](public/help/zh-CN/agent-mcp-guide.md)

通过 MCP 让 Claude Code 等本地 Agent 读写书库、分块翻译。也可以用已有的 Agent 订阅额度处理整本书。

</td>
</tr>
<tr>
<td valign="top">

### [🔑 自带密钥（BYOK）](public/help/zh-CN/ai-models-guide.md)

接入 OpenAI 兼容接口、Gemini 或 Anthropic。翻译、校对与润色、术语翻译和助手可以各选模型，还能为某一本书单独指定。

</td>
<td valign="top">

### [☁️ 本地优先，可选同步](public/help/zh-CN/settings-guide.md)

书籍和译文存放在本机，离线也能阅读和编辑。换设备时，可用自己的 GitHub Gist 同步书库和设置。开启前请先看[隐私与数据](#-隐私与数据)。

</td>
</tr>
</table>

### 🌙 月詠在忙什么？

<p align="center">
  <img src="public/assistant/idle.svg" width="14%" alt="抱着书打盹，等待任务" title="抱着书打盹，等待任务" />
  <img src="public/assistant/awake.svg" width="14%" alt="醒来挥手，准备对话" title="醒来挥手，准备对话" />
  <img src="public/assistant/running.svg" width="14%" alt="提笔书写，任务进行中" title="提笔书写，任务进行中" />
  <img src="public/assistant/success.svg" width="14%" alt="举手庆祝，任务成功" title="举手庆祝，任务成功" />
  <img src="public/assistant/failure.svg" width="14%" alt="露出委屈的表情，有任务失败" title="露出委屈的表情，有任务失败" />
  <img src="public/assistant/stopped.svg" width="14%" alt="歪头思考，任务已停止" title="歪头思考，任务已停止" />
</p>

桌面上，月詠抱着书在右下角打盹。把鼠标移过去，她就会挥手。点一下她，便能[聊聊手上的书](public/help/zh-CN/chat-assistant-guide.md)。

她提笔时，蓝色角标显示正在运行的任务数。举手庆祝表示成功，歪头表示任务已停止。看到她露出委屈的表情？去[任务中心](public/help/zh-CN/book-details-translation.md)看看哪一步出了错。

**今晚看哪片星空？** 桌面和平板上，打开[设置 → 通用设置 → 动态背景](public/help/zh-CN/settings-guide.md)，选择「月下读书」或「银蓝星轨」。翻动书页，近处的云比远处的星走得更快。想安静读书，可以调低速度、提高透明度，或关掉背景。

支持网页、Windows、macOS 和 Linux。桌面、平板与手机各有专门的布局，界面和帮助文档均提供简体中文、繁體中文和 English。

<details>
<summary><b>进阶阅读 · 月詠如何找回前文？查看章节检索与排名对照</b></summary>

开启[本地嵌入](public/help/zh-CN/local-embedding.md)后，可以按语义查找记忆和章节。章节搜索结合标题、正文与本地摘录，主动搜索还可以选用 Horizon 重排序。

助手和 MCP 的 Agent 可按书籍语言用 `subqueries` 提交两个独立主题，或用一个改写追溯首次发生的事件。请结合正文确认结果。助手和 MCP 的章节搜索结果中，`diagnostics` 会区分模型是否返回分数、是否采用重排及回退原因。在本机已启用重排时，可保持其他参数不变，传入 `rerank: false` 对照初排。它只影响本次查询。运行 `bun run eval:retrieval` 可对比九条探针，并在另一组合成章节中查看事件排名和上下文对照。

对容易混淆的施事和受事，助手和 MCP 还可以用 `contrast` 提交一句交换双方的描述，结合 `diagnostics.ranks` 中的 `direction` 和原文核对方向。

在书籍详情页打开「任务」→「向量化」→「更多操作」→「测试向量查询」，查询章节后展开「排名对照」。可查看初排、有效精排和实际权重。采用重排时，四档权重上限共用同一次推理。评测另含八条合成探针，分别测试自动摘录和关联梗概。

</details>

## 🆕 v0.21.1 更新亮点

- **改译文，少等一轮。** 只要原文没变，修改译文、章节译名或切换目标语言时，月詠就会更新预览并复用已有的章节向量。空章节和只有一个长段落的记忆也不会再反复计算。
- **多开标签页，少做重复工作。** 各标签页会协调向量化任务，避免重复推理。队列分别统计等待、进行中、完成和失败的任务，并为记忆和章节单独估算剩余时间。
- **重建还要多久？** 在任务中心的「后台 · 向量化」查看扫描状态、未完成总数和重建进度。点击「补齐缺失」或「重建」会自动恢复已暂停的队列。记忆面板只显示记忆的进度。

[阅读 v0.21.1 发布说明](public/releaseNotes/RELEASE_NOTES_v0.21.1.md) · [全部更新日志](https://github.com/rozx/Tsukuyomi/releases)

## 🚀 快速开始

1. **打开月詠。** 选择[网页版](https://tsukuyomi.rozx.moe/)或[桌面版](https://github.com/rozx/Tsukuyomi/releases/latest)，无需注册月詠账号。
2. **选好模型。** 在「AI 列表」中填入 API Key，添加模型，为翻译、校对与润色、助手选择默认模型。
3. **带来一本书。** 在「AI 导入」中新建任务，添加网址或文件，点击「让月詠开始整理」。看过卷章草稿，再确认导入。
4. **先译一章。** 打开书籍和章节，点击「翻译本章」。满意后，可以在目录里多选章节，批量启动并在任务中心查看进度。

> [!TIP]
> 日文小说网站 `ncode.syosetu.com`、`novel18.syosetu.com`、`kakuyomu.jp`、`syosetu.org` 有内置规则，可以在书库中选择「从网站导入」直接抓取，之后在书库里检查更新。

更详细的步骤见[快速开始](public/help/zh-CN/front-page.md)和 [AI 导入工作台指南](public/help/zh-CN/import-guide.md)。

## 📸 界面预览

<table>
<tr>
<td width="50%"><img src="public/screenshots/zh-CN/desktop-index.webp" alt="首页" /><p align="center"><b>首页</b> · 继续阅读与快速操作</p></td>
<td width="50%"><img src="public/screenshots/zh-CN/desktop-library.webp" alt="书库" /><p align="center"><b>书库</b> · 搜索、收藏与检查更新</p></td>
</tr>
<tr>
<td><img src="public/screenshots/zh-CN/desktop-reader.webp" alt="阅读器" /><p align="center"><b>阅读器</b> · 原文译文逐段对照</p></td>
<td><img src="public/screenshots/zh-CN/desktop-task-center.webp" alt="任务中心" /><p align="center"><b>任务中心</b> · 排队、暂停与进度</p></td>
</tr>
<tr>
<td><img src="public/screenshots/zh-CN/desktop-characters.webp" alt="角色设定" /><p align="center"><b>角色设定</b> · 译名、口吻与别名</p></td>
<td><img src="public/screenshots/zh-CN/desktop-import.webp" alt="AI 导入" /><p align="center"><b>AI 导入</b> · 来源 → 整理 → 导入</p></td>
</tr>
<tr>
<td><img src="public/screenshots/zh-CN/desktop-ai-models.webp" alt="AI 模型" /><p align="center"><b>AI 模型</b> · 按任务分配默认模型</p></td>
<td><img src="public/screenshots/zh-CN/desktop-agent-mcp.webp" alt="外部 Agent 工作台" /><p align="center"><b>外部 Agent</b> · MCP 接入与调用记录</p></td>
</tr>
</table>

<details>
<summary><b>平板与手机</b></summary>
<br />

平板采用原文、译文并排的双栏阅读：

<img src="public/screenshots/zh-CN/tablet-reader.webp" alt="平板阅读器" width="100%" />

手机使用底部标签栏和上滑面板：

<table>
<tr>
<td width="25%"><img src="public/screenshots/zh-CN/mobile-index.webp" alt="手机首页" /></td>
<td width="25%"><img src="public/screenshots/zh-CN/mobile-library.webp" alt="手机书库" /></td>
<td width="25%"><img src="public/screenshots/zh-CN/mobile-reader.webp" alt="手机阅读器" /></td>
<td width="25%"><img src="public/screenshots/zh-CN/mobile-chat.webp" alt="手机月詠助手" /></td>
</tr>
</table>

</details>

<sub>截图中的演示书库取自<a href="https://www.aozora.gr.jp/">青空文库</a>的公有领域作品，封面由截图脚本生成。</sub>

## 🔒 隐私与数据

- **本地存储**：书籍、译文、术语、记忆、配置和导入任务保存在当前浏览器或桌面版数据目录的 IndexedDB 中。
- **AI 请求**：翻译、聊天和 AI 导入会把所需文本发送给你配置的模型服务。浏览器端的公网请求默认经过 CORS 代理，可以按模型关闭；桌面版直连。
- **密钥**：模型 API Key 随模型配置保存在本机，应用不会额外加密；开启 Gist 同步后会随模型配置一起上传。GitHub 同步 Token 只留在当前设备。
- **本地嵌入**：记忆与章节的语义检索在浏览器或桌面版内部运行，不把文本上传到外部嵌入服务。
- **Gist 同步**：默认关闭。开启后同步书籍、记忆、模型、封面和应用设置；AI 导入任务与草稿只留在当前设备。

## 📖 文档

应用内「帮助」可以直接查阅全部文档，也可以在 [GitHub Wiki](https://github.com/rozx/Tsukuyomi/wiki) 阅读。

| 主题     | 文档                                                                                                                                                                                                                           |
| :------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 上手     | [快速开始](public/help/zh-CN/front-page.md) · [AI 模型配置](public/help/zh-CN/ai-models-guide.md) · [设置与同步](public/help/zh-CN/settings-guide.md)                                                                          |
| 书库     | [主页介绍](public/help/zh-CN/library-guide.md) · [书籍列表与网站导入](public/help/zh-CN/books-page-guide.md) · [AI 导入工作台](public/help/zh-CN/import-guide.md)                                                              |
| 翻译     | [AI 翻译与任务中心](public/help/zh-CN/book-details-translation.md) · [内容编辑](public/help/zh-CN/book-details-editing.md) · [章节管理](public/help/zh-CN/book-details-chapters.md)                                            |
| 上下文   | [术语管理](public/help/zh-CN/book-details-terminology.md) · [角色设定](public/help/zh-CN/book-details-characters.md) · [记忆管理](public/help/zh-CN/book-details-memory.md) · [本地嵌入](public/help/zh-CN/local-embedding.md) |
| 助手     | [月詠 · 聊天助手](public/help/zh-CN/chat-assistant-guide.md) · [外部 Agent / MCP 接入](public/help/zh-CN/agent-mcp-guide.md)                                                                                                   |
| 更新日志 | [GitHub Releases](https://github.com/rozx/Tsukuyomi/releases) · [历史发布说明](public/releaseNotes)                                                                                                                            |

## 🛠️ 开发

需要 [Bun](https://bun.sh) 和 Node.js 22.22 及以上（版本见 `.nvmrc`）。

```bash
git clone https://github.com/rozx/Tsukuyomi.git
cd Tsukuyomi
bun install
bun run dev
```

开发服务器默认在 `http://localhost:9000`，可以用 `PORT` 环境变量修改端口。

<details>
<summary><b>常用命令</b></summary>
<br />

| 命令                     | 用途                                                              |
| :----------------------- | :---------------------------------------------------------------- |
| `bun run dev`            | 启动 Web 开发服务器                                               |
| `bun run dev:electron`   | 启动 Electron 开发模式                                            |
| `bun run build:spa`      | 构建 Web SPA                                                      |
| `bun run build:electron` | 打包桌面版（macOS dmg / zip，Windows 便携版 exe，Linux AppImage） |
| `bun run lint`           | ESLint 检查                                                       |
| `bun run type-check`     | TypeScript 类型检查                                               |
| `bun run quality-check`  | Fallow 代码质量检查                                               |
| `bun run test`           | 运行 Vitest 测试                                                  |
| `bun run test:coverage`  | 运行测试并生成覆盖率                                              |
| `bun run format`         | Prettier 格式化                                                   |
| `bun run screenshots`    | 用演示书库重新生成 README 截图（需要先启动开发服务器）            |
| `bun run bump <version>` | 更新版本号，例如 `bun run bump 0.20.0`                            |

</details>

<details>
<summary><b>技术栈</b></summary>
<br />

| 层级       | 技术                                                                                       |
| :--------- | :----------------------------------------------------------------------------------------- |
| 前端       | Vue 3.5 · Quasar 2 · TypeScript 5.9 · Pinia 3 · PrimeVue 4.5 · Tailwind CSS 3.4 · Vue-i18n |
| 桌面       | Electron 45，与 Web SPA 共用同一份代码                                                     |
| AI         | Vercel AI SDK（OpenAI 兼容 · Google · Anthropic），工具调用循环                            |
| 本地嵌入   | Transformers.js · `bekko-embedding-v1-a25m` · WebGPU 优先，WASM 回退                       |
| 存储与同步 | IndexedDB（`idb`）· GitHub Gist（`@octokit/rest`）· 基于哈希清单的增量同步                 |
| 抓取       | Puppeteer（桌面版）/ CORS 代理（网页版），被拦截时回退 Firecrawl                           |
| 测试与质量 | Vitest · ESLint · vue-tsc · Fallow                                                         |

</details>

开发者文档：[构建故障排查](docs/BUILD_TROUBLESHOOTING.md) · [主题指南](docs/THEME_GUIDE.md) · [翻译指南](docs/TRANSLATION_GUIDE.md) · [Wiki 同步](docs/WIKI_SYNC.md) · [代理协作指南](AGENTS.md)

## 🤝 贡献

欢迎提交 Issue 和 Pull Request，也欢迎反馈翻译效果和使用体验。提交代码前请：

1. 运行 `bun run lint && bun run type-check && bun run quality-check`。
2. 运行时逻辑的改动先写失败的测试，再实现（测试在 `src/__tests__/`）。
3. 界面改动在桌面、平板和手机三种宽度下验证，并遵循 [AGENTS.md](AGENTS.md) 的设备变体规则。

日常 PR 检查运行 ESLint、类型检查、静态 Fallow 和受影响的测试，并单独运行 Electron 安全、卷章标题、翻译键和三语帮助测试。应用内帮助 Markdown 也走这条路径。检索评测的 `browser-retrieval.ts` 和 `event-probes.ts` 也按源码检查。涉及翻译资源、IndexedDB、章节向量或本地重排模块时，受影响测试分三片并行运行。纯文档改动跳过应用检查。仅新增或修改工作流、CI 范围选择脚本及其测试时，只运行 actionlint 和 CI 自测。混合变更还会运行相应的应用检查。删除源码、修改依赖或测试配置会触发全量检查。

合并前请确认**最新提交**通过了完整检查。转为可评审、批准评审或进入合并队列时会运行全量测试和覆盖率分析。若之后又推送了代码，可在 **Actions → CI → Run workflow** 选择该分支运行。直接合并不会自动触发合并前检查。默认分支每天 03:17 UTC 生成全仓报告。

## 📄 许可证

[Apache License 2.0](LICENSE)

<div align="center">
<img src="public/icons/favicon-96x96.png" width="40" height="40" alt="Tsukuyomi · 月詠" /><br />
<sub>「说好只读一章的呀……还要再翻一页吗？」</sub>
</div>
