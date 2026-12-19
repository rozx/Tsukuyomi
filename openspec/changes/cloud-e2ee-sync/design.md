# Design

## Context

`Tsukuyomi-backend` 已提供严格 \$0 无绑卡的零知识 E2EE 后端（`api.tsukuyomi.rozx.moe`，Cloudflare Workers Free + D1 + SQLite Durable Objects + 双层可插拔存储抽象）。前端当前仅实现基于 GitHub Gist 的 `GistSyncService` 与 `useSyncExecutor`，通过 `src/utils/sync-strip.ts` 与 `src/services/sync-data-service.ts` 维护本地字段剥离与数据合并，章节正文通过 `src/services/chapter-content-service.ts` 独立存放在 IndexedDB `chapter-contents`（当前 `DB_VERSION = 17`）。

项目 ESLint 强制约束：`src/services/**/*.ts`（除 `agent-base` 与历史例外）禁止直接导入 `src/stores/*`。因此新云同步体系必须清晰分层：`models/`（纯类型）→ `services/cloud/`（纯加密、HTTP、IndexedDB 同步元数据、同步引擎，零 Pinia 依赖）→ `stores/cloud-sync.ts`（Pinia 状态、内存 `vaultKey` 持有、协调既有 stores 与服务）→ `components/settings/CloudSyncPanel.vue`。

动机详见 `proposal.md`，完整行为约束详见 `specs/cloud-e2ee-sync/spec.md`。

## Goals / Non-Goals

**Goals:**

- 100% 匹配官方 `Tsukuyomi-backend`（固定节点 `https://api.tsukuyomi.rozx.moe`）`/v1/*` 协议与零知识密码学契约，客户端默认原生 WebCrypto `PBKDF2-SHA256 (600,000)` + `HKDF-SHA256` + `AES-256-GCM(gzip(json))`，零额外 WASM 体积。
- 实现真正的 Cloud-Backed Local-First：冷启动仅拉单件配置与书籍元数据；增量拉取只读轻量 `changes` 游标并按需懒加载单章；批量上传使用 `POST /v1/vault/batch` 控制 DO 请求次数。
- 通过设备本地 N 选 1 同步方式（`none` / `cloud` / `gist`）确保同一时刻仅启用一种同步方式；顶栏同步状态按钮、`SyncStatusPanel` 与 `useAutoSync` 统一按当前选中的同步方式调度，保留既有 GitHub Gist 协议兼容。
- 所有 `services/cloud/`、`stores/cloud-sync.ts`、同步方式切换与联动 UI 核心逻辑通过 TDD 单元与 UI 测试覆盖。

**Non-Goals:**

- 不提供自定义自建后端 URL 配置项（当前只有一个官方后端 `https://api.tsukuyomi.rozx.moe`）。
- 不在本变更中替换或废弃 GitHub Gist 同步能力，仅改为 N 选 1 互斥选择。
- 不在本变更中引入 Argon2id WASM 依赖（仅保留 `kdfAlg: 'pbkdf2-sha256' | 'argon2id'` 协议接口与清晰错误提示，后续按需扩展）。

## Decisions

### 1. 密码学信封格式与零知识内存边界

