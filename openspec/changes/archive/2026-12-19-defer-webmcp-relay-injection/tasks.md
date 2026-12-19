# Tasks

## 1. 拆分桥接运行时与按需中继挂载

- [x] 1.1 在 `src/__tests__/agent-mcp-webmcp-relay.ui.test.ts` 中编写失败测试，覆盖：`enable()` 仅初始化运行时且不注入 `embed.js`、`attachRelay(endpoint?)` 按需注入并设置 `data-relay-host`/`data-relay-port`、同端点重复调用改为向隐藏 `iframe` 发送 `webmcp.connect`、端点变更时重新挂载、未开启时忽略挂载、`detachRelay()` 移除脚本与隐藏帧（含晚到幽灵帧清理）但保留页面运行时与重新挂载能力；运行 `bunx vitest run src/__tests__/agent-mcp-webmcp-relay.ui.test.ts` 确认失败
- [x] 1.2 实现 `src/services/agent-mcp/webmcp-relay.ts` 的拆分生命周期（`enable` / `attachRelay` / `detachRelay` / `disable`）与 `relayAttached` 幽灵帧守卫，更新 `src/models/agent-mcp.ts` 状态注释，验证 `src/__tests__/agent-mcp-webmcp-relay.ui.test.ts` 全部通过

## 2. 发现探测中止支持与监视器按探测结果挂载/卸载

- [x] 2.1 在 `src/__tests__/agent-mcp-relay-link.test.ts` 与 `src/__tests__/agent-mcp-relay-monitor.test.ts` 中编写失败测试，覆盖：`probeRelay` / `checkRelayLink` 的 `AbortSignal` 立即中止与读取已接入端点辅助函数、`relay-monitor` 立即触发首次探测（0ms）、`wake(status)` 透传状态、首次 `not-linked` 2s 短复查、`not-found` 时触发 `onNotFound`、`stop()` 中止在途探测并清理定时器；运行 `bunx vitest run src/__tests__/agent-mcp-relay-link.test.ts src/__tests__/agent-mcp-relay-monitor.test.ts` 确认失败
- [x] 2.2 更新 `src/services/agent-mcp/relay-link.ts`（导出 `readAcceptedRelayEndpoint`、支持可选 `signal`）与 `src/services/agent-mcp/relay-monitor.ts`（`RELAY_LINK_FIRST_CHECK_MS = 0`、`RELAY_LINK_FOLLOW_UP_MS = 2000`、`wake(status)`、`onNotFound`、中止在途探测），验证上述两份测试全部通过

## 3. 运行时编排接入与集成验证

- [x] 3.1 在 `src/__tests__/agent-mcp-runtime-relay.test.ts` 与 `src/__tests__/use-agent-mcp-page.ui.test.ts` 中补充/同步运行时默认监视与桥接联动测试（探测到中继时调用 `attachRelay` 并传递端点、探测为 `not-found` 时调用 `detachRelay`、兼容模拟桥接接口），运行 `bunx vitest run src/__tests__/agent-mcp-runtime-relay.test.ts src/__tests__/use-agent-mcp-page.ui.test.ts` 确认新增用例先失败
- [x] 3.2 更新 `src/services/agent-mcp/runtime.ts` 将默认监视器的 `wake` / `onNotFound` 接入 `relay.attachRelay` / `relay.detachRelay`，并验证 `agent-mcp-runtime-relay.test.ts`、`agent-mcp-boot.ui.test.ts`、`use-agent-mcp-page.ui.test.ts` 及全部 agent-mcp 相关测试通过
- [x] 3.3 运行 `bun x @fission-ai/openspec validate defer-webmcp-relay-injection --strict --no-interactive` 以及 `bun run lint && bun run type-check && bun run quality-check`，确认全部通过零告警零错误
