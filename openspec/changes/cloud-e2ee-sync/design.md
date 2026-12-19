# Design

## Context

`Tsukuyomi-backend` 已提供严格 \$0 无绑卡的零知识 E2EE 后端（`api.tsukuyomi.rozx.moe`，Cloudflare Workers Free + D1 + SQLite Durable Objects + 双层可插拔存储抽象）。前端当前仅实现基于 GitHub Gist 的 `GistSyncService` 与 `useSyncExecutor`，通过 `src/utils/sync-strip.ts` 与 `src/services/sync-data-service.ts` 维护本地字段剥离与数据合并，章节正文通过 `src/services/chapter-content-service.ts` 独立存放在 IndexedDB `chapter-contents`（当前 `DB_VERSION = 17`）。

项目 ESLint 强制约束：`src/services/**/*.ts`（除 `agent-base` 与历史例外）禁止直接导入 `src/stores/*`。因此新云同步体系必须清晰分层：`models/`（纯类型）→ `services/cloud/`（纯加密、HTTP、IndexedDB 同步元数据、同步引擎，零 Pinia 依赖）→ `stores/cloud-sync.ts`（Pinia 状态、内存 `vaultKey` 持有、协调既有 stores 与服务）→ `components/settings/CloudSyncPanel.vue`。

动机详见 `proposal.md`，完整行为约束详见 `specs/cloud-e2ee-sync/spec.md`。

## Goals / Non-Goals

**Goals:**

- 100% 匹配 `Tsukuyomi-backend` `/v1/*` 协议与零知识密码学契约，客户端默认原生 WebCrypto `PBKDF2-SHA256 (600,000)` + `HKDF-SHA256` + `AES-256-GCM(gzip(json))`，零额外 WASM 体积。
- 实现真正的 Cloud-Backed Local-First：冷启动仅拉单件配置与书籍元数据；增量拉取只读轻量 `changes` 游标并按需懒加载单章；批量上传使用 `POST /v1/vault/batch` 控制 DO 请求次数。
- 与既有 GitHub Gist 同步完全并行、互不干扰，不改动任何既有 Gist 行为或测试。
- 所有 `services/cloud/` 与 `stores/cloud-sync.ts` 核心逻辑通过 TDD 单元与 UI 测试覆盖。

**Non-Goals:**

- 不在本变更中替换或废弃 GitHub Gist 同步。
- 不在本变更中引入 Argon2id WASM 依赖（仅保留 `kdfAlg: 'pbkdf2-sha256' | 'argon2id'` 协议接口与清晰错误提示，后续按需扩展）。
- 不在本变更中改造阅读器自动后台静默写入钩子（本阶段提供显式同步、按章按需拉取 API 与完整设置面板入口，后续可在阅读器/保存链路按需挂接自动同步）。

## Decisions

### 1. 密码学信封格式与零知识内存边界

- **选择**：WebCrypto 原生 `PBKDF2-SHA256 (600,000)` + `HKDF-SHA256`（`info = "tsukuyomi-auth-v1"` / `"tsukuyomi-wrap-v1"`，Recovery Key 对应 `"tsukuyomi-recovery-auth-v1"` / `"tsukuyomi-recovery-wrap-v1"`）+ `fflate.gzipSync` + `AES-256-GCM`（12B 随机 IV + 密文 + 16B Tag，AAD = `${userId}:${key}:v${cipherVersion}`）。
- **密文二进制布局**：`[12B IV][AES-GCM ciphertext + 16B tag]` 经 Base64 编码上传。`wrappedVaultKey` / `recoveryWrappedVaultKey` 同样采用 `[12B IV][AES-GCM(32B raw vaultKey)]` Base64。
- **内存边界**：解包后的 `vaultKey` 仅保存在 `useCloudSyncStore` 内存作用域中（锁定/登出/刷新页面立即释放）；IndexedDB `cloud-sync-meta` 仅存非敏感元数据（`email`、`userId`、`apiEndpoint`、`lastSyncedSeq`、`vaultCrypto` 密文包与 `refreshToken` 供 Electron / 非 Cookie 模式使用）。
- **备选方案**：在 IndexedDB 中持久化 `CryptoKey(extractable: false)` 可实现刷新免输主密码，但会弱化共享设备上的零知识物理隔离；本阶段优先严格零知识（刷新需主密码本地解锁，离线亦可用本地缓存的 `wrappedVaultKey` 秒解）。

