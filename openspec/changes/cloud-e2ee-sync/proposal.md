# Proposal

## Why

GitHub Gist 同步要求用户手动创建并维护 Personal Access Token，且受单 Gist 文件体积、整桶（1/16 书）重写以及缺乏细粒度按章懒加载的限制；随着 `Tsukuyomi-backend`（Cloudflare Workers Free + D1 + 每用户独立 SQLite Durable Objects，全站 5 GB 硬熔断 + 双层可插拔存储）就绪，前端需要一套零知识端到端加密（E2EE）的 Cloud-Backed Local-First 同步客户端，在不破坏既有 Gist 同步的前提下实现邮箱 + 主密码登录、按章细粒度读写、本地 IndexedDB 热缓存与多端增量同步。

## What Changes

- 新增端到端加密密码学原语模块（`src/services/cloud/cloud-crypto.ts`）：支持 PBKDF2-SHA256（600k 默认，WebCrypto 原生）派生 `masterKey`、HKDF-SHA256 拆分 `authKey` 与 `wrappingKey`、随机 256-bit DEK（`vaultKey`）包裹、256-bit 人类可读 Recovery Key 生成/解析，以及 `AES-256-GCM(gzip(json))`（绑定 `userId:key:v<cipherVersion>` AAD）单条密文加解密。
- 新增后端 HTTP 客户端（`src/services/cloud/cloud-api-client.ts`）：固定对接唯一官方 `Tsukuyomi-backend` 节点（`https://api.tsukuyomi.rozx.moe`）的 `/v1/status`、`/v1/auth/*`、`/v1/me/*`、`/v1/vault/*`，界面不再暴露冗余的后端地址配置项；内置 Access Token 过期单飞（single-flight）自动刷新与标准错误码解码（含 `GLOBAL_STORAGE_LIMIT_REACHED`、`USER_QUOTA_EXCEEDED`、`TOKEN_REVOKED`、`CONFLICT`）。
- 升级 IndexedDB 到 v18（纯增量新增设备本地 `cloud-sync-meta` 仓库，不改动既有 store）：持久化账号配置、`lastSyncedSeq` 游标与单条目版本/脏标记表；明文主密码与明文 DEK 原始字节严禁落盘，支持默认开启的「在此设备保持解锁」（Electron 通过 `safeStorage` 系统钥匙串加密保存、Web 及无钥匙串环境降级为 IndexedDB 不可导出 `CryptoKey`），刷新/重启自动恢复解锁态，主动锁定/切走方式/登出立即清除。
- 新增 Cloud-Backed Local-First 同步引擎（`src/services/cloud/cloud-sync-engine.ts`）与 Pinia Store（`src/stores/cloud-sync.ts`）：支持新设备冷启动 `bootstrap`（仅拉取单件配置与书籍元数据）、单调 `seq` 增量变更流 `changes`（本地热缓存定向失效）、按章按需懒加载、按书预热记忆（保留本地 Bekko 向量）、批量 `POST /v1/vault/batch`（≤ 50 条/批）增量推送、乐观锁 `409` 冲突解密收敛以及全站 5 GB 熔断时只读降级。
- 将设置页「同步」标签页升级为 N 选 1 互斥同步方式（`不启用` / `Tsukuyomi Cloud` / `GitHub Gist`），同时仅启用一种同步方式并在切走时保留原凭据、自动停用旧方式（Cloud 切走时锁定并快照本地未缓存数据完整性标记）；顶栏同步状态按钮、状态弹窗（`SyncStatusPanel`）与自动同步（`useAutoSync`）统一跟随当前选中的同步方式联动，并同步补齐 `zh-CN` / `zh-TW` / `en-US` 三语文案。

## Capabilities

### New Capabilities

- `cloud-e2ee-sync`: 面向官方 `Tsukuyomi-backend` 的零知识端到端加密账号认证、Recovery Key 恢复、本机受保护持久化解锁、Cloud-Backed Local-First 按章细粒度密文同步，以及 N 选 1 同步方式切换与顶栏/自动同步联动。

### Modified Capabilities

<!-- 既有 GitHub Gist 同步的核心协议与合并/恢复行为保持不变；同步方式改为设备本地 N 选 1 互斥调度。 -->

## Impact

- **数据层**：`src/utils/indexed-db.ts`（v17 → v18 增量新增 `cloud-sync-meta` store）、`src/models/cloud-sync.ts`、`src/models/sync.ts`（`SyncProvider`）、`src/models/settings.ts`（设备本地 `syncProvider`）、`src/utils/sync-strip.ts`。
- **Electron 主进程与桥接**：`src-electron/safe-storage-ipc.ts`、`src-electron/electron-main.ts`、`src-electron/electron-preload.ts`、`src/types/electron.d.ts`。
- **服务层**（遵循 ESLint 规则不直接导入 Pinia store）：`src/services/cloud/cloud-crypto.ts`、`cloud-device-key.ts`、`cloud-api-client.ts`、`cloud-vault-meta.ts`、`cloud-sync-engine.ts`。
- **状态与调度层**：`src/stores/cloud-sync.ts`、`src/stores/settings.ts`、`src/composables/useSyncProvider.ts`、`src/composables/useAutoSync.ts`、`src/composables/useSyncPendingChanges.ts`、`src/composables/main-layout/useMainLayoutShell.ts`。
- **UI 层**：`src/components/settings/CloudSyncPanel.vue`、`CloudSyncAuthForm.vue`、`CloudSyncAccountView.vue`、`SyncSettingsTab.vue`、`src/components/sync/SyncStatusBody.vue`、`src/components/sync/CloudSyncStatusContent.vue`、`AppHeader.vue`、`TabletSysBar.vue`、`MobileSysBar.vue`。
- **国际化**：`src/i18n/{zh-CN,zh-TW,en-US}/{sync-ui,library-ui}.ts`（同步通过 `bun run check:i18n`）。
- **测试**：`src/__tests__/cloud-crypto.test.ts`、`cloud-device-key.test.ts`、`cloud-api-client.test.ts`、`cloud-sync-engine.test.ts`、`cloud-sync-store.test.ts`、`cloud-sync-panel.ui.test.ts`、`electron-security.test.ts`、`sync-provider.test.ts`、`sync-settings-tab.ui.test.ts`、`sync-status-body.ui.test.ts`、`use-auto-sync.test.ts`、`use-sync-pending-changes.test.ts`。
