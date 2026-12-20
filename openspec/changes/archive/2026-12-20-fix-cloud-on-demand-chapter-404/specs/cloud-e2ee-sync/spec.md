## MODIFIED Requirements

### Requirement: Cloud-Backed Local-First 密文同步引擎

前端 SHALL 维护设备本地 IndexedDB `cloud-sync-meta` 仓库记录每条远端实体的 `version`、`seq`、`etag`、本地哈希与脏状态，实现冷启动 `bootstrap`、单调 `seq` 增量拉取、按章按需懒加载、按书预热记忆与批量推送；本地纯设备字段（`embeddings`、`full-text-indexes`、`task-queue`、`agentMcp`、`syncs`、`syncProvider`、`lastOpenedSettingsTab`、`memoryInjection.embeddingModelCached` 等）MUST NOT 上传至云端，也不得在写入时污染 `settings.lastEdited`。

#### Scenario: 新设备冷启动仅拉取元数据与单件配置

- **WHEN** `lastSyncedSeq === 0` 的已解锁设备执行冷启动拉取
- **THEN** 客户端调用 `GET /v1/vault/bootstrap`，解密并合并 `singleton:settings`、`singleton:ai_models`、`singleton:cover_history` 与所有 `book:<bookId>` 元数据，记录 `latestSeq`，而不一次性下载所有章节正文

#### Scenario: 新设备冷启动不因设备本地操作覆盖远端设置

- **WHEN** 全新或无痕设备在登录云同步前关闭快速开始弹窗（`setQuickStartDismissed`）、切换设置标签页（`setLastOpenedSettingsTab`）或更新本地嵌入模型缓存探测状态（仅更新 `embeddingModelCached`），随后执行冷启动 `bootstrap` + `pushLocalSnapshot`
- **THEN** 这些操作 MUST 保留原 `settings.lastEdited`（epoch 0），冷启动拉取 SHALL 完整应用远端设置而非用本地默认值覆盖云端；若本地已关闭快速开始而远端为 `false`，SHALL 仅单调保留 `quickStartDismissed: true` 并合并回云端，其余远端设置字段保持不变；若远端本身已为 `true`，则以归一化后本地哈希落盘且不触发多余的 `singleton:settings` 回推

#### Scenario: 冷启动与重连对照远端书籍墓碑清理过期本地书籍

- **WHEN** 设备执行 `bootstrapFromCloud()` 且 `GET /v1/vault/bootstrap` 返回活跃的远端书籍墓碑列表 `bookTombstones`
- **THEN** 对命中墓碑且未被标记 `recreatedLocally`、且书籍及章节最新编辑时间不晚于 `tomb.updatedAt` 的本地书籍，客户端 SHALL 级联清理本地书籍、记忆、全部章节正文缓存与对应同步元数据，且不在随后的推送中将其重新上传；对已标记 `recreatedLocally`（撤销删除恢复）或编辑时间严格晚于 `tomb.updatedAt` 的本地书籍，客户端 SHALL 保留该书并同步推进基线版本与子条目重建标记，使其与子章节/子记忆在后续推送中正确重建上云

#### Scenario: 单调增量流定向更新与章节热缓存失效

- **WHEN** 设备执行增量同步并调用 `GET /v1/vault/changes?since=<lastSyncedSeq>`
- **THEN** 对变更的 `singleton`、`book` 与 `memory` 条目立即拉取解密合并（保留本地已有记忆向量）；对变更的 `chapter` 条目仅在本地记录最新远端版本与待拉取标记（若本地无脏改则失效旧缓存，待打开章节时按需懒加载）；对 `deleted = true` 墓碑条目清理本地对应记录；若服务端返回 `resetRequired = true` 则自动回退执行 `bootstrap`

#### Scenario: 按章按需懒加载与 ETag 命中

- **WHEN** 用户打开本地缺失或已失效的章节
- **THEN** 客户端调用 `GET /v1/vault/items/:key`（如有本地 `etag` 则附带 `If-None-Match`），收到 `200` 时解密并写入本地 IndexedDB `chapter-contents` 热缓存，收到 `304` 时直接复用本地缓存

#### Scenario: 未上云本地章节按需读取本地短路且避免重复 404

- **WHEN** 已解锁设备调用 `fetchChapterOnDemand(bookId, chapterId)` 且本地 IndexedDB 已存在该章正文、但 `cloud-sync-meta` 尚无该章条目记录（`meta === undefined`）
- **THEN** 若该章未命中当前账号的 `incomplete:<bookId>` 待补齐清单，且所属书籍尚未入云（无 `bookMeta`、`bookMeta.version === 0` 或 `bookMeta.recreatedLocally === true`）或未处于冷启动待对账态（`bookMeta.chaptersReconciled !== false`）且 `bookMeta.bookChapterIds` 不包含 `chapterId`，客户端 SHALL 直接返回本地正文且不向远端发起 `GET` 请求；若该章在远端书籍目录 `bookChapterIds` 中、所属书籍正处于冷启动待对账态（`chaptersReconciled === false`）或命中当前账号的 `incomplete` 标记，客户端 SHALL 向远端核验一次 `GET`，并在收到 `404 not_found` 时将 `version: 0, seq: 0, remoteNeedsFetch: false, dirty: true` 持久化到 `cloud-sync-meta`（不清除 `incomplete` 标记），避免后续读取（如翻译工具循环）反复触发 `404`，同时确保下次推送仍以 `expectedVersion: 0` 正常上云并支持增量更新与 `409` 合并

