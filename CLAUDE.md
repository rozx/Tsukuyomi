# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目概述

**Tsukuyomi (月詠)** — AI 驱动的小说翻译工具：原文不限语言（AI 按段落判断），译文支持 zh-CN / zh-TW / en-US（按书设置目标语言），对日文网文/轻小说有专门支持。Vue 3 + Quasar + TypeScript，支持 Web SPA 和 Electron 桌面端。数据存储在 IndexedDB（完全离线），可选 GitHub Gist 云同步。

## 开发命令

```bash
bun install                    # 安装依赖

bun run dev                    # Web 开发模式 (前端:9000, 后端:8080)
bun run dev:electron           # Electron 开发模式

bun run build:spa              # 构建 Web SPA
bun run build:electron         # 构建 Electron 桌面应用

bun run lint                   # ESLint 检查
bun run type-check             # TypeScript 类型检查
bun run quality-check          # Fallow 代码质量检查（要先跑 test:coverage 才有 CRAP 评分数据）
bun run format                 # Prettier 格式化
bun run screenshots            # 用演示书库重拍 README 截图（先启动 bun run dev；见 scripts/screenshots/）

bun run test                   # 运行所有测试（vitest）
bun run test:watch             # 监听模式
bun run test:coverage          # 生成 istanbul 覆盖率（coverage/coverage-final.json）
bun run eval:memory            # 记忆召回评测（真实嵌入模型，首次运行下载约 190 MiB）
bunx vitest run book-service   # 按文件名过滤
bunx vitest run -t "测试描述"  # 按测试名过滤
```

**修改代码后必须运行**: `bun run lint && bun run type-check && bun run quality-check`

**版本号**：仓库里只维护 `x.y.z`（`src/constants/version.ts` / `package.json`，由 `bun run bump <major|minor|patch|x.y.z>` 修改）。界面显示的 `x.y.z.提交数 (短 SHA)` 在构建时由 [`vite-plugins/build-info.ts`](vite-plugins/build-info.ts) 生成：短 SHA 依次取 `BUILD_COMMIT` 环境变量（DigitalOcean 绑定 `${<组件>.COMMIT_HASH}`）→ `git rev-parse HEAD` → `dev`；提交数只在完整克隆时显示。不再有 pre-commit 自动 bump，提交时不要手动写第 4 段 build 号（会让并行分支的 PR 冲突）。

**依赖与构建常量**：根目录和 `src-electron` 是同一个 Bun workspace（锁文件只有根目录的 `bun.lock`，命令都在根目录运行）。Electron 主进程在运行时 `import` 的包要加到 `src-electron/package.json`（`bun add --cwd src-electron <包>`），其余依赖在根 `package.json`。构建时注入的常量用 `import.meta.env`（Quasar 提供 `QUASAR_*`，项目自己的在 `quasar.config.ts` 的 `build.defineEnv` 里加并在 `src/env.d.ts` 声明），不要再用 `process.env.DEV` 之类的写法。Quasar CLI 需要 Node 22.22 及以上（见 `.nvmrc`）。详见 [docs/BUILD_TROUBLESHOOTING.md](docs/BUILD_TROUBLESHOOTING.md)。

## 架构分层

```
pages/components (UI) → composables (逻辑复用) → stores (Pinia 状态) → services (业务逻辑) → IndexedDB/API
```

