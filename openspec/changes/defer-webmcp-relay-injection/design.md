# Design

## Context

当前浏览器端开启 WebMCP 后，链路经过 4 个模块协同：

- `src/services/agent-mcp/webmcp-relay.ts`：加载并初始化 `@mcp-b/global`，过去在 `enable()` 中同步注入 `public/webmcp-relay/embed.js`（由 `@mcp-b/webmcp-local-relay` 提供，不可手工修改）。
- `src/services/agent-mcp/relay-link.ts`：使用中继的 `webmcp-discovery.v1` 子协议对单一目标（`sessionStorage` 缓存端点，或默认 `127.0.0.1:9333`）发起轻量探测。
- `src/services/agent-mcp/relay-monitor.ts`：在 WebMCP 开启后定时（原首次延迟 2.5s，周期 15s）及切回前台（`visibilitychange`）时调用 `checkRelayLink`，并在探测到中继时调用 `wake`。
- `src/services/agent-mcp/runtime.ts`：按 `webMcpEnabled` 编排 `relay`、`webmcp-adapter` 与 `relay-monitor`。

动机见 `proposal.md`：未运行中继时 `embed.js` 创建的 `widget.html` 会对 `127.0.0.1` 与 `[::1]` 的 `9333–9348` 进行多轮 32 端口并发扫描并在每次切回标签页时重复触发。

## Goals / Non-Goals

**Goals:**

- 未探测到本机中继时页面绝不注入 `embed.js` 或创建隐藏 Blob `iframe`，彻底消除 32 端口扫描报错与切回标签页的扫描风暴。
- 探测到本机中继运行后，迅速注入 `embed.js` 并通过 `data-relay-host` / `data-relay-port` 指向已验证端点，使 `widget.html` 首次握手即命中，跳过 31 端口回退扫描。
- 本机中继中途停止时卸载中继脚本与隐藏 `iframe`（含晚到 `iframe` 清理），阻止 `widget.html` 在断连后退回 32 端口扫描；中继再次启动时可自动重新注入并连接。
- 关闭 WebMCP 或销毁运行时立即中止在途的发现探测 WebSocket。

**Non-Goals:**

- 不修改随应用分发的 `public/webmcp-relay/embed.js` 与 `public/webmcp-relay/widget.html`（继续保持与 npm 包逐字节一致）。
- 不扩大 `relay-link.ts` 的端口扫描范围（仍只探测 `sessionStorage` 已接入端点与默认 `127.0.0.1:9333`）。
- 不改变 `/mcp` 页面 UI 文案、状态枚举与工具注册逻辑。

## Decisions

### 1. 拆分 `WebMcpRelayBridge` 的「运行时」与「中继脚本挂载」生命周期

- **选择**：`enable()` 只完成安全上下文校验、旧版原生接口替换及 `@mcp-b/global` 初始化；新增 `attachRelay(endpoint?)` 与 `detachRelay()` 分别负责按需挂载/唤醒与卸载中继脚本和隐藏 `iframe`。
- **理由**：`document.modelContext` 与工具注册只依赖 `@mcp-b/global`，不依赖 `embed.js`。拆分后开启 WebMCP 时工具即可就绪，中继脚本完全受真实探测结果驱动。
- **替代方案**：在 `embed.js` 上仅传 `data-auto-connect="false"`。被否决，因为 `embed.js` 仍会在加载时注册 `visibilitychange` 监听器发送 `webmcp.connect`，用户切回标签页时依然会触发 32 端口扫描，且仍常驻隐藏 `iframe`。

### 2. 通过 `data-relay-host` / `data-relay-port` 定向注入与端点变更重挂

- **选择**：`embed.js` 原生支持读取 `<script>` 的 `data-relay-host` 与 `data-relay-port` 属性作为 `widget.html` 首个尝试端点。`attachRelay(endpoint)` 规范化回环主机与端口后写入属性并记录已挂载端点键；若已挂载同一端点则仅向现有隐藏 `iframe` 发送 `webmcp.connect` 唤醒（收敛原独立的 `wakeWebMcpRelayWidget`）；若端点变化则先清理再重新注入。
- **理由**：`widget.html` 仅对首选端点单独尝试，失败才会并发扫描其余 31 个端口。将已探测成功的端点（含 `sessionStorage` 中记录的非默认端口或 `::1`）直接设为首选，确保连接一次命中、零回退扫描。