- **选择**：WebCrypto 原生 `PBKDF2-SHA256 (600,000)` + `HKDF-SHA256`（`info = "tsukuyomi-auth-v1"` / `"tsukuyomi-wrap-v1"`，Recovery Key 对应 `"tsukuyomi-recovery-auth-v1"` / `"tsukuyomi-recovery-wrap-v1"`）+ `fflate.gzipSync` + `AES-256-GCM`（12B 随机 IV + 密文 + 16B Tag，AAD = `${userId}:${key}:v${cipherVersion}`）。
- **密文二进制布局**：`[12B IV][AES-GCM ciphertext + 16B tag]` 经 Base64 编码上传。`wrappedVaultKey` / `recoveryWrappedVaultKey` 同样采用 `[12B IV][AES-GCM(32B raw vaultKey)]` Base64。
- **内存边界与本机保持解锁**：
  - 对服务端始终保持严格零知识：明文主密码与原始 DEK 绝不发给服务端，也不以明文写入 IndexedDB 或 localStorage。
  - 为避免日常刷新/重启反复索要主密码打断自动同步，账号配置新增 `rememberDeviceUnlock`（默认 `true`），由纯服务模块 `src/services/cloud/cloud-device-key.ts` 以受保护形式在当前设备持久化解锁密钥（IndexedDB `cloud-sync-meta` 下 `key = 'device-unlock'`，直接 Structured Clone 存储，不经过 `JSON.stringify`）：
    - **Electron 桌面端**：通过主进程受 `trustedDesktopSender` 保护的 `cloud-vault-key:*` IPC 调用 `safeStorage`（排除 Linux `basic_text` 明文回退，且校验 32 字节密钥载荷），将 OS 钥匙串密文写入 `device-unlock`；启动时自动解包并转为不可导出 WebCrypto `CryptoKey` 后清零临时字节。若系统钥匙串不可用则自动降级为 WebCrypto 方案。
    - **Web 端（及降级路径）**：将解包后的 256-bit DEK 导入为 `extractable: false` 的不可导出 `AES-GCM` `CryptoKey` 并直接写入 IndexedDB `device-unlock`（JS 仅可加解密，无法导出原始密钥字节）。
  - `CloudVaultKey = Uint8Array | CryptoKey`：`encryptVaultItem`/`decryptVaultItem` 与 `CloudSyncEngine` 直接接受不可导出 `CryptoKey`；高敏感操作 `changeMasterPassword` 始终使用用户输入的当前主密码从 `account.vaultCrypto.wrappedVaultKey` 重新解包原始 DEK 后再重包，不要求内存密钥可导出。
  - 主动点击「立即锁定」、切换离开 Tsukuyomi Cloud、关闭「在此设备保持解锁」或登出时，立即串行清除 `device-unlock` 记录并清空内存密钥；跨账号 `userId` 不匹配或密钥损坏时自动清理并回退至锁定态。
- **唯一官方后端**：前端固定使用 `DEFAULT_CLOUD_API_ENDPOINT = 'https://api.tsukuyomi.rozx.moe'`，认证表单不展示后端地址输入框，Store 不维护可变 `apiEndpoint`。

### 2. IndexedDB v18 增量新增 `cloud-sync-meta` 仓库

- **选择**：在 `src/utils/indexed-db.ts` 将 `DB_VERSION` 从 `17` 升级为 `18`，仅新增单张 `cloud-sync-meta` store（`keyPath: 'key'`），存放四类记录：
  - `key = 'account'`：`CloudSyncPersistedAccount`（`email`、`userId`、`enabled`、`useCookie`、`refreshToken`、`lastSyncedSeq`、`lastSyncTime`、`syncInterval`、`rememberDeviceUnlock`、`vaultCrypto`、`planId`、`quotaBytes`、`storageUsedBytes`、`storageDriver`）
  - `key = 'device-unlock'`：`CloudDeviceUnlockRecord`（`userId`、`backend: 'electron-safe-storage' | 'webcrypto-key'`、`encryptedVaultKey` 或不可导出 `CryptoKey`、`savedAt`；严禁存明文主密码或明文 DEK 字节）
  - `key = 'item:<vaultKey>'`：`CloudVaultItemSyncState`（`vaultKey`、`version`、`seq`、`etag`、`localHash`、`remoteNeedsFetch`、`dirty`、`deletedLocally`、`updatedAt`）
  - `key = 'incomplete:<bookId>'`：`CloudLocalIncompleteBookState`（按 `ownerUserId` 绑定的未缓存章节与未预热记忆保护标记）
- **原因**：增量建 store 不重写任何既有书籍/章节数据，升级耗时 < 5 ms，且与现有 `sync-configs`（Gist 专用）彻底解耦。

### 3. N 选 1 互斥同步方式与安全切换

