# Tasks

## 1. 设备级 WebGPU 功耗偏好模块

- [x] 1.1 为设备级 `WebGpuPowerPreference` 读写、非法值回退默认 `'low-power'` 及监听订阅编写失败单元测试，再实现 `src/utils/webgpu-power-preference.ts` 与 `src/models/embedding.ts` 类型定义使其通过

## 2. 嵌入与重排 Worker 透传与重建生效

- [x] 2.1 为 `EmbeddingRuntime` / `EmbeddingService` 透传 `'low-power'` 与 `'high-performance'` 及 `applyPowerPreference` 重建 Worker（空闲时不自动加载）编写失败单元测试，再修改 `src/models/embedding.ts`、`src/services/embedding-runtime.ts`、`src/services/embedding-worker-handler.ts`、`src/services/embedding-worker-client.ts` 与 `src/services/embedding-service.ts` 使其通过
- [x] 2.2 为 `LocalReranker` 与 `local-reranker.worker.ts` 透传 `powerPreference`、切换时仅重启活跃 Worker 且未启用时不下载编写失败单元测试，再修改 `src/models/local-reranker.ts`、`src/services/local-reranker.ts` 与 `src/workers/local-reranker.worker.ts` 使其通过

## 3. 设置页 UI 与三语本地化

- [x] 3.1 为 `EmbeddingSettingsTab.vue` / `WebGpuPowerPreferenceField.vue` 展示「WebGPU 功耗模式」选择器、默认 `'low-power'` 及切换后持久化并触发嵌入/重排生效编写失败 UI 测试，再实现 `src/components/settings/WebGpuPowerPreferenceField.vue` 并修改 `src/components/settings/EmbeddingSettingsTab.vue` 与三语 `src/i18n/{zh-CN,zh-TW,en-US}/settings-ui.ts` 使其通过

## 4. 验证与质量检查

- [x] 4.1 运行相关单测、UI 测试、`bun run check:i18n`、ESLint、Prettier、`vue-tsc --noEmit`、Fallow diff 门禁及 `openspec validate add-webgpu-power-preference-setting --strict --no-interactive` 全部通过