- **services/** — 业务逻辑，不依赖 Vue。Pinia store 只有基底 `services/agent-base` 可以读写（各项操作在这里汇合，写入后由它刷新书库）；其余服务不导入 `src/stores/**`（ESLint 强制，存量例外列在 `eslint.config.js` 里，不要再加）。核心: `book-service`, `chapter-service`, `chapter-content-service`, `memory-service`, `memory-scoring`, `memory-evidence`, `embedding-service`, `embedding-queue`, `terminology-service`, `sync-data-service`
- **stores/** — Pinia 状态管理 (12 个): `books`, `book-details`, `ai-models`, `ai-processing`, `settings`, `chat-sessions`, `ui`, `context` 等
- **composables/** — Vue Composition API 封装，包含 `book-details/`, `chat/` 等
- **services/ai/** — AI 子系统: `core/` 基础服务, `providers/` (OpenAI/Gemini), `tasks/` (translate/polish/proofread/explain/assistant), `tools/` (30+ AI 工具定义)
- **services/agent-base/** — 站内 Agent 与外部 Agent（MCP）共用的基底，见下方「Agent 基底规则」
- **services/agent-mcp/** — 外部 Agent（MCP）的工具、指南与通道
- **models/** — 数据模型: `novel.ts` (Novel/Volume/Chapter/Paragraph/Translation/ScoreBreakdown), `memory.ts` (Memory + 可选 embedding/embeddingModel), `settings.ts` (含 MemoryInjectionSettings), `sync.ts`

## Agent 基底规则（基底是所有工具的标准）

**强制规则**: **`src/services/agent-base/`** 是所有 Agent 工具的标准——不论一个工具两边都有，还是只有站内或只有外部才有，它的逻辑都写在基底里。工具文件（`services/ai/tools`、`services/agent-mcp/tools`）是薄适配层，只做四件事：解析参数、给出各自的默认值与上限、把结果呈现成各自的格式与提示语（站内是工具 JSON 与提示词文字，外部是 MCP 响应）、以及通道自身的机制（站内的 `onAction` / 撤销数据与任务阶段限制，外部的工具规格与权限）。查找、校验、业务判断、调用数据服务或 store、写入，一律是基底里按「做什么」命名的函数（如 `planInstructionsUpdate`、`validateTranslationSubmission`），返回结构化的数据与结果代码，不含提示语。

- **适配层不直接碰数据**（ESLint 强制，静态与动态导入都查）：两个工具目录里的文件不得导入 `src/stores/**`，也不得导入 `src/services/**` 里基底、自己通道（`services/ai` / `services/agent-mcp`）与 `services/localization`（按语言取译文这类纯模型读取）以外的模块；只导入类型不受限。不要用 eslint-disable 绕开，缺什么就在基底里加

- **依赖方向**（ESLint `no-restricted-imports` 强制）：`agent-mcp` 不得导入 `services/ai`；`services/ai` 不得导入 `agent-mcp`；`agent-base` 不得导入 `agent-mcp`、`services/ai/tools`、`services/ai/tasks`（只可用 `services/ai` 的 `types` 与 `constants`）
- **新增或修改工具**：先在基底加（或改）函数并写测试，再写适配层；只有一边需要的工具也一样。不要在一边实现后让另一边去导入它，也不要两边各写一份
- **界面与其余 Agent 也走基底**：界面上的手动操作（书籍表单、卷章增删改移、段落译文、术语 / 角色 / 记忆面板、搜索替换）、站内任务管线（`services/ai/tasks`，同样受上面的 lint 约束）与导入 Agent（`services/import` 的待办、向用户提问、参数校验）都调用基底的同一批函数，所以校验规则只有一份。界面要的宽松做法（如新建术语可先不给译名）是基底函数的选项，见 `composables/book-details/manual-entity-edits.ts`
- **基底里已有的模块**（按领域分目录，`agent-base/<目录>/<模块>.ts`）：
  - `library/` 书库与书籍：`library`（列出、建书、加章节、删书与恢复）、`book-info`（书籍字段的校验与写入）、`book-access`（读已存的书与书库里的书、按 ID 找章节、读正文、写入后刷新）、`url-import`、`book-updates`（连载更新）
  - `chapters/` 章节与段落：`chapters`（章节列表、分页读正文、相邻章节、卷章增删改）、`move-chapters`、`chapter-progress`（「已翻译」的唯一定义）、`chapter-search`（语义搜索）、`paragraphs`（定位与前后文）、`paragraph-search` / `paragraph-scan`（搜索、命中范围与词频）
  - `translation/` 译文：`translation-submission`（提交校验）、`translation-checks`（提交后的机械校验）、`translation-write` / `translation-edit`（写入，含整章提交 `submitChapterTranslations`）、`translation-versions`（版本的增改选删与撤销）、`translation-replace`（批量替换）
  - `chunk/` 翻译块：`chunk-selection`（一块取哪些段落、怎么续接）、`chunk-budget`（超出字节预算时先裁什么）、`chunk-briefing` / `chunk-context` / `chunk-memories` / `chunk-formatter`、`repeated-passages`、`translation-style`
  - `worldbuilding/` 设定：`entities`（术语、角色的增改删与导入）、`entity-restore`（撤销）、`memories`、`related-memories`（书 / 章 / 段落带出的相关记忆）、`special-instructions`
  - `tasks/` 任务与交互：`task-state`（进行中任务的阶段读写、译文能否提交、一批能交多少、切换阶段的把关）、`task-progress`（任务推进时读的数据）、`task-results`（任务结果的写入）、`task-execution`（任务执行的外围：占用书、读书的概况）、`todos`（待办规则，存储由各 Agent 提供）、`user-questions`（向用户提问，提问方式由各 Agent 提供）
  - `app/` 应用：`app-context`（应用现状与打开中的书章）、`navigation`、`web-search`、`help-docs` / `help-search`
  - `tooling/` 通用：`tool-catalog`（工具目录：两边都有的操作，参数的类型 / 取值 / 必填只在这里定义，说明文字取自 `aiTools`）、`tool-descriptions`（工具说明文字）、`tool-args`（读取文字、数字与分页参数，按参数定义校验）、`tool-availability`（工具现在能不能用）、`keyword-match`
- **工具定义**：两边都有的工具，参数从 `tool-catalog` 派生（站内 `catalogTool`，外部 `sharedParameter`），两边相同的默认条数与上限写在目录的 `TOOL_LIMITS` 里（参数说明与工具实际用的数都取自它），确实不同的地方（省略、补一句本通道的用法、个别默认值）写成派生时的选项；`agent-tool-pairs.test.ts` 会在成对工具出现未声明的差异时失败。只有一边才有的工具，`book_id` / `chapter_id` / 分页这类共用参数也取自目录
- 两边确实需要不同的行为（默认值、上限、匹配方式）做成基底函数的选项，由适配层传入；不要为此再写一份实现
- **翻译流程**：一块取哪些段落由 `chunk-selection` 决定，给哪些参考由 `chunk-briefing`（`collectChapterOpening` / `collectChunkBriefing` / `collectChunkReferences`）和 `chunk-memories` 决定，超出预算时的裁剪顺序在 `chunk-budget`；提交后的机械校验是 `translation-checks` 的 `reviewChapterSubmission`
- **指南基底** `agent-base/guide/`：任务流程与状态机（`task-flow`，阶段怎么切换只有这一张表，任务执行器、`update_task_status` 与外部指南都用它）、翻译规则（`rules`）、阶段清单（`checklists`）、各项参考的说明（`reference-notes`）。站内提示词与外部指南（`agent-mcp/agent-quick-start`、`workflows`）都从这里取；怎么翻译、怎么复核这类要点写进这里对应的 i18n 文字（`aiText.*`、`aiWorkflow.*`），`agentMcp.guide.*` 里只写外部工具的操作步骤
- 外部指南保存版有 20,000 字节上限（`agent-mcp-quick-start.test.ts`），改共用文字后要看三种语言、两种通道是否仍在上限内

## 设备变体规则（Dispatcher + Desktop/Tablet/Mobile）

**强制规则**: 所有 `src/layouts/*.vue`、`src/pages/*.vue`，以及任何在桌面 / 平板 / 手机呈现差异明显的组件，都**必须**使用 dispatcher + 三变体模式。禁止在页面或布局里直接写 `v-if="isPhone"` / `v-if="isElectron"` 分支。

**分派规则**（唯一实现位置：[`src/composables/useDeviceVariant.ts`](src/composables/useDeviceVariant.ts)）：

- Electron 永远强制 `'desktop'`（无论窗口尺寸）
- Web 端按 `useResponsiveLayout()` 断点选择 `'mobile'` / `'tablet'` / `'desktop'`
- 禁止在别处手写 `isElectron ? ... : isPhone ? ...`。叶子对话框（`BookDialog`、`CoverManagerDialog` 等）是明确豁免项

**标准文件结构**（以页面为例，布局/组件同构）：

```
src/pages/<name>.vue                              # dispatcher（30 行内，保持路由路径稳定）
src/pages/<name-kebab>/
  <Name>Desktop.vue                               # 桌面模板
  <Name>Tablet.vue                                # 平板：多为 3 行 wrapper（<Desktop />）
  <Name>Mobile.vue                                # 手机模板
src/composables/<name-kebab>/use<Name>.ts         # 业务逻辑，通过 provide / inject 跨变体共享
```

**关键约定**：

1. **业务逻辑全部进 composable** — 变体文件只负责模板。composable 暴露 `provide<Name>()` + `inject<Name>()` 两个 helper，dispatcher 调 provide，变体调 inject（参考 `useBookDetailsPage.ts`、`useSettingsPage.ts`）
2. **一次性副作用只跑一次** — auto-sync、AI 任务 watcher、embedding warmup、toast 初始化等放在 composable 的 `onMounted` 或 dispatcher 里，**不得**在每个变体里重复注册（否则断点切换会重复触发）
3. **跨变体共享的弹窗 / Toast 挂在 dispatcher** — 避免三个变体各自渲染一份造成重复挂载和状态分叉
4. **UI 状态走 Pinia 或 provide/inject** — 不要在变体内部用本地 `ref` 保存需要跨断点切换存活的状态；变体组件会被整体换掉
   - 页面由 `MainLayout` dispatcher 只渲染一次（Teleport 到当前布局变体的 `#route-outlet-<variant>`），布局断点切换**不会**重新挂载页面，页面 dispatcher 里 provide 的状态会保留；页面自己的 Desktop/Tablet/Mobile 变体仍会被换掉。布局变体里放 `<div id="route-outlet-<variant>" class="route-outlet" />`，不要再放 `<RouterView />`
5. **Tablet 常是 `<Desktop />` wrapper** — 除非确有三套模板，否则写 wrapper 保留文件结构统一（后续做独立平板设计时不改 dispatcher）
6. **DRY**：变体之间重复的模板片段要抽成 `components/<surface>/XxxFragment.vue`（例子：`components/novel/translation-progress/TaskEmptyState.vue`）

## 关键设计

- **多版本翻译**: 每个 Paragraph 含 `translations: Translation[]` 数组，支持多个翻译版本并行
- **章节懒加载**: 章节内容存储在独立的 `chapter-contents` IndexedDB store，按需读取
- **AI 工具循环**: AI 任务通过工具调用循环执行（类似 function calling），30+ 个工具处理翻译、记忆更新等
- **上下文管理**: 助手与导入共用实测 usage 锚点及自校准估算；临近模型有效窗口时保留近期完整工具轮次并更新结构化摘要，真实超限只恢复一次，摘要与保留历史原子保存。
- **记忆注入**: 相关度取语义与字面证据中较强的一项（`memory-scoring` + `memory-evidence`，不加权求和）。语义：原文切成 160–400 字小段，与记忆各分段取最高余弦，0.42 → 阈值 0.30、0.62 → 1.0，有向量的记忆 ≥ 8 条时准入线不低于「本批中位数 + 0.14」；字面：记忆里单独写出的原文写法出现在原文或章节标题里必定带出（摘要 ≥ 2 字、正文 ≥ 3 字，按长度 0.7 ~ 1.0）、原样写着章节标题（0.8）、无可用向量时按稀有度加权的术语/角色命中。时间衰减只在同分时排序。阈值 0.30、每块最多 8 条（只靠写法带出的最多 4 条）、字符预算贪心填充。常量用 `bun run eval:memory` 校准（`scripts/embedding-eval`，真实模型 + 带标注评测集）
- **本地嵌入**: Transformers.js + `hotchpotch/bekko-embedding-v1-a25m` ONNX（384 维 mean pooling + L2 归一化，动态 import 不进主 bundle，默认关闭，由 `enableLocalEmbedding` 开启），通过 embedding-service 页面接口调用独立 Worker 内的 embedding-runtime，EmbeddingQueue 后台批次限速、查询优先
- **记忆搜索**: `search_memories` 工具接收自然语言 query，混合关键词 + 语义检索
- **章节检索**: `query_chapter` 工具混合打分 — z-score 归一化的语义（`max(title_norm, α·content_max + (1-α)·content_top3_mean)`，α=0.6）+ 字面关键词（标题加权 1.0、正文 0.6），`total = 0.65 × semantic + 0.35 × keyword`。每章额外嵌入一条 `kind: 'title'` chunk（章节标题 + 首段），支持标题/系列/主题型 query
- **ID 生成**: 书籍用 UUID，其他用 8 位 hex (`generateShortId`)
- **数据同步**: 基于 manifest 的增量同步。`manifest.json` 记录每个条目（settings / ai-models / cover-history / novel:<id> / memories:<id>）的 SHA-256 哈希；上传只推哈希变化的文件，下载只解析变化条目。`useSyncExecutor` 使用 `If-None-Match` 条件 GET + 伪 CAS（PATCH 前再验 ETag）防止多设备静默覆盖。`SyncConfig.lastRemoteETag` / `knownRemoteHashes` 持久化同步状态。Memory / AI 模型 / 封面各自独立文件。`SyncDataService.applyPartialRemoteData` 按 entry 合并远端变化

## 路由

```
/                     → IndexPage (首页)
/books                → BooksPage (书籍库)
/books/:id            → BookDetailsPage (书籍详情，最复杂的页面)
/books/:id/settings/:setting(terms|characters|memory) → BookDetailsPage (设置标签)
/ai                   → AIPage (AI 配置)
/mcp                  → AgentMcpPage (外部 Agent / MCP 工作台)
/settings             → SettingsPage (应用设置，已从弹窗改为路由页)
/help/:docId?         → HelpPage
```

> 所有页面都是 dispatcher，见「设备变体规则」。路由**只指向 dispatcher** (`src/pages/*.vue`)，变体文件不进路由表。

## 代码风格

- **语言**: 代码注释、UI 文本、回答均用**简体中文**
- **导入**: 类型导入必须用 `import type { ... }` (ESLint 强制)
- **格式**: 单引号、行宽 100、分号结尾、2 空格缩进
- **Vue**: `<script setup lang="ts">`，Props 用 `defineProps<Props>()`，Emits 类型安全
- **命名**: 文件 kebab-case (`book-service.ts`)，Service PascalCase (`BookService`)，变量 camelCase

## Fallow 误报抑制

Fallow 无法追踪 Vue `<template>` 消费者、动态 import、抽象基类多态调用等。遇到误报（`unused-export` / `unused-class-member`）**优先删真死代码**；确认是误报才抑制。

**用行内注释**，**不要**往 `.fallowrc.json` 加 `ignoreExports` / `usedClassMembers`（用户明确要求）：

```ts
// fallow-ignore-next-line unused-export
export const MODEL_ID = '...';

/**
 * 抽象方法，子类实现通过 NovelScraperFactory 多态分派
 */
