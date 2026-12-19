# Tasks

## 1. 数据模型与 IndexedDB v18 持久化

- [x] 1.1 新增 `src/models/cloud-sync.ts` 定义账号元数据、加密信封、密文键、同步游标与配额/熔断类型，并在 `src/utils/indexed-db.ts` 增量升级至 v18 新增 `cloud-sync-meta` 仓库（不改动既有 store）；通过 `bun run type-check` 验证类型与迁移定义无误
- [x] 1.2 实现 `src/services/cloud/cloud-vault-meta.ts` 管理 IndexedDB `cloud-sync-meta` 读写（账号配置、单条 version/seq/etag/dirty 状态与清空），并编写单元测试验证读写与隔离重置通过 `bunx vitest run cloud-vault-meta`

## 2. 客户端零知识密码学原语（TDD）

- [x] 2.1 先编写失败测试 `src/__tests__/cloud-crypto.test.ts`，覆盖 PBKDF2-SHA256 派生、HKDF `authKey`/`wrappingKey` 域分离、256-bit DEK 包裹解包、Recovery Key 生成/容错解析、以及 `AES-256-GCM(gzip(json))` 含 AAD 篡改拒绝；实现 `src/services/cloud/cloud-crypto.ts` 使测试全部转绿

## 3. 后端 HTTP 客户端（TDD）

- [x] 3.1 先编写失败测试 `src/__tests__/cloud-api-client.test.ts`，覆盖 `/v1/auth/*`、`/v1/me/*`、`/v1/vault/*`、`If-None-Match` 304、`409 CONFLICT`、`507` 熔断/配额错误码与并发 `401 TOKEN_EXPIRED` 单飞自动刷新；实现 `src/services/cloud/cloud-api-client.ts` 使测试全部转绿

## 4. Cloud-Backed Local-First 同步引擎（TDD）

- [x] 4.1 先编写失败测试 `src/__tests__/cloud-sync-engine.test.ts`，覆盖冷启动 `bootstrap`（不拉章节正文）、单调 `changes?since` 增量同步与章节缓存失效、`resetRequired` 回退、按章按需懒加载与 `304`、按书拉取记忆并保留本地 `embeddings`、分批 `POST /v1/vault/batch`（≤ 50 条）推送、`409` 冲突解密合并重试、整书级联删除与 `507` 熔断保留脏队列；实现 `src/services/cloud/cloud-sync-engine.ts`（零 Pinia 依赖）使测试全部转绿

## 5. Pinia Store 与设置页云同步 UI（TDD + 三语 i18n）

- [x] 5.1 先编写失败测试 `src/__tests__/cloud-sync-store.test.ts`，覆盖注册（返回一次性 Recovery Key 且不落盘明文 `vaultKey`）、登录/锁定/本地解锁、改主密码不触碰密文库、Recovery Key 恢复、手动同步与 `507` 熔断状态更新；实现 `src/stores/cloud-sync.ts` 使测试全部转绿
- [x] 5.2 在 `src/i18n/{zh-CN,zh-TW,en-US}/sync-ui.ts` 补齐云同步三语词条，创建 `src/components/settings/CloudSyncPanel.vue` 并挂载到 `src/components/settings/SyncSettingsTab.vue`（与既有 GitHub Gist 共存），编写 `src/__tests__/cloud-sync-panel.ui.test.ts` 验证未登录/锁定/已解锁/熔断 UI 状态并通过 `bun run check:i18n`

## 6. 整体验证

- [x] 6.1 运行 `npx @fission-ai/openspec validate cloud-e2ee-sync --strict --no-interactive`、`bun run lint`、`bun run type-check`、`bun run quality-check` 与新增/相关测试，确认全部通过且无既有回归

## 7. N 选 1 同步方式互斥、固定官方后端与顶栏/自动同步联动（TDD）