- **选择**：在 `AppSettings` 中新增设备本地字段 `syncProvider?: 'none' | 'cloud' | 'gist'`（由 `stripAppSettingsLocalFields` 与导出路径剥离，且 `setSyncProvider` 不推进 `lastEdited`，远端同步/备份导入/快照恢复均不覆盖本机值）。旧版本缺省时按 `cloudEnabled ? 'cloud' : gistEnabled ? 'gist' : 'none'` 自动推断。
- **切换规则（`useSyncProvider`）**：
  - 切到 `none`：停用 Gist（保留凭证与 Gist ID）并停止自动同步；若 Cloud 已登录则锁定内存密钥、注销云端删书/懒加载钩子、快照 `incomplete:*` 完整性标记并设 `account.enabled = false`（保留账号与同步游标，切回后仅需主密码解锁）。
  - 切到 `cloud`：停用 Gist 并激活已有 Cloud 账号（`account.enabled = true`，保持锁定态待解锁）；若在 Cloud 登录/注册/恢复，Store 层同步强制将 `syncProvider` 设为 `'cloud'` 并关闭 Gist。
  - 切到 `gist`：安全停用 Cloud（同上，锁定并快照 `incomplete:*`），启用 Gist（`gistSync.enabled = true`）。若存在未缓存云端章节/记忆，界面弹出温和警告提示，且后续 Gist 上传/备份导出会被 `ensureFullLocalDataForExport` 拦住，防止用残缺本地内容覆盖远端。
- **顶栏与自动同步统一调度**：
  - `useMainLayoutShell` 启动时初始化 `cloudStore.initialize()`，使刷新后顶栏立即可识别 Cloud 登录与锁定状态。
  - `useSyncComputations` / `useSyncStatusDisplay` / `SyncStatusBody` / `AppHeader` / `TabletSysBar` / `MobileSysBar` 统一按 `activeProvider` 呈现状态（含 Cloud 专属 `'locked'` 锁定态及面板内直接主密码解锁/立即云同步，以及 `'none'` / 未登录时一键跳转 `/settings?tab=sync`）。
  - `useAutoSync` 仅在当前激活的 `activeProvider` 满足就绪条件时运行定时同步（Gist 需凭证完整；Cloud 需已解锁且未触发 `storageWritePaused` 且 `syncInterval > 0`）。

### 4. 服务层零 Pinia 依赖的同步引擎设计

- **选择**：`CloudSyncEngine`（位于 `src/services/cloud/cloud-sync-engine.ts`）通过注入 `CloudLocalDataAdapter` 接口读写书籍、章节、记忆、AI 模型、封面历史与设置（复用 `stripAppSettingsLocalFields`、`stripNovelLocalFields`、`normalizeMemoriesForSync`、`sortAIModelsById`、`sortCoversById`）。在 `src/stores/cloud-sync.ts` 中将 Pinia stores（`useBooksStore`、`useAIModelsStore`、`useCoverHistoryStore`、`useSettingsStore`）与 `ChapterContentService`、`MemoryService` 组装为 adapter 传入引擎。
- **原因**：完全满足 `eslint.config.js` 禁止 `src/services/**` 导入 `src/stores/*` 的静态约束，同时让同步引擎在纯 `unit` Vitest 环境下可以零 Vue/Pinia 开销直接单测所有边界分支（409 冲突、507 熔断、304 ETag、resetRequired）。

### 5. Web 与 Electron 令牌传输兼容

- **选择**：Web 端同源站（`tsukuyomi.rozx.moe` → `api.tsukuyomi.rozx.moe`）默认可选 `useCookie: true`（`credentials: 'include'`），Electron / 本地开发跨域场景默认 `useCookie: false`（`refreshToken` 走 JSON body 并存入本机 `cloud-sync-meta`）。Access Token 仅驻留内存，遇 `401 TOKEN_EXPIRED` 时在 `CloudApiClient` 内部通过单飞 Promise 自动刷新并重放一次请求。

## Risks / Trade-offs

- **PBKDF2 600k 在低端移动设备耗时约 300–600 ms** → 仅在登录、注册、解锁、改密等低频交互触发一次，并在按钮上显示明确 loading 状态；常规同步读写全程复用内存 `vaultKey`（< 2 ms）。
- **单章 409 冲突合并复杂性** → 本阶段对书籍/单件/记忆/章节采用「解密远端 → 保留远端较新字段或按段落合并译文 → 用远端 `version` 重试（最多 3 轮）」，确保不发生静默覆盖；极端三方结构冲突保留双方译文。
- **5 GB 熔断后长时间离线编辑积压** → 所有本地修改仍立即写入本地 IndexedDB，脏队列持久保留；熔断解除后执行同步即可批量补推，且熔断期间暂停云自动同步避免反复触发 507。
