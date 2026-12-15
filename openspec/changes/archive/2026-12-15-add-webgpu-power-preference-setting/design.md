# Design: WebGPU Power Preference Setting

## Context

- 当前嵌入模型（`src/services/embedding-runtime.ts`）和本地重排模型（`src/workers/local-reranker.worker.ts`）均在独立 Web Worker 内通过 `@huggingface/transformers` + ONNX Runtime WebGPU 运行。
- ONNX Runtime Web 一旦在 Worker 内完成首次 WebGPU 初始化，会在 Worker 进程内缓存底层的 `GPUAdapter` 与 `GPUDevice`；仅在同一 Worker 内 `dispose()` pipeline 再 `init()` 无法可靠切换独立显卡 / 核显适配器。
- 本地重排开关（`tsukuyomi:local-reranker`）已采用仅存本机 `localStorage` 的设备级偏好设计，避免跨设备 Gist 同步在笔记本或移动端误触发重负载配置。

## Goals / Non-Goals

**Goals:**
- 提供一个共享的设备级 WebGPU 功耗偏好（默认 `'low-power'`，可选 `'high-performance'`），同时控制嵌入模型与重排模型。
- 在「设置 → 本地嵌入」提供清晰、符合现有 `SettingsField` + 分段按钮组（参考 `ReadingBackgroundSection.vue` 的 `role="group"` + `aria-pressed` 风格）的切换界面，支持简中 / 繁中 / 英文三语。
- 切换后立即对正在运行的嵌入 Worker 和重排 Worker 通过重建 Worker 生效；对未加载/未启用的模型不触发下载。

**Non-Goals:**
- 不将该偏好加入 `AppSettings` 或云端同步载荷。
- 不为嵌入模型和重排模型拆分两套独立功耗开关（共享同一设备级 GPU 功耗策略，降低配置负担）。
- 不改动 WASM 后端回退策略、模型文件或向量版本号。

## Decisions

### 1. 设备级持久化与订阅模块（`src/utils/webgpu-power-preference.ts`）
- **决策**：新增独立工具模块，使用 `localStorage` 键 `tsukuyomi:webgpu-power-preference` 存储 `'low-power' | 'high-performance'`；未设置、读取异常或非法值一律规范化为 `'low-power'`。提供 `getWebGpuPowerPreference`、`setWebGpuPowerPreference`、`subscribeWebGpuPowerPreference`（同时监听同页变更与跨标签页 `storage` 事件）。
- **原因**：`EmbeddingService`、`LocalReranker` 与 `EmbeddingSettingsTab.vue` 均需要读写该偏好；独立叶子工具模块避免服务间和 store 间的循环依赖。

### 2. Worker 协议扩展与重建策略
- **嵌入模型**：
  - `src/models/embedding.ts` 导出 `WebGpuPowerPreference`、`DEFAULT_WEBGPU_POWER_PREFERENCE = 'low-power'`，并在 `EmbeddingWorkerRequest` 的 `'init' | 'reload'` 负载上增加可选 `powerPreference?: WebGpuPowerPreference`。
  - `EmbeddingService.initialize()` 读取 `getWebGpuPowerPreference()` 并传给 `EmbeddingWorkerClient.initialize(action, powerPreference)` → `EmbeddingWorkerHandler` → `EmbeddingRuntime.init/reload(powerPreference)`。
  - `EmbeddingRuntime` 保存 `powerPreference` 字段（默认 `'low-power'`），同时用于 `pickConfig()` 的 `navigator.gpu.requestAdapter({ powerPreference })` 和 `env.backends.onnx.webgpu.powerPreference`。
  - `EmbeddingService.reload(options?: { freshWorker?: boolean })` 支持 `freshWorker: true`：销毁旧 Worker（`dispose()`）后重新创建 Worker 并初始化，确保 ONNX Runtime Web 申请到新的 `GPUAdapter`。新增 `EmbeddingService.applyPowerPreference()`：仅当当前状态不为 `'idle'` 时触发 `reload({ freshWorker: true })`。
- **重排模型**：
  - `src/models/local-reranker.ts` 允许预热/请求消息携带可选 `powerPreference?: WebGpuPowerPreference`。
  - `LocalReranker.warmup()` 发送 `{ powerPreference: getWebGpuPowerPreference() }`；`local-reranker.worker.ts` 提取 `data?.powerPreference ?? DEFAULT_WEBGPU_POWER_PREFERENCE` 写入 `env.backends.onnx.webgpu.powerPreference`。
  - 新增 `LocalReranker.applyPowerPreference()`：仅当当前已存在运行中的 Worker（或处于 `failed` 且 `canRun` 为 `true`）时调用 `stop()` 终止旧 Worker 并 `warmup()` 启动新 Worker；未启用重排或尚未启动 Worker 时静默返回，不触发下载。

### 3. 设置页 UI 位置与交互
- **决策**：抽离独立子组件 `src/components/settings/WebGpuPowerPreferenceField.vue`，挂载在 `src/components/settings/EmbeddingSettingsTab.vue` 的「嵌入模型」分区中（`effectiveEnableLocalEmbedding` 为 `true` 时，紧邻模型状态与后端信息下方），使用 `SettingsField` + 双选项分段按钮组（`role="group"` + `aria-pressed`）展示「WebGPU 功耗模式」：
  - `low-power`：低功耗（默认，优先核显）
  - `high-performance`：高性能（优先独显）
- 切换时：先写入 `setWebGpuPowerPreference(next)`，随后并发调用 `EmbeddingService.applyPowerPreference()`（若状态非 `idle`）与 `LocalReranker.applyPowerPreference()`；若用户选择了与当前相同的值则直接跳过，不无谓重载。

## Risks / Trade-offs

- **[Risk] 切换功耗偏好触发重建 Worker 时，正在进行的后台批量嵌入请求会被中断** → **Mitigation**: `EmbeddingQueue` 已处理 `EmbeddingService` reload/disconnect 时的 `inFlight` 项回队重试（不丢任务、不计为失败），重新就绪后自动继续。
- **[Risk] 浏览器或驱动不支持独立显卡切换，或仅支持 WASM** → **Mitigation**: UI 提示明确说明该偏好仅作用于 WebGPU（WASM 不受影响）；适配器探测失败时仍按既有回退逻辑降级无参探测与 WASM。
