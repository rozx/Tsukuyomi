# Tsukuyomi Translator - AI Coding Agent Guide

> **项目**: AI 驱动的多语言小说翻译器，原文不限语言，译为简中 / 繁中 / 英文 (Vue 3 + Quasar + TypeScript + Electron)

---

## OpenSpec 变更流程

新增功能、改变既有行为、调整公共接口或数据结构、重大架构及性能改动，必须先用 OpenSpec 定义预期行为，再按下文的 TDD 流程实现。恢复现有规格所描述行为的修复、纯文案改动和不改变行为的重构可直接处理。已有变更涉及的需求或验收场景有调整时，同步更新该变更。

1. **先查现状**。在仓库根目录运行 `openspec list` 和 `openspec list --specs`，阅读 `openspec/specs/` 下相关规格以及 `openspec/changes/` 中的在途变更。已有匹配变更时继续使用它。
2. **先写规格**。新变更用 `openspec new change <name>` 创建，名称用小写短横线分隔。按 `openspec status --change <name>` 和 `openspec instructions <artifact> --change <name>` 的提示完成提案、设计、增量规格和任务清单。为每条需求写可验证的场景。
3. **按任务实现**。从场景写出会失败的测试，确认失败后再改实现。验证通过后勾选 `tasks.md` 中的对应项。实现方案或范围变化时同步修订设计和规格。
4. **提交 PR 前核验**。对照需求和场景检查实现与测试，运行 `openspec validate <name> --strict --no-interactive` 和下文的代码检查。将变更文件随代码提交，在 PR 中链接变更并记录验证结果。
5. **归档时同步主规格**。按 `.agents/skills/openspec-archive-change/SKILL.md` 操作，核对合并后的 `openspec/specs/` 并严格校验受影响的规格。

## 开发命令

```bash
# 安装依赖
bun install

# 开发
bun run dev              # 前端(9000) + 后端(8080) 同时启动
bun run dev:electron     # Electron 桌面应用开发模式

# 构建
bun run build:spa        # 构建 Web SPA
bun run build:electron   # 构建 Electron 桌面应用

# 代码质量 (修改后必须运行)
bun run lint             # ESLint 检查
bun run type-check       # TypeScript 类型检查 (vue-tsc --noEmit)
bun run quality-check    # Fallow 代码质量检查 (bunx fallow)
bun run format           # Prettier 格式化
bun run screenshots      # 用演示书库重拍 README 截图（先启动 bun run dev）

# 测试
bun test                           # 运行所有测试
bun test book-service              # 按文件名模式匹配
bun test -t "应该保存书籍"         # 按测试名匹配
bun test --watch                   # 监听模式
```

**修改代码后必须运行**: `bun run lint && bun run type-check && bun run quality-check`

**版本号**: 仓库只存 `x.y.z`（`bun run bump` 修改）；界面上的 `x.y.z.提交数 (短 SHA)` 由 [`vite-plugins/build-info.ts`](vite-plugins/build-info.ts) 在构建时生成（`BUILD_COMMIT` → git → `dev`）。没有 pre-commit 自动 bump，不要手动写第 4 段 build 号。

**依赖与构建常量**: 根目录和 `src-electron` 是同一个 Bun workspace（只有根目录的 `bun.lock`）。Electron 主进程运行时 `import` 的包加到 `src-electron/package.json`（`bun add --cwd src-electron <包>`），其余在根 `package.json`。构建常量用 `import.meta.env`（Quasar 的 `QUASAR_*`；项目自己的在 `quasar.config.ts` 的 `build.defineEnv` 加、在 `src/env.d.ts` 声明），不要用 `process.env.DEV`。Quasar CLI 需要 Node 22.22+（见 `.nvmrc`）。

---

## 代码风格

### 导入规范

```typescript
// 类型导入必须使用 type 关键字 (ESLint @typescript-eslint/consistent-type-imports 强制)
import type { Novel, Chapter } from 'src/models/novel';
import { BookService } from 'src/services/book-service';
```

### 格式化

- 单引号、行宽 100、分号结尾、2 空格缩进、UTF-8、LF 换行
- 运行 `bun run format` 自动格式化

### 命名规范

