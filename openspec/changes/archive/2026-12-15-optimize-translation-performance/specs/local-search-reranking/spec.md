# local-search-reranking Spec Delta

## ADDED Requirements

### Requirement: 低功耗 WebGPU 后端偏好

本地重排 Worker 在初始化 ONNX WebGPU 后端时 SHALL 显式将 `powerPreference` 设为 `'low-power'`，避免在双显卡设备上唤醒独立显卡。

#### Scenario: WebGPU 加载重排模型使用 low-power 偏好

- **WHEN** 本地重排 Worker 加载 `@huggingface/transformers` 并初始化模型会话
- **THEN** 在调用模型加载前 SHALL 将 `env.backends.onnx.webgpu.powerPreference` 设为 `'low-power'`
- **AND** WebGPU 不可用或加载失败时仍 SHALL 按原有规则回退到 WASM
