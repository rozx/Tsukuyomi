<div align="center">

<img src="public/icons/android-chrome-192x192.png" width="112" height="112" alt="Tsukuyomi 月詠" />

# Tsukuyomi · 月詠

**面向小说的 AI 导入、阅读与翻译工作台**

原文不限语言，可译为简体中文、繁體中文或 English，对日文网络小说与轻小说有专门支持。<br />
使用你自己的 API Key，数据保存在你自己的设备上。

[![Release](https://img.shields.io/github/v/release/rozx/Tsukuyomi?style=flat-square&color=7c8cd9)](https://github.com/rozx/Tsukuyomi/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/rozx/Tsukuyomi/total?style=flat-square&color=7c8cd9)](https://github.com/rozx/Tsukuyomi/releases)
[![Stars](https://img.shields.io/github/stars/rozx/Tsukuyomi?style=flat-square&color=e3b341)](https://github.com/rozx/Tsukuyomi/stargazers)
[![License](https://img.shields.io/badge/license-Apache_2.0-blue?style=flat-square)](LICENSE)
[![Last commit](https://img.shields.io/github/last-commit/rozx/Tsukuyomi?style=flat-square)](https://github.com/rozx/Tsukuyomi/commits/main)

[**打开网页版**](https://tsukuyomi.rozx.moe/) · [**下载桌面版**](https://github.com/rozx/Tsukuyomi/releases/latest) · [使用文档](#-文档) · [更新日志](https://github.com/rozx/Tsukuyomi/releases) · [反馈问题](https://github.com/rozx/Tsukuyomi/issues)

**简体中文** · [繁體中文](README.zh-TW.md) · [English](README.en-US.md)

<a href="https://tsukuyomi.rozx.moe/">
  <img src="public/screenshots/zh-CN/desktop-reader-chat.webp" alt="Tsukuyomi 的双语阅读器与月詠助手" width="100%" />
</a>

</div>

## ✨ 特性

<table>
<tr>
<td width="50%" valign="top">

### 📥 AI 导入工作台

提供小说网址，或 TXT、Markdown、HTML、EPUB 文件，月詠会检查来源、提取正文、整理卷章。确认导入方案后才写入书库，导入后还能撤销。

</td>
<td width="50%" valign="top">

### 📖 双语阅读与多版本译文

按段落对照原文和译文，整章或单段翻译、润色、校对。同一段落可以保留不同模型的多个版本，随时切换。

</td>
</tr>
<tr>
<td valign="top">

### 🧩 术语、角色与记忆

术语表统一译名，角色设定记录性别、口吻和别名，记忆库沉淀世界观与伏笔。翻译时自动带上相关内容，也可以开启本地嵌入做语义检索。章节搜索结合独立标题、正文与本地摘录，主动搜索可选用 Horizon 重排序。

助手和 MCP 的 Agent 可按书籍语言用 `subqueries` 提交两个独立主题，或用一个改写追溯首次发生的事件。请结合正文确认结果。助手和 MCP 的章节搜索结果中，`diagnostics` 会区分模型是否返回分数、是否采用重排及回退原因。在本机已启用重排时，可保持其他参数不变，传入 `rerank: false` 对照初排。它只影响本次查询。运行 `bun run eval:retrieval` 可对比九条探针，并在另一组合成章节中查看事件排名和上下文对照。

对容易混淆的施事和受事，助手和 MCP 还可以用 `contrast` 提交一句交换双方的描述，结合 `diagnostics.ranks` 中的 `direction` 和原文核对方向。

在书籍详情页打开「任务」→「向量化」→「更多操作」→「测试向量查询」，查询章节后展开「排名对照」。可查看初排、有效精排和实际权重。采用重排时，四档权重上限共用同一次推理。评测另含八条合成探针，分别测试自动摘录和关联梗概。

</td>
<td valign="top">

### 📋 任务中心

整章的翻译、润色、校对进入全局队列：批量启动、设置并发数、随时暂停或停止，并查看每个任务的实时日志。

</td>
</tr>
<tr>
<td valign="top">

### 💬 月詠助手

结合当前书籍回答问题，并通过工具直接维护术语、角色、记忆和特殊指令。遇到软件用法问题，它会查阅内置帮助文档。

</td>
<td valign="top">

### 🔌 外部 Agent / MCP

让 Claude Code 等本地 Agent 通过 MCP 读写书库、分块翻译，用你已有的订阅额度完成整本书。

</td>
</tr>
<tr>
<td valign="top">

### 🔑 自带密钥（BYOK）

接入 OpenAI 兼容接口、Gemini 和 Anthropic。翻译、校对 / 润色、术语翻译和助手可以分别指定默认模型，单本书还能单独覆盖。

</td>
<td valign="top">

### ☁️ 本地优先，可选同步

数据保存在本机 IndexedDB，已保存的内容可以离线阅读和编辑。需要多设备时，可以同步到你自己的 GitHub Gist。

</td>
</tr>
</table>

网页版与 Windows、macOS、Linux 桌面版共用一套代码，桌面、平板和手机各有专门的界面；界面与帮助文档提供简体中文、繁體中文和 English。

## 🆕 v0.21.1 更新亮点

- **双签名缓存，消除无效重算**：章节向量新增原文语义签名，原文未变时改译文、改章名译名或切换书籍目标语言原地刷新预览并直接复用既有向量；精准收敛编辑维护范围，空章节与长单段记忆不再循环重算。
- **队列计数准确与多标签页协调**：嵌入队列严格维护进行中、等待、完成与失败的计数守恒，记忆与章节分别估算剩余时间，合并并发扫描，并通过浏览器锁与广播避免多标签页重复推理。
- **任务中心与记忆面板联动升级**：任务中心「后台 · 向量化」区显示扫描态、含进行中项的未完成总数与重建实时会话进度，主动点击「补齐缺失」/「重建」自动恢复手动暂停；记忆面板进度横幅仅反映记忆维度。

[阅读 v0.21.1 发布说明](public/releaseNotes/RELEASE_NOTES_v0.21.1.md) · [全部更新日志](https://github.com/rozx/Tsukuyomi/releases)

## 🚀 快速开始

1. **打开应用**：使用[网页版](https://tsukuyomi.rozx.moe/)，或[下载桌面版](https://github.com/rozx/Tsukuyomi/releases/latest)。不需要注册账号。
2. **添加模型**：打开「AI 列表」，填入 API Key 添加模型，并为翻译、校对 / 润色和助手选择默认模型。
3. **导入小说**：打开「AI 导入」新建任务，添加小说网址或文件，点击「让月詠开始整理」，检查卷章草稿后确认导入。
4. **开始翻译**：在书籍详情页打开章节，点击「翻译本章」；也可以在目录里多选章节批量启动，在任务中心查看进度。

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
<sub>Tsukuyomi · 让每一次翻页都如月光般流畅</sub>
</div>