- [x] 7.1 移除前端自定义后端 API 地址配置（`CloudSyncAuthForm`、`useCloudSyncStore`、`CloudSyncPersistedAccount` 与三语文案），固定对接 `DEFAULT_CLOUD_API_ENDPOINT` 并补充测试验证表单不再渲染地址输入框
- [x] 7.2 在 `models/sync.ts`、`models/settings.ts`、`utils/sync-strip.ts`、`stores/settings.ts`、`stores/cloud-sync.ts` 与 `composables/useSyncProvider.ts` 实现设备本地 `syncProvider`（`none` / `cloud` / `gist`）与安全互斥切换（保留凭证、Cloud 切走时锁定并快照 `incomplete:*`），先写失败单测再实现转绿
- [x] 7.3 将 `useAutoSync`、`useSyncPendingChanges` / `useSyncComputations` / `useSyncStatusDisplay`、`useMainLayoutShell`、`SyncStatusBody` 与三端顶栏（`AppHeader` / `TabletSysBar` / `MobileSysBar`）接入 `activeProvider` 联动（含 Cloud 锁定态、快捷解锁、云自动同步与跳转 `/settings?tab=sync`），先写失败测试再实现转绿
- [x] 7.4 重构 `SyncSettingsTab.vue` 为三选一同步方式卡片选择器并移除 Gist 冗余启用开关，同步更新 `CloudSyncAccountView.vue` 自动同步设置与 `zh-CN` / `zh-TW` / `en-US` 三语词条，补齐 UI 测试
- [x] 7.5 运行 OpenSpec 严格校验、`bun run check:i18n`、`bun run lint`、`bun run type-check`、`bun run quality-check` 与相关测试套件，确认全部通过

## 8. 在此设备保持解锁（Electron safeStorage + Web 不可导出 CryptoKey，TDD）

- [x] 8.1 新增 Electron `src-electron/safe-storage-ipc.ts`、preload `cloudVaultKey` 桥接、`electron-main.ts` 注册与 `src/types/electron.d.ts` 类型（严格 `trustedDesktopSender` + 32 字节密钥校验 + 排除 Linux `basic_text` 回退），先在 `src/__tests__/electron-security.test.ts` 补失败测试再实现转绿
- [x] 8.2 扩展 `cloud-crypto.ts`（`CloudVaultKey = Uint8Array | CryptoKey` 与 `importNonExtractableVaultKey`）、`models/cloud-sync.ts`（`CloudDeviceUnlockRecord` 与 `rememberDeviceUnlock`）、`cloud-vault-meta.ts`（`clearSessionAndItems` 同步清理 `device-unlock`）、`cloud-sync-engine.ts` 与新服务 `src/services/cloud/cloud-device-key.ts`（Electron `safeStorage` 优先、Web/降级使用不可导出 `CryptoKey`、串行写队列防竞态），先写 `src/__tests__/cloud-device-key.test.ts` 失败测试再实现转绿
- [x] 8.3 改造 `src/stores/cloud-sync.ts`：`initialize()` 自动恢复本机解锁态（含并发去重与 `sessionGeneration` 防过期覆盖）、登录/注册/恢复/本地解锁自动保存受保护密钥、新增 `setRememberDeviceUnlock`、`changeMasterPassword` 改用当前主密码解包 `wrappedVaultKey`、主动锁定/切换离开/登出立即清除 `device-unlock`，先写失败单测再实现转绿
- [x] 8.4 在 `CloudSyncAuthForm.vue`、`CloudSyncPanel.vue`、`CloudSyncAccountView.vue` 新增默认开启的「在此设备保持解锁」开关并补齐 `zh-CN` / `zh-TW` / `en-US` 三语词条，更新 UI 测试并通过 OpenSpec 严格校验、`check:i18n`、ESLint、`vue-tsc`、Fallow 与相关测试套件

## 9. 重连冷启动批量对账、批量 409 多冲突收敛与拉取游标检查点（TDD）

- [x] 9.1 后端（`Tsukuyomi-backend`）改造 `POST /v1/vault/batch` 在 `409 CONFLICT` 时按 3.2 MB 内联预算返回全量 `conflicts` 数组（保留单数 `conflict` 向后兼容），并新增只读 `POST /v1/vault/batch-get` 接口（同步覆盖 DO SQLite、外置 BLOB 水合与 `RemoteHttpVaultStore`），补齐 `test/vault.test.ts` 与 `test/storage.test.ts` 测试并通过 `pnpm test && pnpm run type-check`
- [x] 9.2 前端扩展 `CloudApiClient`（`listBookChapters`、`batchGetItems` 含 404 回退、解析 `conflicts` 数组）与 `CloudSyncEngine`（`bootstrap` 后推云前按书只读对账未追踪本地记忆与章节、`applyRemoteMemory`/`applyRemoteChapter` 跳过等价写盘、单轮收敛全量 `conflicts` 并跳过与远端等价的条目与已删远端删除操作、双向同步 `onPullCompleted` 即时落盘 `lastSyncedSeq`），并在 `CloudSyncAccountView.vue` / `CloudSyncStatusContent.vue` 展示 `lastError` 告警
- [x] 9.3 补齐 `cloud-api-client.test.ts`、`cloud-sync-engine.test.ts`、`cloud-sync-store.test.ts` 回归测试，运行 OpenSpec 严格校验、ESLint、`vue-tsc`、Fallow 与相关测试套件确认全部通过


