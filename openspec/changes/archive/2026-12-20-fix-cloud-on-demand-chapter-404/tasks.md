# Tasks

## 1. 元数据查询辅助与引擎按需拉取优化

- [x] 1.1 在 `src/services/cloud/cloud-vault-meta.ts` 新增 `CloudVaultMetaService.getIncompleteBook(bookId)` 单条读取辅助，并在 `src/__tests__/cloud-vault-meta.test.ts` 验证存在/不存在时的返回值。
- [x] 1.2 在 `src/__tests__/cloud-sync-engine.test.ts` 先编写失败回归测试（TDD），覆盖：本地新书未入云章节零请求短路、已对账远端书新增本地章节零请求短路、远端目录已有章节首次核验 404 后落盘 `version: 0` 避免重复 404 且后续推送与 `pullChanges` / `409` 正常收敛、冷启动未对账本地章节仍核验一次、存在当前账号 `incomplete` 标记时不短路、无正文章节 404 会话内去重并在 `pullChanges`/`bootstrap` 后重置且 `forceRemote` 绕过缓存；确认新增测试运行失败。
- [x] 1.3 在 `src/services/cloud/cloud-sync-engine.ts` 实现 `CloudSyncEngine.fetchChapterOnDemand` 的本地短路、`404` 状态落盘、`knownAbsentChapterKeys` 注入与清理以及 `forceRemote` 选项，验证 `bunx vitest run src/__tests__/cloud-sync-engine.test.ts` 全部通过。

## 2. Store 层会话缺失缓存、导出强制核验与并发单飞去重

- [x] 2.1 在 `src/__tests__/cloud-sync-store.test.ts` 先编写失败回归测试（TDD），覆盖：同一章节并发 `fetchChapterOnDemand` 合并为单次远端请求、无正文章节 404 后同同步周期内不重复请求且在 `syncNow()` / 会话重置后重新探测、导出补齐 `ensureFullLocalDataForExport` 始终强制向远端核验、以及翻译热路径连续多次读取未推云本地新章节零 404；确认新增测试运行失败。
- [x] 2.2 在 `src/stores/cloud-sync.ts` 接入 `knownAbsentChapterKeys`（随 `resetSharedClient` 与拉取完成清理）、`inFlightChapterFetches` 单飞并发去重，并在 `hydrateCloudBookForExport` 传入 `{ forceRemote: true }`，验证 `bunx vitest run src/__tests__/cloud-sync-store.test.ts` 全部通过。

## 3. 全量验证

- [x] 3.1 运行 `bun x @fission-ai/openspec validate fix-cloud-on-demand-chapter-404 --strict --no-interactive`、`bun run lint`、`bun run type-check`、`bun run quality-check` 以及相关测试套件确认全部通过。
