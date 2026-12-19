# Design

## Context

`Tsukuyomi` 前端已合入 `cloud-e2ee-sync`（IndexedDB v18 `cloud-sync-meta`、`CloudApiClient`、`CloudSyncEngine`、`useCloudSyncStore`、`CloudSyncPanel`），后端 `Tsukuyomi-backend` 同步升级防爆破、防 Spam、Turnstile（含 `GET /v1/auth/challenge` 托管挑战页）、定时清理与自助清空/注销接口。既有约束不变：`src/services/**` 严禁导入 `src/stores/*`；不修改任何 GitHub Gist 同步行为。

## Goals / Non-Goals

**Goals:**

- 前端零知识主密码设置阶段（注册/改密/恢复）具备明确且可测试的密码强度门槛。
- Web 与 Electron 均通过标准 Cloudflare Turnstile 完成认证前人机验证，自动根据后端 `GET /v1/status` 开关决定是否渲染，兼容自托管无 Turnstile 后端。
- 提供仅作用于 Cloud Sync 的 API Key 同步开关（默认开启）与一键清除云端 API Key 能力，严格剥离 `AIModel.apiKey`、`tavilyApiKey`、`firecrawlApiKey`、`apiKeysUpdatedAt`，保留 `AIModel.customHeaders` 不变，且多设备自动收敛防止旧设备回传。
- 提供需主密码二次确认的清空云端密文库与注销云端账号 UI 入口。

**Non-Goals:**

- 不改动 GitHub Gist 同步或本地备份导出对 API Key 的处理。
- 不剥离 `AIModel.customHeaders` 中的任何键值。
- 不引入第三方密码强度库（保持零新增依赖，采用清晰可预测的内置规则）。

## Decisions

### 1. API Key Opt-out 与多设备策略收敛机制

- **本地持久化**：`CloudSyncPersistedAccount` 增加可选字段 `syncApiKeys?: boolean`（缺省按 `true` 解释，向前兼容）和 `syncApiKeysUpdatedAt?: number`（缺省 `0`）。
- **云端策略元数据**：在 `CloudSyncEngine` 序列化 `singleton:settings` 密文载荷时附带保留字段 `__cloudSyncPolicy: { syncApiKeys: boolean; updatedAt: number }`；解密还原后先剥离该字段再交给 `adapter.applySettings()`，因此不污染 `AppSettings` 结构与 Gist 同步。
- **拉取顺序保障**：`pullBootstrap` 与 `pullIncremental` 优先应用 `singleton:settings`（若同批次存在），确保远端最新 `__cloudSyncPolicy` 先更新引擎与 Store 的当前策略，再应用 `singleton:ai_models`。
- **冲突裁决规则**：比较 `updatedAt`，较大者胜出；同刻时 `syncApiKeys === false`（更隐私保守）胜出。
- **剥离与本地保护范围**：
  - `syncApiKeys === false` 时：
    - `AIModel` 上传载荷将 `apiKey` 设为 `''`（其余字段含 `customHeaders` 原样保留）；
    - `AppSettings` 上传载荷移除 `tavilyApiKey`、`firecrawlApiKey` 与 `apiKeysUpdatedAt`（防止被远端或他端误判为显式清空本地 Key）；
    - 拉取与 409 冲突合并时，同 ID 模型强制保留本地 `apiKey`（新拉取的模型 `apiKey` 为 `''`），设置保留本地 `tavilyApiKey` / `firecrawlApiKey` / `apiKeysUpdatedAt`；
    - 哈希计算统一基于当前策略净化后的视图，保证本机修改 API Key 不触发云端脏写。
- **清除云端 API Key（`purgeRemoteApiKeys`）**：
  - 将本地策略设为 `syncApiKeys = false, syncApiKeysUpdatedAt = Date.now()`；
  - 从远端读取最新的 `singleton:settings` 与 `singleton:ai_models`（若存在），解密并与本地非密钥字段安全合并（本地 API Key 全量保留）；
  - 剥离全部 API Key 并写入最新 `__cloudSyncPolicy`，通过单次 `POST /v1/vault/batch`（含最多 3 轮 409 冲突重试）原地覆盖云端密文。

### 2. Web 与 Electron 统一 Turnstile 接入

- 后端 `GET /v1/status` 返回 `turnstile: { enabled: boolean; siteKey: string | null }`。
- `CloudTurnstileWidget.vue` 根据当前运行环境选择渲染模式：
  - `http:` / `https:` 页面：动态加载 `https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit` 并显式渲染，保留 `widgetId`，提交后调用 `window.turnstile.reset(widgetId)`。
  - `file:` 协议（Electron 打包态）：渲染 `<iframe :src="${apiEndpoint}/v1/auth/challenge?action=${action}&nonce=${nonce}&theme=dark">`，通过严格校验 `event.origin === new URL(apiEndpoint).origin` 与 `nonce` 的 `postMessage` 接收一次性 Token，重置时更换 `nonce` 重载 iframe。
- 每次 `otp/send` 与表单提交各自消费一枚独立 Token 并在请求结束后立即重置。
- **两步式注册流程**：`CloudSyncAuthForm.vue` 在注册模式下拆分为两步，确保同一界面任意时刻至多只渲染一个 `CloudTurnstileWidget`（通过 `:key="activeTurnstileAction"` 在阶段切换时干净卸载旧实例并挂载新实例）：
  - 第 1 步（验证邮箱）：输入邮箱 + 单个 `action="otp_send"` Turnstile → 点击「发送验证码」，成功后自动进入第 2 步；若用户手头已有有效验证码，也支持在填写邮箱后点击「已有验证码？直接填写」直接进入第 2 步。
  - 第 2 步（设置主密码）：展示当前注册邮箱并提供「修改邮箱 / 重新发送」返回第 1 步，填写 6 位验证码、主密码、「在此设备保持解锁」与单个 `action="register"` Turnstile → 完成注册。

### 3. 主密码强度规则

- `validateMasterPassword(password)`：
  - 长度 `10..256` 字符；
  - 禁止纯空白、全相同字符、纯连续递增/递减字符及常见弱口令黑名单；
  - 长度 `< 16` 时至少包含 2 类字符（小写字母、大写字母、数字、符号或非 ASCII 字符）；长度 `>= 16` 的长口令（Passphrase）直接放行字符类限制。

### 4. 自助清空与注销流程

- 清空云端数据：客户端先用主密码派生 `authKey` 调用 `POST /v1/me/vault/clear`，成功后清空本地 `cloud-sync-meta` 中的条目游标（`item:*`）并将 `lastSyncedSeq` 归零、保留登录态与本地书库。
- 注销云端账号：客户端先用主密码派生 `authKey` 调用 `DELETE /v1/me`，成功后调用 `clearLocalSession()` 彻底清理本地云会话（本地书库完好无损）。
