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
