# Proposal

## Why

浏览器端开启 WebMCP 后，应用当前会立即注入 `@mcp-b/webmcp-local-relay` 的 `embed.js`（创建隐藏 Blob `iframe`）。当用户本机尚未启动（或已关闭）本地中继时，该中继组件在加载后 1 分钟内会连续 4 轮并发扫描 `127.0.0.1` 与 `[::1]` 的 `9333–9348` 共 32 个端口（产生 128 条控制台红色 WebSocket 报错），且每次切回标签页都会再次触发 32 端口全量扫描，不仅污染 DevTools，还会触发 Chromium 同源 WebSocket 握手节流。

## What Changes

- 将 WebMCP 桥接的「初始化页面运行时（`@mcp-b/global`）」与「注入/卸载本地中继脚本（`embed.js` 与隐藏 `iframe`）」拆分为两个独立生命周期。
- 开启 WebMCP 时先初始化页面运行时并注册允许的工具，**不再立即注入 `embed.js`**；由中继监视器在启动后立即进行轻量发现探测，仅在确认本机存在运行中的中继后再按探测到的地址注入 `embed.js`（已注入时唤醒重连）。
- 当中继监视器探测不到本机中继（中继停止或尚未运行）时，若页面已挂载中继脚本与隐藏 `iframe`，立即将其卸载并清理晚到的幽灵 `iframe`，避免中继组件在后台继续扫描 32 个端口，同时保留页面 WebMCP 运行时与已注册工具，等待中继再次出现时自动重新挂载。
- 探测与停止生命周期支持 `AbortSignal`，关闭 WebMCP 或卸载运行时立即中止在途探测连接。

## Capabilities

### New Capabilities

### Modified Capabilities

- `agent-mcp-webmcp-bridge`: 调整浏览器端本地中继脚本的挂载时机与离线清理行为——开启 WebMCP 时先就绪页面运行时与工具注册，仅在轻量发现探测确认本机中继运行时再挂载中继脚本并定向指向探测到的端点；本机中继不可达时卸载中继脚本与隐藏 `iframe`，保留页面运行时待中继恢复后重新接入。

## Impact

- 影响文件：`src/services/agent-mcp/webmcp-relay.ts`、`src/services/agent-mcp/relay-link.ts`、`src/services/agent-mcp/relay-monitor.ts`、`src/services/agent-mcp/runtime.ts`、`src/models/agent-mcp.ts`（注释更新）及对应单测与 UI 测试。
- 内部接口变化：`WebMcpRelayBridge` 新增 `attachRelay(endpoint?)` 与 `detachRelay()` 方法，原独立导出的 `wakeWebMcpRelayWidget` 收敛为桥接内部唤醒实现；`CreateRelayLinkMonitorOptions` 的 `wake` 接收已探测状态并新增可选 `onNotFound` 回调；`probeRelay` / `checkRelayLink` 支持可选 `AbortSignal`。
- 不修改随应用分发的 `public/webmcp-relay/embed.js` 与 `widget.html`，不改变用户可见 UI 文案或 MCP 工具行为。
