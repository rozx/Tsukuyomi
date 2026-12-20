# Design

## Context

详见 `proposal.md`。当前云同步按需加载链路为：

`loadBookChapterParagraphs`（`src/services/agent-base/library/book-access.ts`）→ `useCloudSyncStore.fetchChapterOnDemand`（`src/stores/cloud-sync.ts`）→ `CloudSyncEngine.fetchChapterOnDemand`（`src/services/cloud/cloud-sync-engine.ts`）。

翻译任务热路径（`loadSubmissionParagraphs`、`findTranslationReviewBlocker`、`loadStoredTranslations`、`locateInChapter`、`loadPreviousChapterContinuity` 等）每次都从 IndexedDB 读不含正文的裸 `Chapter` 或直接不传 `existingContent`，因此必经 `fetchChapterOnDemand`。而 `fetchChapterOnDemand` 在 `meta === undefined` 时既不结合书籍元数据短路本地已有章节，也不在 `404 not_found` 后记录已核验状态，导致同一新章节在下次自动同步推送前反复触发数十次 `GET 404`。

## Goals / Non-Goals

**Goals:**

- 对未上云的纯本地新书/本地新增章节（本地已有正文），`fetchChapterOnDemand` 做到 **0 次** 远端请求与 404。
- 对可能已在远端存在的章节（远端目录已含该章 ID、或冷启动尚未完成对账），保留一次远端核验以防丢失他端译文；一旦确认为 `404`，持久落盘 `version: 0, remoteNeedsFetch: false, dirty: true`，后续读取 **0 次** 重复 404。
- 对本地无正文的章节，在同一次同步周期内去重 404，同时不破坏导出补齐重试、账号切换保护与冷启动拉取。
- 对同章并发调用做单飞去重，避免单轮多工具并发打出重复 `GET`。

**Non-Goals:**

- 不改动后端 `/v1/vault/items/:key` 的 404 协议与状态码。
- 不改变 `pushLocalSnapshot` 定时周期或强制在新建/翻译时立即写云（仍由定时/手动同步批量打包以保护 Cloudflare Free DO 写入配额）。

## Decisions

### 1. 何时对 `localCached !== undefined && !meta` 允许直接本地短路

在 `CloudSyncEngine.fetchChapterOnDemand` 中增加单条读取 `CloudVaultMetaService.getIncompleteBook(bookId)` 与 `CloudVaultMetaService.getItem(cloudBookKey(bookId))`：

- 若存在归属当前账号（`!incomplete.ownerUserId || incomplete.ownerUserId === this.userId`）的 `incomplete:<bookId>` 且 `pendingChapterIds` 包含 `chapterId`，**禁止短路**（例如登出前该章曾 `remoteNeedsFetch: true`，重登录后尚未跑 `syncNow`，本地正文可能是旧版，必须向远端拉取）。
- 否则，满足以下任一条件即可判定该章尚未存在于远端，直接返回 `localCached`：
  1. `!bookMeta || bookMeta.version === 0 || bookMeta.recreatedLocally === true`（整本书尚未上云或正待重建）；
  2. `bookMeta.chaptersReconciled !== false && Array.isArray(bookMeta.bookChapterIds) && !bookMeta.bookChapterIds.includes(chapterId)`（该书未处于冷启动待对账态，且远端目录根本不含此章 ID）。

**备选方案与取舍**：若仅检查 `bookMeta.chaptersReconciled !== false` 而不检查 `bookChapterIds`，当设备 A 同步了含某章译文的书、设备 B 先 bootstrap 再从源站抓取同一章原文并写入本地时，会漏拉设备 A 的译文。加上 `!bookChapterIds.includes(chapterId)` 可同时保证零误漏与本地新建章 0 次 404。

### 2. 收到 `404 not_found` 时的状态落盘策略

