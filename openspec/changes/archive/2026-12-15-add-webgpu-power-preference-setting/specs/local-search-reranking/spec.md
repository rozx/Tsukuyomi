# local-search-reranking Spec Delta

## MODIFIED Requirements

### Requirement: 低功耗 WebGPU 后端偏好

本地重排 Worker 在初始化 ONNX WebGPU 后端时 SHALL 应用设备级 WebGPU `powerPreference` 偏好（默认 `'low-power'`，避免在双显卡设备上唤醒独立显卡；用户可在设置页切换为 `'high-performance'`）。

#### Scenario: WebGPU 加载重排模型使用 low-power 偏好

- **GIVEN** 设备未保存自定义 WebGPU 功耗偏好
- **WHEN** 本地重排 Worker 加载 `@huggingface/transformers` 并初始化模型会话
- **THEN** 在调用模型加载前 SHALL 将 `env.backends.onnx.webgpu.powerPreference` 设为 `'low-power'`
- **AND** WebGPU 不可用或加载失败时仍 SHALL 按原有规则回退到 WASM

#### Scenario: WebGPU 加载重排模型应用 high-performance 偏好并在切换时重启活跃 Worker

- **GIVEN** 设备级 WebGPU 功耗偏好被切换为 `'high-performance'`
- **WHEN** 本地重排 Worker 初始化或活跃重排 Worker 响应偏好切换
- **THEN** 若重排 Worker 当前处于运行或失败可恢复状态且重排已启用，系统 SHALL 终止旧 Worker 并以 `'high-performance'` 重新启动 Worker
- **AND** Worker 在调用模型加载前 SHALL 将 `env.backends.onnx.webgpu.powerPreference` 设为 `'high-performance'`
- **AND** 若本地重排未启用或尚未启动 Worker，切换功耗偏好 SHALL NOT 自动下载或加载重排模型
