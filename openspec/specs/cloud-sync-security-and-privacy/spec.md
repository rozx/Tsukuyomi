# cloud-sync-security-and-privacy Specification

## Purpose

为 `Tsukuyomi` 前端零知识云同步补充主密码强度门槛、Web 与 Electron 统一 Cloudflare Turnstile 人机校验、仅作用于 Cloud Sync 的 API Key 同步开关与远端密钥清除（含多端策略收敛），以及用户自助清空云端数据与注销账号能力。

## Requirements

### Requirement: 主密码设置强度校验

前端 SHALL 在注册账号、修改主密码以及 Recovery Key 恢复设置新主密码时校验主密码强度，拒绝过短或明显弱口令；登录与本地解锁既有账号时 MUST NOT 阻断历史密码。

#### Scenario: 拒绝过短或弱主密码

- **WHEN** 用户在注册、修改主密码或恢复流程中提交长度小于 10 个字符、全相同字符、简单顺序串或常见弱口令的主密码
- **THEN** 客户端 SHALL 立即抛出可读错误提示并阻止发起 KDF 派生与网络请求

#### Scenario: 放行强密码与长口令

- **WHEN** 用户提交长度 ≥ 10 且包含至少两类字符的密码，或长度 ≥ 16 的长口令（passphrase）
- **THEN** 校验 SHALL 通过并允许继续执行密钥派生与请求

### Requirement: Web 与 Electron 统一 Turnstile 人机校验

前端 SHALL 通过 `GET /v1/status` 自动探测后端是否启用 Turnstile；当启用时，在发送注册 OTP、注册、登录与 Recovery Key 恢复验证请求中附带一次性 `turnstileToken`，并在每次请求结束后重置挑战；注册表单 SHALL 采用两步式流程（第 1 步校验邮箱并发送验证码，第 2 步填写验证码与主密码完成注册），确保同一屏幕任意时刻至多渲染一个 Turnstile 组件；在 Electron `file://` 环境中 SHALL 通过后端托管的 HTTPS 挑战页完成验证，不豁免桌面端校验。

#### Scenario: 后端启用 Turnstile 时携带一次性 Token

- **WHEN** 后端 `/v1/status` 返回 `turnstile.enabled = true` 且 `siteKey` 非空，用户完成 Turnstile 挑战并点击发送验证码或提交认证表单
- **THEN** `CloudApiClient` SHALL 将 `turnstileToken` 随对应 `/v1/auth/*` 请求发送给后端，并在请求完成后重置挑战组件以避免复用已消费的 Token

#### Scenario: 注册流程分两步展示单个 Turnstile 并按阶段切换 action

- **WHEN** 后端启用 Turnstile 且用户切换到注册模式
- **THEN** 表单第 1 步 SHALL 仅展示邮箱输入框与单个 `action="otp_send"` 的 Turnstile 组件；发送验证码成功后自动进入第 2 步，展示目标邮箱与返回入口、验证码输入框、主密码输入框及单个 `action="register"` 的 Turnstile 组件，且任意时刻界面中 MUST NOT 同时出现两个 Turnstile 组件；用户返回第 1 步或使用已有验证码跳至第 2 步时，Turnstile SHALL 清理旧 Token 并切换为对应阶段的 `action`

#### Scenario: Electron 环境通过托管 iframe 获取 Token

- **WHEN** 应用运行于 `file://` 协议且后端启用了 Turnstile
- **THEN** `CloudTurnstileWidget` SHALL 加载 `${apiEndpoint}/v1/auth/challenge` iframe 并仅接受来源匹配 `apiEndpoint` 且 `nonce` 匹配的 `postMessage` Token

#### Scenario: 自托管后端未启用 Turnstile 时自动隐藏

- **WHEN** 后端 `/v1/status` 返回 `turnstile.enabled = false` 或未包含 `turnstile` 字段
- **THEN** 认证表单 SHALL 隐藏 Turnstile 区块且正常提交不带 `turnstileToken` 的请求

### Requirement: Cloud Sync API Key 同步开关与云端密钥清除

前端 SHALL 在云同步设置中提供「同步 API 密钥」开关（默认开启，仅作用于 Cloud Sync，不影响 GitHub Gist 同步）以及「清除云端 API 密钥」操作；关闭时 MUST 仅剥离 `AIModel.apiKey`、`AppSettings.tavilyApiKey`、`AppSettings.firecrawlApiKey` 与 `AppSettings.apiKeysUpdatedAt`，MUST NOT 剥离或修改 `AIModel.customHeaders`，且 MUST 保留本机全部 API Key 不被远端空值覆盖。

#### Scenario: 关闭同步 API 密钥后推送剥离且本地无损

- **WHEN** 用户关闭 Cloud Sync 的「同步 API 密钥」开关并执行推送同步
- **THEN** 上传的 `singleton:ai_models` 中各模型 `apiKey` SHALL 被置为空字符串而 `customHeaders` 与其余模型参数完整保留；上传的 `singleton:settings` SHALL 不含 `tavilyApiKey`、`firecrawlApiKey` 与 `apiKeysUpdatedAt`，且附带 `__cloudSyncPolicy = { syncApiKeys: false, updatedAt }`；本机存储的 API Key 保持原样且不引发重复标脏

#### Scenario: 拉取与冲突合并时保护本地 API Key

- **WHEN** `syncApiKeys` 为 `false` 且设备从云端拉取不含 API Key（或含其他 API Key）的 `singleton:ai_models` 与 `singleton:settings`
- **THEN** 客户端 SHALL 合并模型元数据与普通设置，同时完整保留本机同 ID 模型的 `apiKey` 以及本机的 `tavilyApiKey`、`firecrawlApiKey`、`apiKeysUpdatedAt`

#### Scenario: 一键清除云端 API 密钥与多设备防回传

- **WHEN** 已解锁用户在设备 A 点击「清除云端 API 密钥」并确认
- **THEN** 客户端 SHALL 将本机策略切换为 `syncApiKeys = false`，拉取并原地剥离远端 `singleton:settings` 与 `singleton:ai_models` 中的 API Key 后通过批量接口原子覆盖云端密文（本地 API Key 不受影响）；当设备 B 下次执行同步时 SHALL 先应用 `singleton:settings` 中的 `__cloudSyncPolicy` 自动切换为 `syncApiKeys = false`，不将设备 B 的本地 API Key 回传至云端

### Requirement: 自助清空云端数据与注销云端账号

前端 SHALL 在已解锁的云同步账户面板提供「清空云端数据」与「注销云端账号」危险操作入口，执行前 MUST 要求用户重新输入当前主密码校验身份，且绝不删除本机 IndexedDB 书库。

#### Scenario: 验证主密码后清空云端密文库

- **WHEN** 用户在确认弹窗输入正确主密码并确认清空云端数据
- **THEN** 客户端 SHALL 派生 `authKey` 调用 `POST /v1/me/vault/clear`，重置本地 `lastSyncedSeq = 0` 与条目同步状态，保持账号登录态与本地书库完整

#### Scenario: 验证主密码后注销云端账号

- **WHEN** 用户在确认弹窗输入正确主密码并确认注销云端账号
- **THEN** 客户端 SHALL 派生 `authKey` 调用 `DELETE /v1/me`，清空本地云同步会话元数据，同时保留本地书库与设置完整