- **`localCached !== undefined` 且 `!meta`**：向 `cloud-sync-meta` 写入初始同步状态：
  `{ key, vaultKey, kind: 'chapter', bookId, itemId: chapterId, version: 0, seq: 0, remoteNeedsFetch: false, dirty: true, deletedLocally: false, updatedAt: Date.now() }`（不调用 `markIncompleteChapterHydrated`）。
  - 下次读取直接命中 `if (localCached && meta && !meta.remoteNeedsFetch)`。
  - 下次 `pushLocalSnapshot()` 因 `dirty: true` 且 `localHash === undefined` 正常以 `expectedVersion: 0` 推云；若并发遇到远端先上传 v1，由 `pullChanges`（`0 < 1` 翻回 `remoteNeedsFetch: true`）或 `409` 合并收敛。
  - `collectDirtyDeletes` 要求 `version > 0 || remoteVersion > 0`，不会对 `version: 0` 条目发多余删除；若章节原本在 `bookMeta.bookChapterIds` 且被本地删章，`collectUncachedRemovedChapterDeletes` 仍会正常发出删除并清理元数据。
  - `bootstrapFromCloud()` 中的 `revalidateChaptersOnBootstrap` 会将其重新置为 `remoteNeedsFetch: true` 并保留 `dirty: true`，保证冷启动重验。
- **`localCached === undefined` 且 `!hasPendingIncompleteMarker`**：不持久化 `version: 0` 垃圾元数据，而是记入会话级内存 `knownAbsentChapterKeys: Set<string>`（由 `useCloudSyncStore` 持有并通过 `CloudSyncEngineOptions` 注入）：
  - 在 `resetSharedClient()`（锁定、登出、切账号、刷新客户端）、`bootstrapFromCloud()` 完成以及 `pullChanges()` 完成后清空（单条 chapter 变更到达时也定向移除），避免跨同步周期陈旧。
  - `ensureFullLocalDataForExport`（`hydrateCloudBookForExport`）显式传 `{ forceRemote: true }` 绕过 `knownAbsentChapterKeys`，确保导出/Gist 备份补齐始终以远端为准并在远端恢复可用后能立即重试成功。
  - 对 `localCached === undefined` 时若 `bookMeta?.version > 0 && bookMeta.chaptersReconciled !== false && Array.isArray(bookMeta.bookChapterIds) && !bookMeta.bookChapterIds.includes(chapterId)` 且 `!hasPendingIncompleteMarker && !options?.forceRemote`，同样直接返回 `undefined`。

### 3. Store 层单飞并发去重

在 `src/stores/cloud-sync.ts` 维护 `inFlightChapterFetches = new Map<string, Promise<Paragraph[] | undefined>>()`（随 `resetSharedClient()` 清空），键为 `${gen}:${cloudChapterKey(bookId, chapterId)}`。并发读取同一章共享一次 `fetchChapterOnDemand` 执行，消除并行工具调用造成的瞬间并发重复 `GET`。

## Risks / Trade-offs

- **[Risk] 设备 B 离线期间两台设备恰好用同一 `chapterId` 创建内容（概率 $1/16^8$）且本机跳过首次 GET** → 下次同步推送时以 `expectedVersion: 0` 提交会触发后端 `409 CONFLICT`，走既有 `resolveEntityConflictPayload` 段落级合并收敛，不丢数据。
- **[Risk] `localCached === undefined` 的网文章节在本同步周期内被另一台设备上传正文** → 在收到下一次 `pullChanges`（默认 5 分钟或手动同步）前，本机普通阅读会沿用内存缺失缓存返回 `undefined`；一旦触发自动/手动同步（或导出强制核验）即刻清空缓存并拉取最新正文，属于可接受的同步窗口权衡。
- **[Risk] 旧账号登出留下 `incomplete` 标记、重登录后跳过远端拉取** → 通过 `getIncompleteBook(bookId)` 显式校验当前账号的 `pendingChapterIds`，命中时强制走远端拉取且 404 不清除标记、不加入缺失缓存。