| 类型      | 规范                 | 示例                   |
| --------- | -------------------- | ---------------------- |
| Service   | PascalCase + Service | `BookService`          |
| 文件名    | kebab-case           | `book-service.ts`      |
| 测试文件  | `.test.ts` 后缀      | `book-service.test.ts` |
| 变量/函数 | camelCase            | `getAllBooks`          |
| 常量      | UPPER_SNAKE_CASE     | `MAX_RETRY_COUNT`      |

### Vue 组件

- `<script setup lang="ts">` 置于 template 之后
- Props 使用 TypeScript 接口：`defineProps<Props>()`
- Emits 类型安全：`defineEmits<{ save: [id: string] }>()`

### ESLint 关键规则

- `@typescript-eslint/consistent-type-imports`: error — 必须用 `import type`
- `@typescript-eslint/no-explicit-any`: warn — 避免使用 any
- `@typescript-eslint/no-unused-vars`: warn — 未使用变量以 `_` 前缀忽略
- `@typescript-eslint/no-floating-promises`: off
- `@typescript-eslint/no-misused-promises`: warn
- TypeScript strict 模式已启用 (quasar.config.ts)

### Fallow 误报抑制

`bun run quality-check` 跑的 fallow 无法识别 Vue `<template>` 消费者、动态 import、抽象基类多态调用等路径。遇到 `unused-export` / `unused-class-member` 告警：

1. **优先删真死代码** — 别急着抑制，先用 Grep 确认是否真的没人用
2. **确认是误报** 就用**行内注释**抑制，**不要**往 `.fallowrc.json` 加 `ignoreExports` / `usedClassMembers`（用户明确反对根配置里的符号白名单）
3. 规则名是**单数**：`unused-export` / `unused-class-member`（不是复数）

```ts
// fallow-ignore-next-line unused-export
export const MODEL_ID = '...';

/**
 * 抽象方法，子类实现通过 NovelScraperFactory 多态分派
 */
// fallow-ignore-next-line unused-class-member
abstract fetchNovel(url: string): Promise<Novel>;
```

注释放在声明**正上方一行**；有 JSDoc 时夹在 JSDoc 的 `*/` 与声明之间。

---

## 架构分层

```
数据流向: pages/components (UI) → composables (逻辑复用) → stores (Pinia 状态) → services (业务逻辑) → IndexedDB/API

src/
├── models/        # 数据结构定义 (纯 TypeScript，无依赖)
├── services/      # 业务逻辑 (不依赖 Vue；Pinia store 只有 agent-base 可以读写，ESLint 强制)
│   ├── ai/        # AI 子系统
│   │   ├── core/        # 基础 AI 服务
│   │   ├── providers/   # AI 提供商 (OpenAI/Gemini)
│   │   ├── tasks/       # AI 任务 (translate/polish/proofread/explain/assistant)
│   │   └── tools/       # 30+ AI 工具定义 (function calling)
│   ├── agent-base/  # 站内 Agent 与外部 Agent（MCP）共用的基底（含 guide/ 指南基底）
│   ├── agent-mcp/   # 外部 Agent（MCP）的工具、指南与通道
│   └── scraper/   # 小说网站爬虫 (ncode/kakuyomu/syosetu 等)
├── composables/   # Vue Composition API 封装
├── stores/        # Pinia 状态管理 (12 个 store)
├── components/    # UI 组件
├── pages/         # 页面组件
├── router/        # Vue Router 路由配置
├── i18n/          # 国际化 (zh-CN/zh-TW/en-US)
├── utils/         # 工具函数
├── constants/     # 常量定义
├── types/         # 全局类型定义
└── __tests__/     # 测试文件 (70+ 测试文件)
```

**Agent 基底规则**: `services/agent-base` 是所有 Agent 工具的标准：站内工具（`services/ai/tools`）与外部工具（`services/agent-mcp/tools`）的逻辑都写在基底，不论是否两边都有；工具文件只做参数解析、默认值、结果呈现与通道机制，不直接使用数据服务与 store，两边互不导入（ESLint 强制）。界面上的手动操作、站内任务管线与导入 Agent 也调用基底的同一批函数。基底按领域分目录（`library` / `chapters` / `translation` / `chunk` / `worldbuilding` / `tasks` / `app` / `tooling`），两边都有的工具参数取自 `tooling/tool-catalog`；翻译规则、阶段清单、参考说明这类指南内容在 `agent-base/guide`。详见 CLAUDE.md「Agent 基底规则」。

