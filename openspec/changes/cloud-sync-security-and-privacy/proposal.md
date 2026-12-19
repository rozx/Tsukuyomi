# Proposal

## Why

首版 `cloud-e2ee-sync` 已打通零知识云端同步，但在面向公网开放时仍存在四类安全与隐私缺口：

1. **弱密码风险**：零知识架构下服务端无法看到明文主密码，前端注册/改密/恢复尚未校验主密码最小长度与强度。
2. **自动化 Bot 滥用风险**：注册、发 OTP 验证码、登录与恢复入口缺乏人机验证（且 Electron 桌面端采用 `file://` 加载，无法直接渲染 Cloudflare Turnstile）。
3. **API Key 隐私选择权缺失**：目前 `singleton:ai_models`（`AIModel.apiKey`）与 `singleton:settings`（`tavilyApiKey` / `firecrawlApiKey`）默认入云，缺少「不同步 API Key」开关与「一键清除云端已同步 API Key」能力，且多设备间需要防止未关闭开关的旧设备将 API Key 重新传回云端。
4. **自助清理与账号注销缺失**：用户无法在设置面板主动清空云端密文库或注销云端账号释放服务端存储配额。

## What Changes

- **主密码强度校验**：新增 `src/services/cloud/cloud-password.ts`，在注册、修改主密码、Recovery Key 恢复设置新密码时强制校验最低长度与复杂度规则（登录与本地解锁保持兼容不阻断老密码）。
- **Cloudflare Turnstile 人机验证（Web + Electron 通用）**：
  - `CloudApiClient` 扩展 `getStatus()` 解析后端返回的 `turnstile` 配置（`enabled` / `siteKey`），并在 `sendOtp`、`register`、`login`、`verifyRecoveryKey`、`resetVaultWithOtp` 支持传递一次性 `turnstileToken`。
  - 新增 `src/components/settings/CloudTurnstileWidget.vue`：Web 端直接渲染官方 Turnstile Widget；Electron `file://` 环境通过后端托管页 `GET /v1/auth/challenge` 内嵌 `<iframe>` + `postMessage` 完成验证（不设任何免验证白名单后门），提交后自动重置一次性 Token。
- **Cloud Sync API Key 同步开关与远端清除（仅作用于 Cloud Sync，不动 `customHeaders`）**：
  - 在 `CloudSyncPersistedAccount` 持久化 `syncApiKeys`（默认 `true`）与 `syncApiKeysUpdatedAt`。
  - 当关闭「同步 API 密钥」时，上传路径剥离 `AIModel.apiKey` 与 `AppSettings.tavilyApiKey` / `firecrawlApiKey` / `apiKeysUpdatedAt`（保持 `AIModel.customHeaders` 原样不变），拉取与 409 冲突合并时强制保留本地 API Key 且基于剥离后视图计算哈希避免死循环标脏。
  - 在 `singleton:settings` 密文载荷中附带 Cloud 专属策略元数据 `__cloudSyncPolicy`，确保设备 A 关闭或清除后，设备 B 拉取同步时自动收敛关闭、不会将 API Key 重新回传至云端（同步前先处理 `singleton:settings` 再处理 `singleton:ai_models`）。
  - 提供 `purgeRemoteApiKeys()` 操作与 UI 二次确认按钮：自动关闭 API Key 同步开关并原地净化重写云端 `singleton:settings` 与 `singleton:ai_models`（保留模型结构与本地全部 API Key）。
- **云端数据自助清空与账号注销**：对接后端 `POST /v1/me/vault/clear` 与 `DELETE /v1/me`，在 `CloudSyncAccountView.vue` 提供需校验当前主密码的危险操作区，并补齐 `zh-CN` / `zh-TW` / `en-US` 三语词条。

## Capabilities

### New Capabilities

- `cloud-sync-security-and-privacy`: 云同步主密码强度门槛、Web/Electron 统一 Turnstile 人机校验、Cloud Sync API Key 同步开关与云端密钥清除（含多端策略收敛），以及用户自助清空云端库与注销云端账号。

### Modified Capabilities

<!-- 不改动既有 GitHub Gist 同步能力与数据结构。 -->

## Impact

- **模型与服务层**：`src/models/cloud-sync.ts`、`src/services/cloud/cloud-password.ts`、`src/services/cloud/cloud-api-client.ts`、`src/services/cloud/cloud-sync-engine.ts`、`src/services/cloud/cloud-sync-merge.ts`、`src/services/cloud/cloud-vault-meta.ts`。
- **Store 与组件**：`src/stores/cloud-sync.ts`、`src/components/settings/CloudTurnstileWidget.vue`、`src/components/settings/CloudSyncAuthForm.vue`、`src/components/settings/CloudSyncAccountView.vue`。
- **国际化**：`src/i18n/{zh-CN,zh-TW,en-US}/sync-ui.ts`。
- **测试**：`src/__tests__/cloud-password.test.ts`、`cloud-api-client.test.ts`、`cloud-sync-engine.test.ts`、`cloud-sync-store.test.ts`、`cloud-sync-panel.ui.test.ts`。
