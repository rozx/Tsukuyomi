# Proposal

## Why

在已解锁 Tsukuyomi Cloud 的设备上，用户新建、导入或从源站抓取新章节后，若在下一次定时云同步推送之前打开章节或执行 AI 翻译任务，[`loadBookChapterParagraphs`](file:///home/antigravity/rozx/Tsukuyomi/src/services/agent-base/library/book-access.ts) 每次读取正文都会触发 `CloudSyncEngine.fetchChapterOnDemand`。由于该章尚无 `cloud-sync-meta` 记录且未上传云端，`fetchChapterOnDemand` 既不会命中本地短路，收到后端 `404 NOT_FOUND` 后也未落盘已核验状态，导致单章翻译期间在数分钟内重复发出数十次 `GET /v1/vault/items/chapter:...` 404 请求，既拖慢工具调用并污染控制台，又浪费 Workers / Durable Objects 读取额度。

## What Changes

- 优化 `CloudSyncEngine.fetchChapterOnDemand` 的本地短路判断：当本地已存在章节正文且无该章同步元数据时，结合所属书籍的同步元数据（`bookMeta`）与当前账号的未完成标记（`incomplete:<bookId>`），对确定尚未上云的本地新增章节直接返回本地缓存，避免发起无意义的远端 `GET` 请求。
- 完善 `404 not_found` 回包状态记录：
  - 当本地已有正文且确需向远端核验一次（如远端书籍目录已包含该章 ID 或冷启动尚未完成对账）却收到 `404` 时，持久化 `version: 0, seq: 0, remoteNeedsFetch: false, dirty: true` 的章节同步元数据，避免后续读取重复触发 `404`，同时保证下次推送以 `expectedVersion: 0` 正常上传并兼容并发 `409` / 增量拉取。
  - 当本地无正文且收到 `404` 时，在当前会话同步周期内对非强制拉取路径做内存级缺失去重（随下一次 `pullChanges` / `bootstrap` 或会话重置清空），并在导出补齐（`ensureFullLocalDataForExport`）路径保留强制远端拉取语义，不破坏缺章导出保护与重试逻辑。
- 在 `useCloudSyncStore.fetchChapterOnDemand` 中增加单飞并发去重，避免同一章节并发读取（如单轮多工具调用）同时发出多条重复 `GET` 请求。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `cloud-e2ee-sync`: 细化按章按需懒加载行为，避免未上云本地章节、404 核验后章节与并发读取反复触发远端 `GET 404`，同时保留冷启动未对账、远端目录已有章节、未完成标记及导出补齐场景的远端拉取正确性。

## Impact

- 前端：`src/services/cloud/cloud-vault-meta.ts`、`src/services/cloud/cloud-sync-engine.ts`、`src/stores/cloud-sync.ts`
- 测试：`src/__tests__/cloud-sync-engine.test.ts`、`src/__tests__/cloud-sync-store.test.ts`
- 后端：无接口或行为变更（后端 404 协议语义保持不变）
