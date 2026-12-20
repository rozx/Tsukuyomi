# Proposal

## Why

当前后端签发的短期 Access Token 有效期为 15 分钟（`accessTokenExpiresIn = 900` 秒），但前端 [`useCloudSyncStore`](file:///home/antigravity/rozx/Tsukuyomi/src/stores/cloud-sync.ts) 仅在内存中保存 `memoryAccessToken` 字符串，完全丢弃了 `accessTokenExpiresIn`，[`CloudApiClient`](file:///home/antigravity/rozx/Tsukuyomi/src/services/cloud/cloud-api-client.ts) 也只在 `accessToken` 为空时才会预先刷新。结果每过 15 分钟后的第一批已认证请求必然先命中一次服务端 `401 TOKEN_EXPIRED`（`Access token has expired`），再被动触发 `POST /v1/auth/refresh` 并重放原请求，导致控制台频繁出现红色 401 报错、单次请求多一轮往返，并消耗无谓的后端请求次数。此外，当前 `refreshOrInvalidate()` 遇到非鉴权类瞬时错误（如 `503`/`429`）时也会误调用 `onAuthInvalidated` 清空本地会话，且单设备登出在 Access Token 过期时若携带过期 Bearer 也会在后端触发 `401 TOKEN_EXPIRED`。

## What Changes

- 在 [`CloudApiClient`](file:///home/antigravity/rozx/Tsukuyomi/src/services/cloud/cloud-api-client.ts) 中记录 Access Token 的本地过期时间戳（`accessTokenExpiresAt`）与签发 TTL（`accessTokenTtlMs`），并在所有需要认证的请求发出前执行**按需临期预刷新（Proactive Pre-Flight Refresh）**：
  - 默认提前 60 秒（`DEFAULT_ACCESS_TOKEN_REFRESH_BUFFER_MS = 60_000`，支持通过 `refreshBufferMs` 配置）进入预刷新窗口，并通过半衰期上限 `Math.min(refreshBufferMs, Math.floor(ttlMs / 2))` 防止短 TTL 令牌每次请求死循环刷新。
  - 优先基于请求发出前捕获的本地时间戳与响应返回的相对 `accessTokenExpiresIn` 计算过期时间，规避客户端与服务端时钟偏移与网络延迟影响；未显式传入 `accessTokenExpiresAt` 时尝试安全解析标准 JWT 的 `exp`/`iat` 声明，非 JWT 不透明字符串则安全降级回被动 `401` 刷新。
  - 与并发请求复用同一单飞 `refreshSessionSingleFlight()` Promise，在临期并发请求下零 `401` 且仅触发一次 `POST /v1/auth/refresh`。
  - 区分终端鉴权错误（`401` / `403`）与瞬时错误（`5xx` / `429` / 网络错误）：仅终端鉴权错误触发 `onAuthInvalidated` 清理本地会话；若预刷新期间遇瞬时错误且当前 Access Token 仍未真正过期，保留本地会话并回退使用当前令牌完成请求。
  - 保留既有被动 `401 TOKEN_EXPIRED` 单飞重试兜底（应对系统休眠/唤醒、时钟跳变、服务端提前吊销或无过期信息令牌），并在并发飞行中请求收到过期 401 时若令牌已被同行请求刷新则直接复用新令牌重放，避免重复轮换 Refresh Token。
  - 优化 `logout()`：单设备登出且已具备 `refreshToken` 或 Cookie 凭据时，若 Access Token 缺失或已临期则不附带 `Authorization` 头也不触发多余刷新；全设备登出（`all: true`）在 Access Token 缺失或临期时先单飞刷新获取有效 Bearer 后再登出。
- 在 [`useCloudSyncStore`](file:///home/antigravity/rozx/Tsukuyomi/src/stores/cloud-sync.ts) 中同步维护 `memoryAccessTokenExpiresAt` 与 `memoryAccessTokenTtlMs`，在 `register`、`login`、`recoverWithRecoveryKey`、`changeMasterPassword` 与 `onSessionRefreshed` 路径统一记录（请求发起前采样时间戳），在 `clearLocalSession` 与 `deactivateForProviderSwitch` 中同步清空，并透传至 `CloudApiClient` 与 `logout` 临时客户端。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `cloud-e2ee-sync`: 升级 Access Token 会话刷新策略，由纯被动 `401` 刷新演进为「临期按需单飞预刷新 + 被动 `401 TOKEN_EXPIRED` 兜底」，并细化瞬时刷新失败保护与登出令牌处理。

## Impact

- 前端：`src/services/cloud/cloud-api-client.ts`、`src/stores/cloud-sync.ts`
- 测试：`src/__tests__/cloud-api-client.test.ts`、`src/__tests__/cloud-sync-store.test.ts`
- 后端：无接口或行为变更（沿用既有 `accessTokenExpiresIn`、`POST /v1/auth/refresh` 与 `POST /v1/auth/logout` 契约）
