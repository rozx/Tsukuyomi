# Proposal: Add WebGPU Power Preference Setting for Embedding & Reranker Models

## Why

此前为了防止笔记本和双显卡设备在翻译期间被本地模型唤醒独立显卡导致风扇狂转，嵌入模型（`EmbeddingRuntime`）与重排模型（`local-reranker.worker`）已统一将 WebGPU `powerPreference` 默认设为 `'low-power'`。但对于台式机、外接电源的高性能笔记本或希望用独显加速大批量向量构建与重排的用户，当前缺少可在界面中主动切换回 `'high-performance'` 的入口。

## What Changes

1. **设备级 WebGPU 功耗偏好持久化**：新增独立于云端同步的本机偏好（`localStorage` 键 `tsukuyomi:webgpu-power-preference`），取值 `'low-power' | 'high-performance'`，默认 `'low-power'`，非法或缺失值安全回落为 `'low-power'`。
2. **嵌入与重排运行时透传偏好**：
   - `EmbeddingService` / `EmbeddingWorkerClient` / `EmbeddingWorkerHandler` / `EmbeddingRuntime` 在 `init` / `reload` 时透传所选 `powerPreference`，并在 `navigator.gpu.requestAdapter` 与 `env.backends.onnx.webgpu.powerPreference` 两处应用。
   - `LocalReranker` / `local-reranker.worker` 在预热和推理初始化时透传所选 `powerPreference`，并在加载 ONNX 模型前写入 `env.backends.onnx.webgpu.powerPreference`。
   - 切换功耗偏好时，若对应 Worker 处于已加载/加载中/失败态，通过**销毁并重建 Worker**使 ONNX Runtime Web 重新申请匹配偏好的 `GPUAdapter`；若模型尚未启用或处于 `idle` 空闲态，则仅保存偏好而不提前触发下载。
3. **设置页 UI 与三语本地化**：在「设置 → 本地嵌入」页面提供「WebGPU 功耗模式」选择器（低功耗 · 默认 / 高性能），仅在桌面端且开启本地嵌入时展示，并同步 `zh-CN` / `zh-TW` / `en-US` 三语文案。

## Capabilities

### Modified Capabilities
- `semantic-memory-embedding`: 将 WebGPU `powerPreference` 由固定 `'low-power'` 改为默认 `'low-power'`、可按本机偏好切换 `'high-performance'`，并在设置页提供切换入口与重建 Worker 生效机制。
- `local-search-reranking`: 将本地重排 Worker 的 WebGPU `powerPreference` 改为读取同一设备级偏好（默认 `'low-power'`），切换时仅对已激活的 Worker 重启生效，不自动下载未启用的重排模型。

## Impact

- 不修改 `AppSettings` 同步数据结构或 IndexedDB schema；该偏好严格限定在当前设备，不会通过 Gist 同步影响其他设备。
- 仅在用户主动切换偏好时重建对应模型 Worker，权重继续复用浏览器 Cache API 缓存，不会重新下载模型。
