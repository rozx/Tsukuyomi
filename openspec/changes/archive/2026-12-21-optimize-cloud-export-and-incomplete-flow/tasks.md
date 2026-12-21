# Tasks: optimize-cloud-export-and-incomplete-flow

## 1. 数据模型与高效本地章节读写原语
- [x] 1.1 在 `src/models/cloud-sync.ts` 扩展 `CloudBootstrapResponse`（`bookChapterCounts`/`bookMemoryCounts`）、`CloudVaultItemSyncState`（`ciphertextSha256`/`remoteChapterIds`）与导出进度/未完整摘要类型
- [x] 1.2 为 `getExistingChapterContentIds` 与 `LibraryPersistence.saveChaptersBatch` / `ChapterContentService.bulkSaveChapterContent` 编写 TDD 测试并实现

## 2. 云同步引擎：摘要持久化、Bootstrap 计数与批量补齐
- [x] 2.1 在 `src/__tests__/cloud-sync-engine.test.ts` 新增失败测试：覆盖 `bootstrap` 零记忆/零章节计数、推送/对账保存 `ciphertextSha256`/`etag`/`remoteChapterIds`、`listBookChapters` + `batch-get` 批量补齐（含跳过空章、跳过已最新章、截断分页、批量写盘与 404 降级）
- [x] 2.2 更新 `src/services/cloud/cloud-sync-engine.ts` 实现上述能力并转绿测试

## 3. Store 层：`incomplete:*` 死锁修复、精准快照、在线核验与清理闭环
- [x] 3.1 在 `src/__tests__/cloud-sync-store.test.ts` 新增失败测试：覆盖本地未上云空章不误标 `incomplete`、`snapshotIncompleteBooksBeforeClear` 自动清理同账号已完整书籍且保留他账号标记、`ensureFullLocalDataForExport` 批量补齐与 `allowLocalOnly`/`clearIncompleteMarkers`、`inspectUncachedCloudDataForSwitch` 在线核验与 `hydrateAllCloudDataToLocal`、导入备份/Gist 恢复清理残留 `incomplete:*`
- [x] 3.2 更新 `src/stores/cloud-sync.ts`、`src/composables/useCloudSnapshotHydration.ts`、`src/composables/useElectronSettings.ts`、`src/services/sync-data-service.ts`、`src/composables/useSyncProvider.ts`、`src/composables/useAutoSync.ts` 并转绿测试

## 4. UI 交互、进度展示与三语 i18n
- [x] 4.1 同步补充 `zh-CN` / `zh-TW` / `en-US` 文案（切换确认、导出/Gist 缺漏确认、清除残留标记、导出批量补齐进度、缓存全部云端数据按钮）
- [x] 4.2 新增 `src/composables/useCloudIncompletePrompt.ts` 与 `src/components/dialogs/CloudIncompleteConfirmDialog.vue`，挂载至 `src/layouts/MainLayout.vue`
- [x] 4.3 更新 `src/stores/settings-transfer.ts`、`src/composables/settings/useSettingsImportExport.ts`、`src/components/settings/ImportExportTab.vue`、`src/components/dialogs/BookDialog.vue`、`src/composables/useSyncExecutor.ts`、`src/composables/useGistUploadWithConflictCheck.ts`、`src/components/settings/SyncSettingsTab.vue`、`src/components/settings/CloudSyncAccountView.vue`
- [x] 4.4 补充 UI / Composable 单元测试覆盖确认继续、清除标记、切换前批量拉齐与进度反馈

## 5. 全量校验
- [x] 5.1 运行 `openspec validate optimize-cloud-export-and-incomplete-flow --strict --no-interactive`
- [x] 5.2 运行 `bun run lint && bun run type-check && bun run quality-check && bun run test`