#### Scenario: 缺失正文章节 404 去重与导出补齐强制核验

- **WHEN** 本地 IndexedDB 不存在某章正文且普通按需读取（如翻译读取上一章上下文或查看未抓取正文的网文章节）向远端核验收到 `404 not_found`
- **THEN** 若该章不属于当前账号的 `incomplete:<bookId>` 待补齐清单，客户端 SHALL 在当前会话同步周期内记住该章远端缺失状态，同一同步周期内后续普通读取直接返回 `undefined` 而不再重复发 `GET 404`；下一次完成远端增量拉取（`pullChanges` / `bootstrapFromCloud`）或会话重置后自动清除该缺失缓存；此外，若所属书籍未处于冷启动待对账态（`bookMeta.chaptersReconciled !== false`）且 `bookMeta.bookChapterIds` 不包含该章且未命中 `incomplete` 标记，直接返回 `undefined`；导出/备份补齐路径（`ensureFullLocalDataForExport`）SHALL 始终绕过会话缺失缓存执行真实远端核验

#### Scenario: 同章并发按需拉取单飞去重

- **WHEN** 同一会话内对同一 `(bookId, chapterId)` 并发触发多次 `useCloudSyncStore.fetchChapterOnDemand`（如单轮 AI 响应并发执行多个章节工具调用）
- **THEN** Store SHALL 复用在途 Promise 仅发起一次远端拉取并在会话切换或重置时清理在途表

#### Scenario: 重连与既有本地书库冷启动先对账再推送，避免 409 风暴与无效重写

- **WHEN** 设备在 `lastSyncedSeq === 0` 下完成 `bootstrapFromCloud()`（例如退出后重新登录、多设备已有本地数据或游标重置），且本地存在尚无同步元数据的章节或记忆归属于远端已存在的书籍（`book.version > 0` 且未标记 `recreatedLocally`）
- **THEN** 引擎在批量推送前 SHALL 先按书拉取远端记忆（`GET /v1/vault/books/:bookId/memories`）与远端章节清单（`GET /v1/vault/books/:bookId/chapters`），对远端已存在的章节经 `POST /v1/vault/batch-get` 分批拉取密文并本地对账合并；内容与远端一致的条目仅落盘干净的 `version`/`localHash` 元数据且不触发本地冗余写盘或远端重传，仅将真正存在差异或新增的条目以准确 `expectedVersion` 推云；此外双向同步在拉取阶段完成后 SHALL 立即持久化已消费的 `lastSyncedSeq`，避免推送中途中断后下次重复回退到 `bootstrap`

#### Scenario: 批量增量推送与 409 乐观锁多冲突收敛

- **WHEN** 本地存在已修改或新建的条目需要推送至云端
- **THEN** 客户端按单批最多 50 项调用 `POST /v1/vault/batch`；若服务端返回 `409 CONFLICT`（兼容单条 `conflict` 与批量 `conflicts` 数组），客户端 SHALL 在单轮内一次性处理响应返回的全部冲突条目；对合并结果与远端密文等价（且无需额外重写策略守卫）的条目或远端已删除的删除操作，客户端 SHALL 直接落盘干净元数据并从当前批次移除而不再重传；仅对仍有本地新增差异的条目以远端 `version` 作为新的 `expectedVersion` 重试写入

#### Scenario: 409 冲突命中远端删除墓碑时不复活过期本地数据

- **WHEN** 推送 `book`、`chapter` 或 `memory` 时收到 `409 CONFLICT` 且服务端 `current.deleted === true`
- **THEN** 若本地条目或所属书籍被标记为重建（含跨多批次延续的重建上下文）或本地修改时间严格晚于 `current.updatedAt`，客户端 SHALL 以 `current.version` 重试重建；否则客户端 MUST 接受远端删除（对书籍级联清理本地书籍、记忆、章节缓存与元数据，并丢弃同批及后续批次中该书的全部剩余操作；对单条章节或记忆清理本地数据与元数据并从当前批次移除），绝不将过期本地数据重新推回云端

#### Scenario: 整书删除级联清理远端

- **WHEN** 已解锁设备删除一本已入云的书籍
- **THEN** 客户端调用 `DELETE /v1/vault/books/:bookId` 单事务级联墓碑该书及其章节与记忆，并清理本地 `cloud-sync-meta` 中对应条目
