## 1. OpenSpec 与 TDD 失败测试

- [x] 1.1 在 `src/__tests__/cloud-api-client.test.ts` 编写失败测试，覆盖临期按需单飞预刷新（含并发合并与零 401）、JWT `exp`/`iat` 回退解析与非 JWT 令牌兼容、短 TTL 半衰期防循环、无刷新凭据跳过预刷新、瞬时刷新失败不登出且未过期令牌降级继续、终端 `401`/`403` 刷新失败触发会话失效、飞行中并发 401 复用新令牌不二次刷新、`changePassword` 同步刷新过期时间，以及单设备/全设备 `logout` 行为
- [x] 1.2 在 `src/__tests__/cloud-sync-store.test.ts` 编写失败测试，使用 `vi.useFakeTimers()` 覆盖 `login` / `register` / `recoverWithRecoveryKey` / `changeMasterPassword` / `onSessionRefreshed` 记录过期时间并在 14 分钟后触发 `syncNow` / `refreshAccountOverview` 时静默预刷新（业务接口 0 次 401），以及 `clearLocalSession` / `deactivateForProviderSwitch` 清空过期时间与 `logout(true)` 刷新后登出
- [x] 1.3 运行 Vitest 确认新增测试在实现前均失败

## 2. 实现临期预刷新与 Store 同步

- [x] 2.1 在 `src/services/cloud/cloud-api-client.ts` 实现 `DEFAULT_ACCESS_TOKEN_REFRESH_BUFFER_MS`、过期时间与 TTL 跟踪、安全 JWT `exp`/`iat` 解析、有效缓冲半衰期上限、`doFetch` 临期预刷新与瞬时失败降级、终端 `401`/`403` 失效判定、飞行中 401 新令牌复用、`changePassword` 令牌同步更新以及 `logout` 鉴权策略
- [x] 2.2 在 `src/stores/cloud-sync.ts` 维护 `memoryAccessTokenExpiresAt` 与 `memoryAccessTokenTtlMs`，在认证响应（请求前采样时间）、`onSessionRefreshed`、`changeMasterPassword`、`setUnlockedForTesting`、`getOrCreateCloudApiClient`、`logout`、`clearLocalSession` 与 `deactivateForProviderSwitch` 全链路贯通

## 3. 验证与核对

- [x] 3.1 运行云同步相关测试套件确认全部转绿且无回归
- [x] 3.2 运行 Prettier、ESLint、TypeScript 类型检查、i18n 检查与 Fallow 代码质量检查，确认修改文件零错误、零死代码、零复杂度回归
- [x] 3.3 运行 `openspec validate proactive-cloud-token-refresh --strict --no-interactive` 确认规格严格通过并勾选全部任务