### 3. 中继不可达时主动 `detachRelay()`，并按挂载代次隔离旧请求晚到的隐藏 `iframe`

- **选择**：`relay-monitor` 新增可选回调 `onNotFound`，当 `checkRelayLink` 返回 `not-found` 时调用 `relay.detachRelay()`。每次重新注入 `embed.js` 都分配全局单调递增的挂载代次，经 `embed.js` 原生支持的 `data-request-timeout`（`60000 + generation`）透传进 Blob `iframe` 配置；同时通过引用计数的 `URL.createObjectURL` 观察器与 `document.body` 直接子节点 `MutationObserver` 持续校验每个 `[data-webmcp-relay]` 帧的代次。未挂载时移除全部隐藏帧；已挂载时按代次立即移除旧请求晚到的过期帧（无论新旧响应谁先返回），并确保旧桥接实例在冷却期内自动让位给新接管的实例。
- **理由**：用户关闭本地 Agent 客户端后，已连接的 `widget.html` 会在 10s/20s/30s 后触发多轮 32 端口扫描；此外删除 `<script>` 并不会取消旧 `embed.js` 正在进行的 `fetch('widget.html')`，按代次校验可避免卸载重挂或端点切换期间产生双 `iframe` 或让旧端点帧劫持后续唤醒。

### 4. 首次探测立即执行并缩短首次未接入复查间隔，探测支持 `AbortSignal`

- **选择**：
  - `RELAY_LINK_FIRST_CHECK_MS` 从 `2500` 调整为 `0`（通过 `setTimeout(..., 0)` 在下一宏任务执行，并在 `runCheck` 中清理未触发的 `firstTimer`）：过去等 2.5s 是为了给提前注入的 `embed.js` 留出连接时间；现在改为先探测再注入，立即探测可在几毫秒内发现已运行的中继并注入脚本。
  - `RELAY_LINK_FOLLOW_UP_MS` 从 `4000` 缩短为 `2000`：消除 32 端口扫描后不再触发 Chromium WebSocket 节流，2 秒足以覆盖 `embed.js` 加载 `widget.html` 与 `hello/accepted` 握手。
  - `probeRelay` / `checkRelayLink` 新增可选 `signal?: AbortSignal`；`relay-monitor` 每次探测创建 `AbortController`，`stop()` 时立刻 `abort()`，避免页面关闭或测试卸载时留下未关闭的探测 socket 与 6 秒超时器。

## Risks / Trade-offs

- **[Risk] 用户本机 9333 端口被其他非中继程序占用，导致 `@mcp-b/webmcp-local-relay` 自动顺延监听 9334–9348 且无 `sessionStorage` 缓存** → **Mitigation**: 现有 `relay-link.ts` 原本就只探测缓存端点与默认 9333；若用户显式运行在默认配置下（应用给出的配置命令未修改端口），多客户端会汇聚在 `127.0.0.1:9333`。避免为此扫描 9334–9348 是本次消除 32 端口报错的核心取舍。
- **[Risk] 中继短暂抖动恰逢 15 秒轮询点被判为 `not-found` 后卸载脚本，中继恢复需等下一次轮询（最多 15 秒）或切回标签页** → **Mitigation**: 与中继晚于页面启动时的既有恢复时间（≤15 秒或切回前台立即重连）一致，且可避免断连后刷出 32 端口错误。
- **[Risk] 多次卸载再重注 `embed.js` 会在 `document` 上残留旧 IIFE 的 `visibilitychange` 回调** → **Mitigation**: 每个旧闭包中的 `r` 指向已从 DOM 移除的旧 `iframe.contentWindow`，调用 `postMessage` 为浏览器静默空操作，不会向新 `iframe` 重复发送消息，也不造成额外连接。