**核心 Services**: `book-service`, `chapter-service`, `chapter-content-service`, `memory-service`, `memory-scoring`, `memory-evidence`, `embedding-service`, `embedding-queue`, `terminology-service`, `sync-data-service`

---

## 设备变体规则 (Dispatcher + Desktop / Tablet / Mobile)

**强制规则**: 所有 `src/layouts/*.vue`、`src/pages/*.vue`，以及任何在桌面 / 平板 / 手机上呈现差异明显的组件，都必须使用 dispatcher + 三变体模式。**严禁**在页面或布局里直接写 `v-if="isPhone"` / `v-if="isElectron"` 分支。

### 分派规则

唯一实现位置: [`src/composables/useDeviceVariant.ts`](src/composables/useDeviceVariant.ts)

- Electron 永远强制 `'desktop'`（不看窗口尺寸）
- Web 端按 `useResponsiveLayout()` 断点: `'mobile'` / `'tablet'` / `'desktop'`
- 禁止在别处手写 `isElectron ? ... : isPhone ? ...`。豁免：叶子对话框（`BookDialog`、`CoverManagerDialog` 等）

### 标准文件结构

```
src/pages/<name>.vue                          # dispatcher (30 行内，路由指向它)
src/pages/<name-kebab>/
  <Name>Desktop.vue
  <Name>Tablet.vue                            # 通常是 <Desktop /> 的 3 行 wrapper
  <Name>Mobile.vue
src/composables/<name-kebab>/use<Name>.ts     # 业务逻辑，provide/inject 跨变体
```

同构适用于 `src/layouts/` 和需要差异渲染的 `src/components/`（如 `AppRightPanel`、`TranslationProgress`）。

### Dispatcher 模板

```vue
<script setup lang="ts">
import { computed } from 'vue';
import { useDeviceVariant } from 'src/composables/useDeviceVariant';
import { provide<Name>Page } from 'src/composables/<name-kebab>/use<Name>Page';
import <Name>Desktop from './<name-kebab>/<Name>Desktop.vue';
import <Name>Tablet from './<name-kebab>/<Name>Tablet.vue';
import <Name>Mobile from './<name-kebab>/<Name>Mobile.vue';

provide<Name>Page();
const { variant } = useDeviceVariant();
const variantComponent = computed(() => {
  switch (variant.value) {
    case 'mobile': return <Name>Mobile;
    case 'tablet': return <Name>Tablet;
    default: return <Name>Desktop;
  }
});
</script>
<template><component :is="variantComponent" /></template>
```

### 关键约定

1. **业务逻辑进 composable** — 变体只写模板。composable 暴露 `provide<Name>()` / `inject<Name>()`（参考 `useBookDetailsPage.ts`、`useSettingsPage.ts`、`useHelpPage.ts`）
2. **一次性副作用只跑一次** — auto-sync、AI watcher、embedding warmup、初始 toast 等放在 composable 的 `onMounted` 或 dispatcher 里，不要在每个变体里重复注册（否则断点切换会重复触发）
3. **共享弹窗 / Toast 挂 dispatcher** — 不在三个变体里各挂一份
4. **跨断点存活的状态** 走 Pinia 或 provide/inject — 变体切换时组件会被整体替换，本地 `ref` 会丢
   - 页面由 `MainLayout` 只渲染一次并 Teleport 到当前布局变体的 `#route-outlet-<variant>`：布局断点切换不重新挂载页面，页面 dispatcher 的 provide 状态保留。布局变体放 `<div id="route-outlet-<variant>" class="route-outlet" />`，不要放 `<RouterView />`
5. **Tablet 默认 wrap Desktop** — 除非有三套独立设计；wrapper 保留结构一致性
6. **DRY 重复模板片段** 抽到 `components/<surface>/XxxFragment.vue`

---

## 路由