// fallow-ignore-next-line unused-class-member
abstract fetchNovel(url: string): Promise<Novel>;
```

注释放在目标声明**正上方一行**；有 JSDoc 时夹在 JSDoc 的 `*/` 与声明之间。规则名是**单数**（`unused-export` / `unused-class-member`），不是复数。

## 测试

### TDD 是默认工作流（强制）

**实现新功能、修 bug、改既有逻辑前，必须先写一个会失败的测试**，然后再写实现让它过。这不是建议，是工作流：

1. **bug fix**：先写一个能复现 bug 的回归测试（应当失败）→ 再改实现 → 测试转绿 → 提交。
2. **新功能 / 新行为**：每一条期望行为先写一个测试 → 跑一次确认 fail（避免假阳性）→ 实现 → 转绿。
3. **修改公共 API / 同步逻辑 / 数据合并**：必须有边界场景覆盖（空输入、单条、多条、相等时刻、损坏数据、向前兼容）。先列测试名再写测试体，能让你提前发现遗漏的 case。

**这条规则的实证价值**：tombstone 生命周期重写（commit `8d89f1f`）通过 TDD 抓到了两个本来不会被发现的实现 bug：`buildMemoriesPayload` 没过滤空字符串 id、`mergeMemoriesByIdAndContent` 在损坏 envelope 下的同 id 处理错误。这两个 bug 写实现时完全没意识到，是测试先 fail 才暴露的。

**TDD 节奏命令**：

```bash
bunx vitest <file-pattern>                # watch 模式，写一行测试就立即跑
bunx vitest run <file-pattern>             # 单次运行（CI / 提交前）
bunx vitest run -t "测试描述"              # 按测试名过滤
```

**例外**（不强制写测试，但仍鼓励）：纯模板 / 样式调整、文档变更、配置文件修改、明显的一次性脚本。如果改的是 `services/` / `composables/` / `stores/` / `models/` 里的运行时逻辑，没有例外。

### 测试基础设施

使用 **Vitest** 运行测试，按文件名后缀在 `vitest.config.ts` 中分为三个 project（扁平放在 `src/__tests__/`，文件头不写 `@vitest-environment` 注解）：

- `*.test.ts`（`unit` project，默认 `node` 环境）：纯单元测试，`bun run test:unit`
- `*.ui.test.ts`（`ui` project，`jsdom` 环境）：需要 DOM / Vue / PrimeVue / Router 的 UI 与 composable 测试，`bun run test:ui`
- `*.integration.test.ts`（`integration` project，`node` 环境）：多服务联调、真实 IndexedDB 迁移/检索、本机 HTTP 服务或大载荷测试，`bun run test:integration`

全局 Pinia、localStorage、fake-indexeddb（惰性 + 单事务清理，未开库时零开销）与 PrimeVue `useToast` 在 `src/__tests__/vitest-setup.ts` 里预先配置好。UI / Composable 单元测试优先用 `src/__tests__/store-seed.ts`（`seedUiLocale` / `seedBooks`）和 `vi.spyOn` 隔离服务，等待定时器使用 `vi.useFakeTimers()`；不需要挂载 Vue 页面的夹具使用 `src/__tests__/book-fixture.ts`。旧测试沿用 `bun:test` 风格 import（经 `src/__tests__/bun-test-shim.ts` 映射），新测试建议直接 `from 'vitest'`。

```typescript
import { describe, expect, it, mock, beforeEach, afterEach, spyOn } from 'bun:test';

