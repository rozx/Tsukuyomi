# Design: optimize-cloud-export-and-incomplete-flow

## 1. 数据模型与元数据演进

- `CloudBootstrapResponse` 新增可选字段：`bookChapterCounts?: Record<string, number>`、`bookMemoryCounts?: Record<string, number>`。
- `CloudVaultItemSyncState` 新增可选字段：
  - `ciphertextSha256?: string`（便于与 `listBookChapters` 返回的远端元数据精确比对，并推导规范 `etag = sha256 ? \`"v${version}-${sha256.slice(0, 16)}"\` : \`"v${version}"\``）；
  - `remoteChapterIds?: string[]`（仅 `kind === 'book'`，追踪已知在云端活跃的章节 ID 列表）。
- 新增结构化类型：
  - `CloudExportHydrationProgress`: `{ phase: 'checking' | 'memories' | 'chapters'; bookTitle?: string; completed: number; total: number }`
  - `CloudIncompleteSummary`: `{ bookCount: number; chapterCount: number; memoryBookCount: number; bookTitles: string[]; bookIds: string[] }`
  - `CloudIncompleteDataError extends Error`: 包含 `reason: 'cloud_disabled' | 'cloud_locked' | 'different_account'` 与 `summary: CloudIncompleteSummary`。

## 2. 高效本地读写原语

1. **单事务键存在性检查**：
   - `chapter-content-loader.ts` 新增 `getExistingChapterContentIds(chapterIds?: readonly string[]): Promise<Set<string>>`：对内存缓存命中非 `null` 的直接标记存在；其余在单个 `readonly` 事务里使用 `store.getAllKeys()`（无过滤或大批量）或 `store.getKey(id)`，0 JSON 解析、0 LRU 污染。
   - `ChapterContentService.getExistingChapterContentIds` 暴露该能力。
2. **整批单事务写入**：
   - `LibraryPersistence.saveChaptersBatch(db, bookId, chapters)`：单次 `readwrite` 事务完成整批章节的 `observeSyncRevisions`、`putChapter` 与一次 `bumpBookRevision`，返回真实变更的 `chapterIds`。
   - `ChapterContentService.bulkSaveChapterContent(bookId, chapters)`：调用 `saveChaptersBatch`；当章节数 > 20 时仅刷新已在 LRU 缓存中的条目（不冲爆 100 条热缓存）；对真实变更集合仅执行一次 `maintainLibraryChanges`。
   - `CloudLocalDataAdapter` 新增可选 `saveChapterContentsBatch(bookId, chapters)`，在 `cloud-sync.ts` 接入，并仅对当前阅读中章节调用 `booksStore.syncChapterContentInMemory`。

## 3. 批量补齐核心引擎

`CloudSyncEngine.hydrateBookChaptersForExport(book, options)`:
1. 若 `listBookChapters(book.id)` 返回 `200`：
   - 更新 `bookMeta.remoteChapterIds` 为云端活跃章节 ID 集合。
   - 遍历 `book` 目录中的章节，按云端清单精确分类：
     - **云端不存在**：跳过下载，记录需清除 `remoteNeedsFetch: false`（若有本地 meta）。
     - **云端存在且本地有正文且 `localMeta` 版本与 `ciphertextSha256`（或 `etag`）匹配**：跳过密文下载，若 `remoteNeedsFetch` 为 true 则批量置为 false。
     - **云端存在且本地无正文或版本不一致**：加入待批量下载队列 `keysToFetch`。
   - 调用 `batchGetItems`（每批最多 50 项，处理 `truncatedKeys` 与防死循环进度守卫）：
     - 若返回 `supported: false`（老服务端 404），降级至单条 `fetchChapterOnDemand(..., { forceRemote: true })`。
     - 每批解密 + 必要时与本地漂移合并 + `saveChapterContentsBatch` + 单次 `putMetaItemsChecked` + 清理该批 `incomplete` 项 + 触发 `onProgress`。
     - 对在 `listBookChapters` 与 `batchGetItems` 之间被他端刚删除的 `missingKeys`（本地亦无正文）按云端已删处理而非死锁；对网络/5xx/会话失效异常立即抛出中止。
