# Design

## Context

详见 `proposal.md`。后端 `Tsukuyomi-backend` 签发的 Access Token 生命周期固定为 `900s`（15 分钟），且在 `/v1/auth/register`、`/v1/auth/login`、`/v1/auth/refresh`、`/v1/auth/recovery/complete` 与 `/v1/auth/password/change` 响应中均返回 `accessTokenExpiresIn`（秒）。

同时需注意后端架构约束：
- 后端运行在 Cloudflare Workers Free + D1 上，每次 `POST /v1/auth/refresh` 都会在 D1 执行 Refresh Token 轮换写入并触发复用检测（`TOKEN_REUSE_DETECTED`）。
- 用户可能长时间挂着标签页不操作；若使用后台 `setInterval` / `setTimeout` 每 14 分钟主动轮询刷新，会在闲置期间白白消耗 D1 写额度、遇到笔记本休眠仍可能漂移，且在多标签页场景下更容易引发 Refresh Token 并发轮换冲突。

## Goals / Non-Goals

**Goals:**

- 在任意已认证业务请求发出前，若当前 Access Token 缺失或已进入临期窗口（默认距过期不足 60 秒）或已过期，先经由单飞 `POST /v1/auth/refresh` 换取新令牌，再发送业务请求，消除常规使用场景下的 `401 TOKEN_EXPIRED`。
- 保持单飞并发合并：多个并发业务请求同时进入临期窗口时只发出一次 `/v1/auth/refresh`。
- 避免短 TTL 刷新死循环与客户端-服务端时钟偏移问题。
- 避免刷新接口遇瞬时故障（`5xx` / `429` / 网络中断）误清本地会话，且在原 Access Token 仍未真正过期时允许本次请求降级继续。
- 保留被动 `401 TOKEN_EXPIRED` 重试兜底，并避免飞行中并发请求在令牌已被同行请求刷新后二次轮换 Refresh Token。
- 修复单设备登出携带过期 Bearer 报 401、以及全设备登出在无有效 Access Token 时无法通过认证的问题。

**Non-Goals:**

- 不引入后台空闲定时刷新（`setInterval` / `setTimeout`），不在无请求时主动消耗后端 D1 轮换写入配额。
- 不将短期 Access Token 持久化到 IndexedDB 或 localStorage（继续仅驻留内存）。
- 不修改后端任何接口、TTL 或 JWT 格式。

## Decisions

### 1. 采用「按需临期预刷新（Pre-Flight）」而非后台定时器

在 `CloudApiClient.doFetch` 发起 `auth: true` 请求之前检查令牌是否即将过期。原因：
1. 闲置标签页零网络请求、零 D1 写入；
2. 用户处于活跃阅读/翻译或定时自动同步周期时，下一次真实请求自然在 60 秒缓冲窗口内完成静默续期，体验与后台定时续期完全一致，同时零 `401` 噪音；
3. 电脑休眠唤醒后，醒来第一笔请求在发往业务接口前就会发现 `Date.now() >= accessTokenExpiresAt` 并直接预刷新，彻底避免唤醒后首批请求撞 `401`。

### 2. 过期时间计算与短 TTL 防护

- **优先相对时长 + 请求前采样**：发起 `register` / `login` / `completeRecovery` / `refresh` / `changePassword` 前记录 `startedAt = Date.now()`，收到 `accessTokenExpiresIn` 后计算：
  - `ttlMs = Math.max(0, accessTokenExpiresIn * 1000)`
  - `expiresAt = startedAt + ttlMs`
  使用请求发出前的本地时钟而非响应到达后的时钟，既不受客户端与服务端绝对时间偏差影响，又自然扣除了网络往返耗时（偏保守、更安全）。
- **JWT `exp` 回退解析**：仅当构造 `CloudApiClient` 传入了 `accessToken` 但未提供 `accessTokenExpiresAt` 时，尝试解析标准三段式 Base64URL JWT 载荷中的数值型 `exp`（及可选 `iat` 用于推导 `ttlMs = (exp - iat) * 1000`）。非 JWT 不透明字符串（如历史单测中的 `'expired-access-token'`）解析返回 `null`，保持 `accessTokenExpiresAt = null`，自动退回既有被动 `401` 行为，完全向后兼容。
- **有效缓冲窗口**：
  `effectiveBufferMs = accessTokenTtlMs !== null ? Math.min(refreshBufferMs, Math.floor(accessTokenTtlMs / 2)) : refreshBufferMs`
  - 正常 900s 令牌 + 默认 60s 缓冲：`effectiveBufferMs = 60_000`（约第 14 分钟起预刷新）。
  - 异常短 TTL（如测试或未来策略返回 30s）：`effectiveBufferMs = 15_000`（半衰期），绝不会在刚刷完的下一毫秒立即再次刷新。
  - 若调用方仅显式传入剩余过期时间 `accessTokenExpiresAt` 而未传 `accessTokenTtlMs`，则直接使用 `refreshBufferMs`。