describe('MyService', () => {
  afterEach(() => {
    mock.restore();
  });
  it('should work', async () => {
    spyOn(SomeService, 'method').mockImplementation(fn);
    const result = await MyService.doSomething();
    expect(result).toBe(expected);
  });
});
```

**模块级 mock**（整个模块替换）必须用 `vi.mock('path', factory)`，并通过 `vi.hoisted(() => …)` 构造 factory 里引用的 spy —— vitest 会把 `vi.mock` 调用静态提升到所有 import 之前执行。**不要**用 `await mock.module(...)`，vite 的 transform 不会提升它。

运行时 mock（根据每个测试动态换实现）用 `vi.doMock + vi.resetModules + 动态 `import()`，参考 `src/**tests**/local-embedding.test.ts`。

`bun test` 仍可用于极少数依赖 Bun 专属 API 的文件（scraper 测试用 `Bun.file(...)`），通过 `bun run test:bun` 触发；但主要 runner 是 vitest。

## 技术栈

Vue 3.5 + Quasar 2.18 + TypeScript 5.9 + Pinia 3 + PrimeVue 4.5 + Tailwind CSS 3.4 + Vue-i18n (zh-CN/zh-TW/en-US) + Electron 45 + Bun

AI: Vercel AI SDK 7 + OpenAI Compatible / Google provider；保留现有单步服务接口与工具循环

