## MODIFIED Requirements

### Requirement: 零知识账号注册、登录、会话刷新与恢复

前端 API 客户端与云同步 Store SHALL 对接 `Tsukuyomi-backend` 的 `/v1/auth/*` 与 `/v1/me/*` 接口，支持邮箱 OTP 注册、登录、Access Token 临期按需单飞预刷新与过期兜底重试、本地解锁/锁定、修改主密码（仅重包 DEK）与 Recovery Key 无损恢复。

#### Scenario: 注册强制生成并展示 Recovery Key

- **WHEN** 用户在设置面板完成邮箱验证码注册
- **THEN** 客户端在本地生成随机 256-bit `vaultKey` 与 Recovery Key，向服务端仅提交 `authKey`、`wrappedVaultKey`、`recoveryAuthKey` 与 `recoveryWrappedVaultKey`，并在 UI 显式提示用户妥善保存 Recovery Key

#### Scenario: 登录与解包 DEK

- **WHEN** 用户输入邮箱与主密码执行登录
- **THEN** 客户端先请求 `POST /v1/auth/kdf-params` 获取盐与参数，本地派生 `authKey` 与 `wrappingKey`，调用 `POST /v1/auth/login` 后使用 `wrappingKey` 解包 `wrappedVaultKey` 驻留内存，记录 Access Token 及其基于相对 `accessTokenExpiresIn` 计算的过期时间，并持久化非敏感会话元数据（不含主密码与明文 `vaultKey`）

#### Scenario: Access Token 临期按需单飞预刷新

- **WHEN** 已认证请求准备发出且当前存在可用刷新凭据（`refreshToken` 或 `useCookie`），但内存 Access Token 缺失、已过期或剩余有效期进入预刷新缓冲窗口（默认提前 60 秒，并受签发 TTL 半衰期上限约束以避免短 TTL 死循环）
- **THEN** API 客户端 SHALL 在发出业务请求前将并发请求合并为单次 `POST /v1/auth/refresh` 刷新令牌并更新内存令牌与过期时间，再携带新令牌发出业务请求，整个过程业务接口 MUST NOT 触发 `401 TOKEN_EXPIRED`；若未显式提供过期时间戳且 Access Token 为标准 JWT，客户端 SHALL 回退解析其 `exp`（及可选 `iat`）声明用于临期判断

#### Scenario: Access Token 过期单飞自动刷新

- **WHEN** 并发密文请求绕过临期预判（如无过期信息的令牌、时钟回拨或令牌提前失效）而收到服务端 `401 TOKEN_EXPIRED`
- **THEN** API 客户端 SHALL 合并为单次 `POST /v1/auth/refresh` 请求刷新令牌并自动重放原请求（若飞行中令牌已被同行并发请求刷新为新令牌且未临期，则直接携带新令牌重放而不再重复调用刷新接口）；若刷新接口返回终端鉴权失败（`401` 如 `TOKEN_REUSE_DETECTED`/`TOKEN_REVOKED`/`TOKEN_EXPIRED` 或 `403`）则清空本地活跃会话并通知用户重新登录

#### Scenario: 临期预刷新遭遇瞬时故障时保留会话并降级继续

- **WHEN** 临期预刷新期间 `POST /v1/auth/refresh` 因网络异常、`429` 或 `5xx` 等非终端鉴权错误失败
- **THEN** API 客户端 MUST NOT 触发 `onAuthInvalidated` 清空本地会话；若当前 Access Token 尚未真正到达过期时刻且请求未被中止，客户端 SHALL 回退使用当前仍有效的 Access Token 发出本次业务请求；若令牌已真正过期或本就缺失，则保留本地会话并将该瞬时错误向上抛出

#### Scenario: 登出请求按范围避免多余刷新或过期 Bearer 401

- **WHEN** 客户端执行单设备登出（`all` 为 `false`）且已具备 `refreshToken` 或 Cookie 凭据，但 Access Token 缺失或已进入临期窗口
- **THEN** 客户端 SHALL 不发起前置 `/v1/auth/refresh` 也不附带即将过期/已过期的 `Authorization` 请求头，直接提交登出请求由服务端凭刷新凭据吊销会话；当执行全设备登出（`all: true`）且具备刷新凭据时，客户端 SHALL 在 Access Token 缺失或临期时先预刷新获取有效 Bearer 再提交登出

#### Scenario: 修改主密码不重加密密文库

- **WHEN** 已解锁用户执行修改主密码（无论当前会话是通过主密码解包还是本机自动恢复解锁）
- **THEN** 客户端使用用户输入的当前主密码派生原 `authKey` 与 `wrappingKey` 解包 `wrappedVaultKey` 还原原始 DEK，再使用新主密码派生新 `authKey` 与 `wrappingKey` 重包该 DEK，调用 `POST /v1/auth/password/change`，同步更新内存 Access Token 及其过期时间，不重传或重写任何密文库条目

#### Scenario: Recovery Key 无损恢复主密码

- **WHEN** 用户使用邮箱 + Recovery Key 执行恢复并设置新主密码
- **THEN** 客户端依次调用 `POST /v1/auth/recovery/verify` 获取 `recoveryWrappedVaultKey`、本地解包原 `vaultKey`、用新主密码重包并调用 `POST /v1/auth/recovery/complete`，恢复后同步记录新会话 Access Token 过期时间且原有密文库全部可读