```
/                                          → IndexPage (首页)
/books                                     → BooksPage (书籍库)
/books/:id                                 → BookDetailsPage (书籍详情，最复杂的页面)
/books/:id/settings/:setting(terms|characters|memory) → BookDetailsPage (设置标签)
/ai                                        → AIPage (AI 配置)
/mcp                                       → AgentMcpPage (外部 Agent / MCP 工作台)
/settings                                  → SettingsPage (应用设置，已从弹窗改为路由页)
/help/:docId?                              → HelpPage
```

> 所有页面都是 dispatcher，路由**只指向 dispatcher** (`src/pages/*.vue`)，变体文件不进路由表。

---

## 测试策略

### TDD 是默认工作流（强制）

实现新功能、修 bug、改既有逻辑**必须先写会失败的测试**，再写实现让它转绿。

- **Bug fix**：先写复现 bug 的回归测试（应失败）→ 修实现 → 测试转绿 → 提交。
- **新功能**：每条期望行为先写测试 → 跑一次确认 fail（避免假阳性）→ 实现 → 转绿。
- **改公共 API / sync / merge / persistence**：必须覆盖边界场景（空输入、单条、多条、相等时刻、损坏数据、向前兼容）。

**实证价值**：tombstone 生命周期重写（commit `8d89f1f`）靠 TDD 抓到 2 个肉眼漏掉的实现 bug（envelope 空字符串 id 未过滤、merge 在损坏 envelope 下同 id 处理错误）。

**TDD 节奏命令**：

```bash
bunx vitest <file-pattern>           # watch 模式：写一行测试立即跑
bunx vitest run <file-pattern>       # 单次（提交前 / CI）
bunx vitest run -t "测试描述"        # 按测试名过滤
```

**例外**：纯模板 / 样式 / 文档 / 配置改动可不写。改 `services/` / `composables/` / `stores/` / `models/` 的运行时逻辑**没有例外**。

### 测试基础设施

测试用 **Vitest**，按文件名后缀在 `vitest.config.ts` 中分为三个 project（扁平存放于 `src/__tests__/`，文件头无需写 `@vitest-environment` 注解）：

- `*.test.ts`（`unit` project，默认 `node` 环境）：纯单元测试，`bun run test:unit`
- `*.ui.test.ts`（`ui` project，`jsdom` 环境）：依赖 DOM / Vue / PrimeVue / Router 的界面与 composable 测试，`bun run test:ui`
- `*.integration.test.ts`（`integration` project，`node` 环境）：多服务联调、真实 IndexedDB 迁移/检索、本机 HTTP 服务或大载荷测试，`bun run test:integration`
- `bun run test` 运行全量三个 project；新测试推荐直接 `from 'vitest'`（旧测试通过 `bun-test-shim.ts` 兼容 `bun:test`）。

```typescript
import { describe, expect, it, afterEach, vi } from 'vitest';
import { BookService } from '../services/book-service';

describe('MyService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('should work', async () => {
    vi.spyOn(BookService, 'getBookById').mockResolvedValue(undefined);
    const result = await MyService.doSomething();
    expect(result).toBe(expected);
  });
});
```

**关键规则**:

- `vitest-setup.ts` 会自动注入 Pinia、localStorage、fake-indexeddb（惰性重置：未打开过 DB 时零开销；打开过时单事务清空并同步清理内存缓存与防抖定时器）
- UI / Composable 单元测试优先用 `src/__tests__/store-seed.ts`（`seedUiLocale` / `seedBooks`）和 `vi.spyOn` 隔离 Store 与下层 Service，避免穿透写 IndexedDB 或触发 `maintainLibraryChanges` / `EmbeddingQueue`；不需要挂载 Vue 页面的测试使用 `src/__tests__/book-fixture.ts` 而非 `chapter-translation-fixture.ts`
- 等待防抖/动画/限流定时器必须用 `vi.useFakeTimers()` + `vi.advanceTimersByTimeAsync()`，禁止真实墙钟 `setTimeout` 空等
- 使用 `spyOn` 局部 mock，避免全局 `mock.module` 影响其他测试；模块级 mock 用 `vi.mock(path, factory)` + `vi.hoisted(...)`（**不要** `await mock.module(...)`）
- 测试导入 service 使用相对路径 `../services/xxx` 或 `src/services/xxx`

---

