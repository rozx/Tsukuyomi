# Proposal: optimize-cloud-export-and-incomplete-flow

## Why

在启用 Tsukuyomi Cloud 后，当前导出数据与切换至 GitHub Gist / 不启用流程存在严重性能瓶颈与死锁缺陷：

1. **导出逐章串行打爆请求数与耗时**：`hydrateCloudBookForExport` 对待补齐章节逐章串行发起 `GET /v1/vault/items/chapter:...` 并在每章落盘时触发单章 `saveChapterContent` + `maintainLibraryChanges`，30+ MB（数千章）书库导出耗时超过 5 分钟、无进度反馈，并消耗数千次 Cloudflare Workers Free（10 万次/天）请求配额。
2. **缺少 `etag` / `ciphertextSha256` 持久化导致冗余全量重下**：推送成功（`commitAppliedBatch`）与冷启动对账（`reconcileSingleFetchedChapterRecord`）未记录密文摘要，经过 `bootstrapFromCloud` 被标记 `remoteNeedsFetch: true` 后，即使本地数据完全最新也会重新下载整库密文。
3. **切至 Gist / 不启用后 `incomplete:*` 标记误判与永久死锁**：
   - 未爬取正文或空白章节（云端本身无正文）被无差别写入 `incomplete:<bookId>.pendingChapterIds`，导出补齐遇到 404 又直接中止且不清理标记；
   - `bootstrapFromCloud` 对云端 0 记忆书籍也一律标记 `memoriesHydrated: false`，切走后全部触发 `memoriesMissing: true`；
   - `snapshotIncompleteBooksBeforeClear` 对旧 `incomplete:*` 标记只增不减，且导入备份 / Gist 快照恢复不清理残留标记；
   - 切走前缺少「批量拉齐后再切换 / 直接切换」选择，切走后缺少「确认后仍使用本机数据继续并可清除残留标记」的用户出口。

## What Changes

1. **导出/切走前云端补齐改为批量协议与批量落盘**：
   - 新增单事务键存在性检查 `getExistingChapterContentIds` 与批量章节落盘 `LibraryPersistence.saveChaptersBatch` / `ChapterContentService.bulkSaveChapterContent`（整批单事务写入、全批单次 `maintainLibraryChanges`）。
   - `CloudVaultItemSyncState` 持久化 `ciphertextSha256` 与规范 `etag`；`bookMeta` 追踪已知远端章节集合 `remoteChapterIds` 并消费 `bootstrap` 返回的 `bookChapterCounts` / `bookMemoryCounts`（零记忆书直接 `memoriesHydrated = true`，零章书直接 `chaptersReconciled = true, remoteChapterIds = []`）。
   - `hydrateCloudBookForExport` 按书先调 `GET /v1/vault/books/:bookId/chapters` 差分：跳过云端不存在的空章、跳过本地已有且版本/摘要一致的章节（仅清 `remoteNeedsFetch`），其余章节走 `POST /v1/vault/batch-get`（每批最多 50 章 / ≤3.2 MB）批量拉取解密落盘，并向 UI 汇报实时进度（若老服务端不支持 `/chapters` 或 `/batch-get` 返回 404 则平滑降级）。
2. **修复 `incomplete:*` 误判与生命周期闭环**：
   - 仅将确认存在远端正文/记忆或尚未核验的云端目录章纳入待补齐范围，不再将本地无正文且未上云的空白章记入 `incomplete:*`；
   - `snapshotIncompleteBooksBeforeClear` 对同账号已完整书籍覆盖清理过期 `incomplete:*`（仅保留他账号归属标记）；
   - `SyncDataService.importSettingsSnapshot`（含 `novels`）及完整快照恢复成功后自动清理对应的旧 `incomplete:*` 标记；
   - 在已解锁 Cloud 面板提供「缓存全部云端数据到本地」快捷能力。
3. **交互式切换与导出/Gist 同步确认体验（三语 i18n）**：
   - 从已解锁 Tsukuyomi Cloud 切到 GitHub Gist / 不启用时，若检测到真实未缓存云端数据，弹窗提供「批量拉齐后再切换」（含进度）、「直接切换（仅保留本机已有数据）」与「取消」；
   - 在 Gist / 不启用 / Cloud 锁定 / 他账号归属状态下，手动触发全量导出、单书导出或 Gist 同步遇到未完整标记时，弹出确认框清晰展示缺漏摘要，允许用户勾选「同时清除残留的未完整标记」并点击「仍然继续（仅使用本机数据）」（后台自动同步保持安全中止不静默覆写）；
   - 设置页同步标签在非 Cloud 模式下若存在残留 `incomplete:*` 标记，展示提示横幅并支持一键清除；
   - 设置页导出进度条实时展示云端批量补齐阶段与章节进度。

## Impact

- Affected specs: `cloud-e2ee-sync`
- Affected code:
  - `src/models/cloud-sync.ts`
  - `src/utils/chapter-content-loader.ts`
  - `src/services/library-persistence.ts`
  - `src/services/chapter-content-service.ts`
  - `src/services/cloud/cloud-sync-engine.ts`
  - `src/services/sync-data-service.ts`
  - `src/stores/cloud-sync.ts`
  - `src/stores/settings-transfer.ts`
  - `src/composables/useCloudSnapshotHydration.ts`
  - `src/composables/useElectronSettings.ts`
  - `src/composables/useSyncProvider.ts`
  - `src/composables/useSyncExecutor.ts`
  - `src/composables/useGistUploadWithConflictCheck.ts`
  - `src/composables/settings/useSettingsImportExport.ts`
  - `src/composables/useCloudIncompletePrompt.ts`（新增）
  - `src/components/dialogs/CloudIncompleteConfirmDialog.vue`（新增，挂在 `MainLayout.vue`）
  - `src/components/settings/SyncSettingsTab.vue`
  - `src/components/settings/CloudSyncAccountView.vue`
  - `src/components/settings/ImportExportTab.vue`
  - `src/components/dialogs/BookDialog.vue`
  - `src/i18n/{zh-CN,zh-TW,en-US}/sync-ui.ts` & `settings.ts`
