# Tasks

## 1. 主密码强度校验（TDD）

- [x] 1.1 先编写失败测试 `src/__tests__/cloud-password.test.ts` 覆盖最小长度、弱口令黑名单、字符类要求、长口令放行，随后实现 `src/services/cloud/cloud-password.ts` 并接入 `useCloudSyncStore`（注册、改密、恢复）使测试转绿

## 2. Cloud API 客户端扩展（TDD）

- [x] 2.1 在 `src/__tests__/cloud-api-client.test.ts` 新增失败测试覆盖 `getStatus()` 解析 `turnstile` 配置、认证请求透传 `turnstileToken`、`clearRemoteVault()`（`POST /v1/me/vault/clear`）与 `deleteAccount()`（`DELETE /v1/me`）；更新 `src/models/cloud-sync.ts` 与 `src/services/cloud/cloud-api-client.ts` 使测试转绿

## 3. Cloud Sync API Key 同步开关与云端清除（TDD）

- [x] 3.1 在 `src/__tests__/cloud-sync-api-keys.test.ts` 新增失败测试覆盖：关闭 `syncApiKeys` 推云剥离 `AIModel.apiKey` / `tavilyApiKey` / `firecrawlApiKey` / `apiKeysUpdatedAt`（保留 `customHeaders`）、拉取与 409 冲突保护本地 API Key、无无限标脏、多设备通过 `__cloudSyncPolicy` 自动收敛不回传、`purgeRemoteApiKeys()` 原地净化覆盖远端密文；实现 `src/services/cloud/cloud-sync-engine.ts` 与 `cloud-sync-merge.ts` 改动使测试转绿
- [x] 3.2 在 `src/__tests__/cloud-sync-store.test.ts` 新增失败测试覆盖：`setSyncApiKeys`、`purgeRemoteApiKeys`、`clearRemoteVault`、`deleteAccount`、主密码强度拦截与 `turnstileToken` 透传；更新 `src/stores/cloud-sync.ts` 使测试转绿

## 4. Turnstile 组件、账号危险区 UI 与三语 i18n

- [x] 4.1 创建 `src/components/settings/CloudTurnstileWidget.vue`（支持 Web 显式渲染与 Electron `file://` 托管 iframe `postMessage` 验证与单次重置），接入 `CloudSyncAuthForm.vue`
- [x] 4.2 更新 `src/components/settings/CloudSyncAccountView.vue` 增加「同步 API 密钥」开关、「清除云端 API 密钥」二次确认操作、「清空云端数据」与「注销云端账号」主密码校验面板，同步补齐 `src/i18n/{zh-CN,zh-TW,en-US}/sync-ui.ts` 三语词条
- [x] 4.3 在 `src/__tests__/cloud-sync-panel.ui.test.ts` 新增 UI 测试覆盖 API Key 开关、远端清除按钮、Turnstile 展示/隐藏（含 Electron iframe `postMessage` 校验）与自助清理确认流程，并通过 `bun run check:i18n`
- [x] 4.4 将 `CloudSyncAuthForm.vue` 注册模式重构为两步式流程（第 1 步发送验证码 `action="otp_send"`，第 2 步填写验证码与主密码 `action="register"`，支持返回修改邮箱/重发与已有验证码直达第 2 步），确保任意时刻仅渲染单个 Turnstile 组件；同步更新 `src/i18n/{zh-CN,zh-TW,en-US}/sync-ui.ts` 三语词条，并在 `src/__tests__/cloud-sync-panel.ui.test.ts` 先编写失败测试覆盖完整两步注册流转

## 5. 全量验证

- [x] 5.1 运行 `npx @fission-ai/openspec validate cloud-sync-security-and-privacy --strict --no-interactive`、`bun run lint`、`bun run type-check`、`bun run quality-check` 与全量 Vitest 测试确认通过
- [x] 5.2 两步注册改动完成后重新运行 OpenSpec 严格校验、`bun run lint`、`bun run type-check`、`bun run quality-check` 与相关 Vitest 测试套件确认全部通过