### 3. 瞬时故障保护与终端鉴权错误区分

- 在 `CloudApiClient` 中明确 `isTerminalRefreshError(err)`：仅 `err instanceof CloudApiError && (err.status === 401 || err.status === 403)` 视为会话不可恢复错误，调用 `onAuthInvalidated(err)` 清空本地登录态（对应后端 `UNAUTHORIZED` / `TOKEN_EXPIRED` / `TOKEN_REUSE_DETECTED` / 账号封禁 `403 FORBIDDEN`）。
- 网络抖动、`429` 限流、`5xx`（含维护窗口 `503`）不再误清用户本地会话。
- 若预刷新因非终端瞬时错误失败，且调用信号未中止、当前仍持有 `accessToken` 且 `Date.now() < accessTokenExpiresAt`（仍未真正过期），则吞掉本次预刷新异常并继续用当前有效令牌发出业务请求；若已真正过期或本身无令牌，则向上抛出该瞬时错误。

### 4. 被动 `401 TOKEN_EXPIRED` 兜底与飞行中并发防重刷

保留 `doFetch` 收到 `401 TOKEN_EXPIRED` 后的自动刷新重放逻辑作为最终兜底。在发起 `fetchImpl` 前记录 `sentAccessToken = this.accessToken`：若收到 `401 TOKEN_EXPIRED` 时发现 `this.accessToken` 已更新为不同值且未临期（说明同客户端另一笔并发请求在飞行期间已完成刷新），则无需再次调用 `/v1/auth/refresh`，直接携带最新令牌执行一次重放。

### 5. `logout()` 的令牌策略

对照后端 `POST /v1/auth/logout` 行为（`Tsukuyomi-backend/src/routes/auth.ts`）：
- 单设备登出（`!payload.all`）且已提供 `payload.refreshToken` 或启用 `useCookie`：后端仅凭 Refresh Token / Cookie 即可吊销当前会话，而若附带过期 `Authorization: Bearer` 反而会因 `verifyAccessToken` 报 `401 TOKEN_EXPIRED`。因此仅当 `this.accessToken && !this.isAccessTokenExpiringSoon()` 时附带 `auth: true`；若缺失或临期则设 `auth: false`，避免登出前浪费一次令牌轮换或触发 401。
- 全设备登出（`payload.all === true`）：后端强制要求有效 Bearer Token 以解析 `userId`。因此设 `auth: Boolean(this.accessToken || this.refreshToken || this.useCookie)`，在 Access Token 缺失（例如刷新页面后未做过同步）或临期时先经预刷新换取有效 Bearer，再安全吊销全部设备会话。

### 6. Store 与 API Client 的双向同步

在 `src/stores/cloud-sync.ts` 中新增 `memoryAccessTokenExpiresAt` 与 `memoryAccessTokenTtlMs`，并在：
- `register` / `login` / `recoverWithRecoveryKey` -> `applyAuthSession(..., issuedAtMs)`
- `changeMasterPassword`（更新令牌与过期时间后再 `resetSharedClient()`）
- `CloudApiClient.onSessionRefreshed(session, meta)`（接收客户端基于 `startedAt` 算好的精确 `accessTokenExpiresAt` 与 `accessTokenTtlMs`）
- `setUnlockedForTesting(vaultKey, accessToken?, accessTokenExpiresAt?)`（保持向后兼容的可选第三参数）
- `clearLocalSession` / `deactivateForProviderSwitch`（统一清空）
- `getOrCreateCloudApiClient` / `logout` 临时客户端（透传过期时间与 TTL）

## Risks / Trade-offs

- **[Risk] 用户极少见地在单次刷新前遭遇系统时间回拨（时钟跳慢）** → 本地判断以为尚未临期，业务请求仍会触发服务端 `401 TOKEN_EXPIRED`，由保留的被动单飞重试兜底无缝恢复。
- **[Risk] 用户极少见地将系统时间调快** → 本地提前认为已临期并多触发一次 `POST /v1/auth/refresh`，刷新完成后基于新时钟重算 `expiresAt`，后续恢复正常，无数据安全或循环风险。
- **[Risk] 浏览器多标签页同时打开同一账号并几乎同时进入 60 秒临期窗口** → 仍依赖现有多标签页并发模型（跨标签页协调非本次范围）；相比后台定时轮询同时在整点齐发刷新，按需预刷新仅在实际产生用户交互或各自异步同步时机触发，冲突概率反而更低。