## 错误处理

```typescript
// Service 层：抛出明确错误
throw new Error('具体错误信息');

// 组件层：使用 Toast 展示
import { useToastWithHistory } from 'src/composables/useToastHistory';
const { showError } = useToastWithHistory();
showError('操作失败', error.message);

// 日志
console.error('Failed to load book:', error);
```

---

## 关键设计

- **多版本翻译**: 每个 Paragraph 含 `translations: Translation[]`，支持多翻译版本并行
- **章节懒加载**: 内容存储在独立的 `chapter-contents` IndexedDB store，按需读取
- **AI 工具循环**: AI 任务通过工具调用循环执行 (function calling)，30+ 工具处理翻译、记忆更新等
- **记忆注入**: 相关度取语义与字面证据（原文写法、章节标题、术语/角色命中）中较强的一项，时间衰减只在同分时排序；阈值 0.30、每块最多 8 条 + 字符预算。`memory-scoring.ts` + `memory-evidence.ts` 纯函数实现，常量用 `bun run eval:memory` 校准
- **本地嵌入**: `embedding-service.ts` 为页面端 Worker 接口，`embedding-runtime.ts` 在独立 Worker 内加载 Transformers.js + Bekko a25m（384 维 mean pooling）；`embedding-queue.ts` 异步批量处理，后台限速、查询优先，动态 import 不进主 bundle
- **记忆搜索**: `search_memories` 工具接收自然语言 query，语义与字面重合取较强的一项，与记忆注入共用 `scoreMemoriesBatch()`
- **ID 生成**: 书籍用 UUID，其他用 8 位 hex (`generateShortId`)
- **数据同步**: 基于 manifest 的增量同步。`manifest.json` 为权威索引，记录各条目 SHA-256 哈希；上传/下载按 hash diff 选择性处理。`useSyncExecutor` 用条件 GET（`If-None-Match`）+ 伪 CAS（PATCH 前再验 ETag）检测并发写入。`SyncConfig.lastRemoteETag` / `knownRemoteHashes` 持久化同步状态。Memory / AI 模型 / 封面独立文件存储
- **IndexedDB**: 使用 `idb` 库操作，`src/utils/indexed-db.ts` 封装了数据库初始化

---

## 技术栈

Vue 3.5 + Quasar 2.18 + TypeScript 5.9 (strict) + Pinia 3 + PrimeVue 4.5 + Tailwind CSS 3.4 + Vue-i18n + Electron 45 + Bun

AI: OpenAI SDK + Google Generative AI | 存储: IndexedDB (idb) + GitHub Gist (@octokit/rest)

---

## 重要提醒

1. **TDD 默认**: 改 `services/` / `composables/` / `stores/` / `models/` 必须先写会失败的测试再写实现（详见「测试策略」章节）
2. **中文优先**: 代码注释、UI 文本、回答均用简体中文
3. **修改后检查**: 必须运行 `bun run lint && bun run type-check && bun run quality-check`
4. **遵循现有风格**: 创建新文件前参考现有实现
5. **DRY 原则**: 不重复代码，提取可复用函数
6. **路径别名**: 使用 `src/` 前缀导入模块 (tsconfig paths 配置)
7. **设备变体**: 新建页面 / 布局必须遵循 dispatcher + Desktop/Tablet/Mobile 三变体结构（见上节）；严禁在页面或布局内写 `v-if="isPhone"` / `v-if="isElectron"`
8. **代理 skill 位置**: 项目 skill 只放 `.agents/skills/`（Agent Skills 通用标准，Codex / Gemini CLI / Cursor / OpenCode / Kilo Code 等读取）和 `.claude/skills/`（Claude Code 只读这里），两处内容保持一致；不要再建 `.agent/`、`.kilocode/`、`.opencode/`、`.github/skills` 等工具专属副本（`openspec init/update` 选工具时只选 Claude Code 和通用 `.agents`）
9. **多语言文档**: 帮助文档 `public/help/<locale>/` 与 README（`README.md` / `README.zh-TW.md` / `README.en-US.md`）三语同步，更新日志仅简中；README 截图在 `public/screenshots/<locale>/`，界面有明显改动时用 `bun run screenshots` 重拍三种语言