存储: IndexedDB (idb) + GitHub Gist (@octokit/rest)

## 相关文档

- **代理 skill 位置**：项目 skill 只放 `.agents/skills/`（通用标准）和 `.claude/skills/`（Claude Code），两处保持一致；不要再建 `.agent/`、`.kilocode/`、`.opencode/`、`.github/skills` 等工具专属副本
- **多语言文档**：帮助文档在 `public/help/<locale>/`（zh-CN 为源，zh-TW / en-US 同步，文件名与 `{#id}` 锚点一致）；README 有 `README.md`（简中）/ `README.zh-TW.md` / `README.en-US.md`；更新日志仅简中。改一种语言时同步另外两种，发版流程见 `release-ready` skill
- **README 截图**：`public/screenshots/<locale>/<设备>-<名称>.webp`，由 `bun run screenshots` 生成（清单在 `scripts/screenshots/shots.ts`，演示书库取自青空文库的公有领域作品）。界面有明显改动时重拍三种语言，不要用真实书库或第三方封面截图
- [AGENTS.md](AGENTS.md) — AI 编码代理指南（与本文件有重叠，更简洁）
- [docs/TRANSLATION_GUIDE.md](docs/TRANSLATION_GUIDE.md) — 翻译规则、敬语处理、AI 提示词
- [docs/BUILD_TROUBLESHOOTING.md](docs/BUILD_TROUBLESHOOTING.md) — 构建问题排查
- [docs/THEME_GUIDE.md](docs/THEME_GUIDE.md) — PrimeVue 主题配置