### 2. IndexedDB v18 增量新增 `cloud-sync-meta` 仓库

- **选择**：在 `src/utils/indexed-db.ts` 将 `DB_VERSION` 从 `17` 升级为 `18`，仅新增单张 `cloud-sync-meta` store（`keyPath: 'key'`），存放两类记录：
  - `key = 'account'`：`CloudSyncPersistedAccount`（`apiEndpoint`、`email`、`userId`、`enabled`、`useCookie`、`refreshToken`、`lastSyncedSeq`、`lastSyncTime`、`vaultCrypto`、`planId`、`quotaBytes`、`storageUsedBytes`、`storageDriver`）
  - `key = 'item:<vaultKey>'`：`CloudVaultItemState`（`vaultKey`、`version`、`seq`、`etag`、`localHash`、`remoteNeedsFetch`、`dirty`、`deletedLocally`、`updatedAt`）
- **原因**：增量建 store 不重写任何既有书籍/章节数据，升级耗时 < 5 ms，且与现有 `sync-configs`（Gist 专用）彻底解耦。

### 3. 服务层零 Pinia 依赖的同步引擎设计

- **选择**：`CloudSyncEngine`（位于 `src/services/cloud/cloud-sync-engine.ts`）通过注入 `CloudLocalDataAdapter` 接口读写书籍、章节、记忆、AI 模型、封面历史与设置（复用 `stripAppSettingsLocalFields`、`stripNovelLocalFields`、`normalizeMemoriesForSync`、`sortAIModelsById`、`sortCoversById`）。在 `src/stores/cloud-sync.ts` 中将 Pinia stores（`useBooksStore`、`useAIModelsStore`、`useCoverHistoryStore`、`useSettingsStore`）与 `ChapterContentService`、`MemoryService` 组装为 adapter 传入引擎。
- **原因**：完全满足 `eslint.config.js` 禁止 `src/services/**` 导入 `src/stores/*` 的静态约束，同时让同步引擎在纯 `unit` Vitest 环境下可以零 Vue/Pinia 开销直接单测所有边界分支（409 冲突、507 熔断、304 ETag、resetRequired）。

### 4. Web 与 Electron 令牌传输兼容

- **选择**：Web 端同源站（`tsukuyomi.rozx.moe` → `api.tsukuyomi.rozx.moe`）默认可选 `useCookie: true`（`credentials: 'include'`），Electron / 本地开发跨域场景默认 `useCookie: false`（`refreshToken` 走 JSON body 并存入本机 `cloud-sync-meta`）。Access Token 仅驻留内存，遇 `401 TOKEN_EXPIRED` 时在 `CloudApiClient` 内部通过单飞 Promise 自动刷新并重放一次请求。

## Risks / Trade-offs

- **PBKDF2 600k 在低端移动设备耗时约 300–600 ms** → 仅在登录、注册、解锁、改密等低频交互触发一次，并在按钮上显示明确 loading 状态；常规同步读写全程复用内存 `vaultKey`（< 2 ms）。
- **单章 409 冲突合并复杂性** → 本阶段对书籍/单件/记忆/章节采用「解密远端 → 保留远端较新字段或按段落合并译文 → 用远端 `version` 重试（最多 3 轮）」，确保不发生静默覆盖；极端三方结构冲突保留双方译文。
- **5 GB 熔断后长时间离线编辑积压** → 所有本地修改仍立即写入本地 IndexedDB，脏队列持久保留；熔断解除或迁移至自有服务器后执行同步即可批量补推。