2. 若 `listBookChapters(book.id)` 抛出 `CloudApiError(404)`（极老后端或旧测试未提供 `/chapters` 端点）：
   - 保持对旧端点的兼容，回退逐章 `fetchChapterOnDemand(book.id, chapterId, { forceRemote: true })`（遇 404 且本地无正文仍严格中止）。

## 4. `incomplete:*` 精准判定与清理闭环

- `collectChaptersNeedingCloudFetch` / `collectPendingChaptersForBookLogout` 改用 `getExistingChapterContentIds` 并结合 `bookMeta.remoteChapterIds`：
  - 当 `Array.isArray(bookMeta.remoteChapterIds)` 时，只检查 `remoteChapterIds` 内的章节 + `chMeta.remoteNeedsFetch` + 已入云 `chMeta.version > 0`；
  - 当 `bookMeta.remoteChapterIds === undefined` 时，仅检查 `bookMeta.bookChapterIds`（若存在，否则书目录）中本地无正文的章，绝不把纯本地新建的空白章计入；
- `snapshotIncompleteBooksBeforeClear(ownerUserId)`：
  - 保留他账号（`ownerUserId` 不同）的 `incomplete:*` 记录；
  - 对同账号下已有活跃 `bookMeta`（`version > 0 && !deletedLocally`）的书籍，用当前最新状态覆盖刷新：若当前已完整（`!memoriesMissing && pending.length === 0`），从 `merged` 删除并落入 `toDelete`！
- `SyncDataService.importSettingsSnapshot`（当 `data.novels !== undefined`）与 Gist 完整恢复快照后，调用 `CloudVaultMetaService.deleteIncompleteBooks(...)` 清理已被完整覆盖的书籍标记。
- `cloudStore.clearIncompleteMarkers(bookIds?)`：供用户确认后或设置页横幅一键清除残留标记。

## 5. UI 确认流与进度反馈

- 全局状态驱动弹窗 `CloudIncompleteConfirmDialog.vue` 挂载于 `MainLayout.vue`（所有路由、桌面/平板/手机变体共享一份），配套 `src/composables/useCloudIncompletePrompt.ts` 暴露：
  - `confirmIncompleteLocalFallback(error: CloudIncompleteDataError, context: 'export' | 'book-export' | 'gist-sync'): Promise<{ proceed: boolean; clearMarkers: boolean }>`
  - `confirmProviderSwitchWithIncomplete(summary: CloudIncompleteSummary, targetProvider: 'none' | 'gist', hydrateFn: (onProgress) => Promise<void>): Promise<'hydrated' | 'switch-direct' | 'cancel'>`
- `useSettingsTransferStore` 新增 `exportProgress: CloudExportHydrationProgress | null`，在 `ImportExportTab.vue` 渲染确定百分比进度条与阶段文案。
- `SyncSettingsTab.vue`：
  - 从已解锁 Cloud 切向 `gist` / `none` 时先调用 `cloudStore.inspectUncachedCloudDataForSwitch(booksStore.books)`（必要时做轻量在线核验），无缺失则直接静默切换；有缺失则弹 `confirmProviderSwitchWithIncomplete`（支持弹窗内直接跑批量补齐并展示进度，完成后自动切走）。
  - 在 `gist` / `none` 面板顶部若检测到本机存在残留 `incomplete:*` 标记，展示简洁警告提示条与「清除标记」按钮。
- `CloudSyncAccountView.vue`：提供「缓存全部云端数据到本地」按钮（带进度反馈），方便用户随时主动拉齐本地缓存。
- `useSettingsImportExport.ts`、`BookDialog.vue`、`useGistUploadWithConflictCheck.ts`（手动 `sync` / `forceSync`）统一接入 `CloudIncompleteDataError` 捕获与确认继续；`useAutoSync.ts` 保持自动同步静默中止，并在导出补齐进行中避让防竞态。
