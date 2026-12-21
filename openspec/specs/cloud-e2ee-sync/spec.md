# cloud-e2ee-sync Specification

## Purpose

定义面向官方 `Tsukuyomi-backend`（`https://api.tsukuyomi.rozx.moe`）的前端零知识端到端加密云同步能力：包括客户端密钥派生与密文信封、邮箱 + 主密码零知识认证与 Recovery Key 恢复、Cloud-Backed Local-First 按章细粒度密文读写与本地热缓存增量同步、配额与 5 GB 全站只读熔断降级，以及 N 选 1 互斥同步方式设置与顶栏/自动同步统一联动。

## Requirements

### Requirement: 零知识客户端密钥派生与密文信封

前端 SHALL 在浏览器/Electron 客户端侧完成全部密码学运算，明文主密码、`wrappingKey` 与解包后的 256-bit `vaultKey` MUST NEVER 发送给后端，也 MUST NEVER 以明文持久化至 IndexedDB 或 localStorage。每条入云载荷 SHALL 先做 UTF-8 JSON 序列化与 gzip 压缩，再用 `vaultKey` 执行 `AES-256-GCM` 加密，并通过 AAD 绑定 `userId:key:v<cipherVersion>`。

#### Scenario: 主密码派生与密钥拆分

- **WHEN** 客户端使用 `kdfAlg = "pbkdf2-sha256"`（默认 `iterations = 600000`）与随机 16 字节 `kdfSalt` 派生 `masterKey`
- **THEN** 系统通过 `HKDF-SHA256` 使用不同 domain info 分别派生出 32 字节 `authKey` 与 32 字节 `wrappingKey`，两者互不相等且相同输入结果确定

#### Scenario: 密文加解密与 AAD 篡改防替换

- **WHEN** 客户端使用 `vaultKey` 对某条目载荷（如 `chapter:book1:ch1`）执行加密
- **THEN** 使用相同 `vaultKey`、`userId`、`key`、`cipherVersion` 可完整解密还原原对象；若更换任意一项 AAD 参数（如把 `chapter:book1:ch1` 密文冒充为 `chapter:book1:ch2`）则解密 MUST 抛出错误

#### Scenario: Recovery Key 生成与包裹恢复

- **WHEN** 客户端生成 256-bit Recovery Key（Base32 分组可读字符串）并用其派生 `recoveryWrappingKey` 包裹 `vaultKey`
- **THEN** 用户后续输入忽略大小写/空白/分隔符的同一 Recovery Key 时 SHALL 成功解包还原相同的 256-bit `vaultKey`

### Requirement: 零知识账号注册、登录、会话刷新与恢复

前端 API 客户端与云同步 Store SHALL 对接 `Tsukuyomi-backend` 的 `/v1/auth/*` 与 `/v1/me/*` 接口，支持邮箱 OTP 注册、登录、Access Token 临期按需单飞预刷新与过期兜底重试、本地解锁/锁定、修改主密码（仅重包 DEK）与 Recovery Key 无损恢复。

#### Scenario: 注册强制生成并展示 Recovery Key

- **WHEN** 用户在设置面板完成邮箱验证码注册
- **THEN** 客户端在本地生成随机 256-bit `vaultKey` 与 Recovery Key，向服务端仅提交 `authKey`、`wrappedVaultKey`、`recoveryAuthKey` 与 `recoveryWrappedVaultKey`，并在 UI 显式提示用户妥善保存 Recovery Key

#### Scenario: 登录与解包 DEK

- **WHEN** 用户输入邮箱与主密码执行登录
- **THEN** 客户端先请求 `POST /v1/auth/kdf-params` 获取盐与参数，本地派生 `authKey` 与 `wrappingKey`，调用 `POST /v1/auth/login` 后使用 `wrappingKey` 解包 `wrappedVaultKey` 驻留内存，记录 Access Token 及其基于相对 `accessTokenExpiresIn` 计算的过期时间，并持久化非敏感会话元数据（不含主密码与明文 `vaultKey`）

#### Scenario: Access Token 临期按需单飞预刷新

- **WHEN** 已认证请求准备发出且当前存在可用刷新凭据（`refreshToken` 或 `useCookie`），但内存 Access Token 缺失、已过期或剩余有效期进入预刷新缓冲窗口（默认提前 60 秒，并受签发 TTL 半衰期上限约束以避免短 TTL 死循环）
- **THEN** API 客户端 SHALL 在发出业务请求前将并发请求合并为单次 `POST /v1/auth/refresh` 刷新令牌并更新内存令牌与过期时间，再携带新令牌发出业务请求，整个过程业务接口 MUST NOT 触发 `401 TOKEN_EXPIRED`；若未显式提供过期时间戳且 Access Token 为标准 JWT，客户端 SHALL 回退解析其 `exp`（及可选 `iat`）声明用于临期判断

#### Scenario: Access Token 过期单飞自动刷新

- **WHEN** 并发密文请求绕过临期预判（如无过期信息的令牌、时钟回拨或令牌提前失效）而收到服务端 `401 TOKEN_EXPIRED`
- **THEN** API 客户端 SHALL 合并为单次 `POST /v1/auth/refresh` 请求刷新令牌并自动重放原请求（若飞行中令牌已被同行并发请求刷新为新令牌且未临期，则直接携带新令牌重放而不再重复调用刷新接口）；若刷新接口返回终端鉴权失败（`401` 如 `TOKEN_REUSE_DETECTED`/`TOKEN_REVOKED`/`TOKEN_EXPIRED` 或 `403`）则清空本地活跃会话并通知用户重新登录

#### Scenario: 临期预刷新遭遇瞬时故障时保留会话并降级继续

- **WHEN** 临期预刷新期间 `POST /v1/auth/refresh` 因网络异常、`429` 或 `5xx` 等非终端鉴权错误失败
- **THEN** API 客户端 MUST NOT 触发 `onAuthInvalidated` 清空本地会话；若当前 Access Token 尚未真正到达过期时刻且请求未被中止，客户端 SHALL 回退使用当前仍有效的 Access Token 发出本次业务请求；若令牌已真正过期或本就缺失，则保留本地会话并将该瞬时错误向上抛出

#### Scenario: 登出请求按范围避免多余刷新或过期 Bearer 401

- **WHEN** 客户端执行单设备登出（`all` 为 `false`）且已具备 `refreshToken` 或 Cookie 凭据，但 Access Token 缺失或已进入临期窗口
- **THEN** 客户端 SHALL 不发起前置 `/v1/auth/refresh` 也不附带即将过期/已过期的 `Authorization` 请求头，直接提交登出请求由服务端凭刷新凭据吊销会话；当执行全设备登出（`all: true`）且具备刷新凭据时，客户端 SHALL 在 Access Token 缺失或临期时先预刷新获取有效 Bearer 再提交登出

#### Scenario: 修改主密码不重加密密文库

- **WHEN** 已解锁用户执行修改主密码（无论当前会话是通过主密码解包还是本机自动恢复解锁）
- **THEN** 客户端使用用户输入的当前主密码派生原 `authKey` 与 `wrappingKey` 解包 `wrappedVaultKey` 还原原始 DEK，再使用新主密码派生新 `authKey` 与 `wrappingKey` 重包该 DEK，调用 `POST /v1/auth/password/change`，同步更新内存 Access Token 及其过期时间，不重传或重写任何密文库条目

#### Scenario: Recovery Key 无损恢复主密码

- **WHEN** 用户使用邮箱 + Recovery Key 执行恢复并设置新主密码
- **THEN** 客户端依次调用 `POST /v1/auth/recovery/verify` 获取 `recoveryWrappedVaultKey`、本地解包原 `vaultKey`、用新主密码重包并调用 `POST /v1/auth/recovery/complete`，恢复后同步记录新会话 Access Token 过期时间且原有密文库全部可读

### Requirement: 本机受保护持久化解锁（在此设备保持解锁）

在不破坏对服务端零知识前提下，客户端 SHALL 默认开启「在此设备保持解锁」（`rememberDeviceUnlock`，用户可在登录、解锁与账号设置页关闭或重新开启）：Electron 桌面端优先通过受信任主窗口 IPC 调用操作系统 `safeStorage` 加密保存 DEK（若 OS 钥匙串不可用或仅 `basic_text` 则降级）；Web 端及降级路径 SHALL 将 DEK 导入为不可导出（`extractable: false`）WebCrypto `CryptoKey` 直接通过 Structured Clone 存入 IndexedDB `cloud-sync-meta`（`key = 'device-unlock'`）。明文主密码与明文 DEK 原始字节 MUST NEVER 写入 IndexedDB 或 localStorage。

#### Scenario: 刷新或重启后自动恢复解锁态且不重复索要主密码

- **WHEN** 已启用「在此设备保持解锁」的用户登录、注册或本地解锁 Tsukuyomi Cloud 后刷新页面或重启应用
- **THEN** `cloudStore.initialize()` SHALL 在启动时通过 `CloudDeviceKeyService` 自动恢复受保护的本机密钥并进入已解锁状态（无需再次输入主密码），自动绑定云端按需加载/删书钩子并允许后台自动同步继续运行

#### Scenario: 主动锁定、关闭保持解锁、切换离开或登出时立即清除本机解锁密钥

- **WHEN** 用户主动点击「立即锁定」、在设置中关闭「在此设备保持解锁」、将同步方式从 `Tsukuyomi Cloud` 切换至 `不启用`/`GitHub Gist`，或执行登出
- **THEN** 系统 SHALL 立即清理 IndexedDB 中的 `device-unlock` 记录；其中主动锁定、切走与登出还 SHALL 同步释放内存密钥并解除云端钩子，刷新页面后保持锁定态直至用户重新输入主密码解锁

#### Scenario: Electron safeStorage IPC 守卫与异常密钥优雅降级

- **WHEN** 非受信任来源或非 32 字节密钥载荷尝试调用 Electron `cloud-vault-key:*` IPC，或本机存储的 `device-unlock` 记录存在 `userId` 不匹配、OS 钥匙串解密失败或结构损坏
- **THEN** 主进程 IPC MUST 拒绝非受信任发送者与非法载荷；渲染进程在加载失败或 `userId` 不匹配时 SHALL 自动清理失效的 `device-unlock` 记录并平滑回退至锁定态，不得阻塞应用启动或抛出未捕获异常

### Requirement: Cloud-Backed Local-First 密文同步引擎

前端 SHALL 维护设备本地 IndexedDB `cloud-sync-meta` 仓库记录每条远端实体的 `version`、`seq`、`etag`、`ciphertextSha256`、本地哈希与脏状态，以及书籍已知远端章节集合（`remoteChapterIds`），实现冷启动 `bootstrap`、单调 `seq` 增量拉取、按章按需懒加载、按书预热记忆、批量推送以及批量导出补齐；本地纯设备字段（`embeddings`、`full-text-indexes`、`task-queue`、`agentMcp`、`syncs`、`syncProvider`、`lastOpenedSettingsTab`、`memoryInjection.embeddingModelCached` 等）MUST NOT 上传至云端，也不得在写入时污染 `settings.lastEdited`。

#### Scenario: 新设备冷启动仅拉取元数据与单件配置

- **WHEN** `lastSyncedSeq === 0` 的已解锁设备执行冷启动拉取
- **THEN** 客户端调用 `GET /v1/vault/bootstrap`，解密并合并 `singleton:settings`、`singleton:ai_models`、`singleton:cover_history` 与所有 `book:<bookId>` 元数据，记录 `latestSeq`，而不一次性下载所有章节正文

#### Scenario: 新设备冷启动利用服务端计数跳过零记忆与零章节冗余探测

- **WHEN** `lastSyncedSeq === 0` 的已解锁设备执行 `bootstrapFromCloud()`，且后端返回 `bookChapterCounts` 与 `bookMemoryCounts`
- **THEN** 对 `bookMemoryCounts` 中不存在或计数为 0 的书籍，客户端 SHALL 直接标记 `memoriesHydrated = true`；对 `bookChapterCounts` 中不存在或计数为 0 的书籍，客户端 SHALL 直接标记 `chaptersReconciled = true` 且 `remoteChapterIds = []`；当老版本后端未返回计数字段时，客户端 SHALL 回退保持 `memoriesHydrated = false` 与 `chaptersReconciled = false`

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
- **THEN** 若该章不属于当前账号的 `incomplete:<bookId>` 待补齐清单，客户端 SHALL 在当前会话同步周期内记住该章远端缺失状态，同一同步周期内后续普通读取直接返回 `undefined` 而不再重复发 `GET 404`；下一次完成远端增量拉取（`pullChanges` / `bootstrapFromCloud`）或会话重置后自动清除该缺失缓存；此外，若所属书籍未处于冷启动待对账态（`bookMeta.chaptersReconciled !== false`）且 `bookMeta.bookChapterIds` 不包含该章且未命中 `incomplete` 标记，直接返回 `undefined`；导出/备份补齐路径（`ensureFullLocalDataForExport`）SHALL 始终绕过本地缓存短路与会话缺失缓存执行真实远端核验

#### Scenario: 导出与快照补齐使用远端章节清单差分与 batch-get 批量拉取并批量落盘

- **WHEN** 已解锁设备调用 `ensureFullLocalDataForExport(books)`（用于全量备份导出、单书导出、Gist 上传前补齐或切换前全量缓存）
- **THEN** 客户端 SHALL 使用单事务可读性校验确定本地已存且可解析正文的章节（空内容或损坏 JSON 记录视作缺失并进入补齐或中止），并按书先调用 `GET /v1/vault/books/:bookId/chapters` 获取云端实际活跃章节元数据：
  - 若某章不在云端活跃章节清单中（如未抓取正文的目录章或空白章），客户端 SHALL 跳过网络下载且不报错中止，并清理该章残留的 `remoteNeedsFetch` 与同账号 `incomplete` 标记；
  - 若某章在本地已有可解析正文且本地同步记录的 `version`（及可得时的 `ciphertextSha256` / `etag`）与云端一致，客户端 SHALL 跳过密文下载，仅清除 `remoteNeedsFetch` 与同账号 `incomplete` 标记；
  - 对云端存在且本地缺失、损坏或版本落后的章节，客户端 SHALL 通过 `POST /v1/vault/batch-get`（单批最多 50 项并处理 `truncatedKeys`）分批拉取密文、与本地漂移正文按需合并、按批单事务批量写入 IndexedDB 并统一触发单次派生维护，同时持久化 `etag` 与 `ciphertextSha256` 并向调用方汇报章节补齐进度；
  - 若服务端返回 404 不支持 `/chapters` 或 `/batch-get`，客户端 SHALL 平滑降级至单条 `GET /v1/vault/items/:key` 拉取

#### Scenario: 推送与对账持久化密文摘要与远端章节清单

- **WHEN** 客户端完成批量推送（`POST /v1/vault/batch`）、冷启动对账（`batch-get`）或增量变更消费
- **THEN** 客户端 SHALL 在 `cloud-sync-meta` 中同步记录条目的 `ciphertextSha256` 与规范 `etag`，并维护书籍的 `remoteChapterIds`（推送成功或远端新增章节时纳入，删除时移除），避免后续 `bootstrap` 复核或导出补齐时因缺少校验摘要而重复下载已有密文

#### Scenario: 完整性标记精准快照、可刷新清理且跨账号严格隔离

- **WHEN** 系统执行 `deactivateForProviderSwitch`、`clearLocalSession` 或 `clearRemoteVault` 前快照 `incomplete:<bookId>`，或执行设置快照导入 / Gist 快照完整恢复
- **THEN** 对于属于当前账号的书籍，客户端 SHALL 仅将真正需要从云端补齐的章节（`remoteNeedsFetch = true`、已确认入云但本地无有效正文的章节、或尚未获悉远端章节清单时的云端目录缺正文项）与 `memoriesHydrated === false` 记入 `incomplete:<bookId>`，绝不将本地未上云的空章节误记为未完整；若同账号下某书当前已全部完整，客户端 SHALL 删除该书过期的 `incomplete:<bookId>` 标记而非永久保留；归属其他账号（`ownerUserId` 不匹配）的 `incomplete:<bookId>` 标记 MUST 继续保留不被误清；导入快照或 Gist 完整恢复后，客户端 SHALL 按实际恢复的数据分区清理 `incomplete:<bookId>` 标记（导入 `novels` 但省略 `memories` 时清空残留章节缺失并移除已删书籍标记，同时为仍留在书库中的书籍保留 `memoriesMissing: true`）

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

### Requirement: 配额可视化与 5 GB 全站只读熔断降级

当服务端因个人配额或全站 5 GB 硬熔断返回 `507 USER_QUOTA_EXCEEDED` 或 `507 GLOBAL_STORAGE_LIMIT_REACHED` 时，前端 SHALL 优雅降级为只读拉取与本地离线可编辑状态，绝不丢失本地更改。

#### Scenario: 全站 5 GB 熔断触发时的写入保护

- **WHEN** 推送云端收到 `507 GLOBAL_STORAGE_LIMIT_REACHED` 或 `/v1/me` 返回 `storageWritePaused = true`
- **THEN** 云同步 Store 标记 `storageWritePaused = true` 并在设置面板展示明确提示，待推送的脏条目保留在本地队列不丢弃，且读取与删除远端数据仍可正常执行

### Requirement: 单一官方后端与无冗余地址配置

Tsukuyomi Cloud 前端客户端 SHALL 固定连接唯一官方后端（`https://api.tsukuyomi.rozx.moe`），设置页认证表单 MUST NOT 展示后端服务地址输入框或自建节点配置项。

#### Scenario: 未登录认证表单不包含后端地址字段

- **WHEN** 用户在设置页选择 Tsukuyomi Cloud 且尚未登录
- **THEN** 认证表单仅展示登录/注册/恢复密钥模式切换、邮箱、验证码/恢复密钥（按模式）、主密码输入框与「在此设备保持解锁」开关，不展示任何后端 API 地址输入框，且所有认证与同步请求均发送至 `https://api.tsukuyomi.rozx.moe`

### Requirement: N 选 1 互斥同步方式与顶栏/自动同步联动

设置页「同步」标签页 SHALL 提供三选一（`不启用` / `Tsukuyomi Cloud` / `GitHub Gist`）的同步方式选择器，同一时刻仅允许一种同步方式生效，且 `syncProvider` 属于设备本地配置（MUST NOT 参与远端同步、备份导出，也不得被远端同步或快照恢复覆盖）。顶栏同步按钮、状态弹窗（`SyncStatusPanel`）与自动同步定时器（`useAutoSync`）SHALL 统一跟随当前激活的同步方式联动，所有新增文案 SHALL 同步提供 `zh-CN`、`zh-TW`、`en-US` 三语翻译并通过 `check:i18n` 校验。

#### Scenario: 设置页仅展示当前选中同步方式的配置面板

- **WHEN** 用户在设置页「同步」标签页在 `不启用`、`Tsukuyomi Cloud`、`GitHub Gist` 之间切换
- **THEN** 选 `不启用` 时仅显示已关闭提示并停用 Gist 与 Cloud；选 `Tsukuyomi Cloud` 时仅显示 `CloudSyncPanel`（未登录显示登录/注册/恢复表单，已登录未解锁显示主密码解锁面板，已解锁显示账号、额度、保持解锁开关、自动同步、立即同步与设备会话）并停用 Gist；选 `GitHub Gist` 时仅显示 Gist 配置、自动同步、立即同步、清理、修订历史与删除 Gist（不再展示冗余的「启用 Gist 同步」独立开关）并安全停用 Cloud

#### Scenario: 切走同步方式时保留凭证并保护云端未缓存数据完整性

- **WHEN** 用户从已登录的 `Tsukuyomi Cloud` 切换至 `不启用` 或 `GitHub Gist`
- **THEN** 系统立即锁定云端内存密钥、清除本机持久化解锁记录并注销云端钩子、将精准计算后的未缓存章节与未预热记忆快照至设备本地 `incomplete:*` 标记后设 `account.enabled = false`（保留账号与同步游标以便切回后输入主密码恢复），且若存在未缓存云端数据则向用户展示警告；从 `GitHub Gist` 切走时设 `gistSync.enabled = false` 并停止 Gist 自动同步，同时保留用户名、Token 与 Gist ID

#### Scenario: 从已解锁 Tsukuyomi Cloud 切走时发现真实未缓存云端数据提供弹窗选择

- **WHEN** 用户在设置页将同步方式从已解锁的 `Tsukuyomi Cloud` 切换至 `不启用` 或 `GitHub Gist`
- **THEN** 系统 SHALL 先核验本机是否存在真实的未缓存云端章节或未预热记忆（必要时按书调用轻量 `GET /v1/vault/books/:bookId/chapters` 核实）：
  - 若无真实缺失数据，系统 SHALL 直接安全停用云同步并完成切换（不写入任何 `incomplete:*` 标记也不弹冗余警告）；
  - 若存在真实缺失数据，系统 SHALL 弹出交互确认对话框展示受影响书籍/章节/记忆摘要，提供「批量拉齐后再切换」（执行批量拉取并展示实时进度，拉齐并清空 `incomplete:*` 后自动完成切换）、「直接切换（仅保留本机已有数据）」（锁定云密钥、写入精确 `incomplete:*` 并切换）与「取消」三个选项

#### Scenario: 非 Cloud 或锁库状态下导出或手动 Gist 同步遇到未完整标记支持用户确认后继续

- **WHEN** 当前未启用 Tsukuyomi Cloud、云端密文库已锁定或存在归属他账号的 `incomplete:*` 标记，且用户手动触发全量数据导出、单书 JSON 导出或手动 Gist 同步/强制推送
- **THEN** 底层 `ensureFullLocalDataForExport` 在默认参数下 SHALL 抛出包含缺漏摘要的结构化 `CloudIncompleteDataError`（保障后台自动同步不会静默上传残缺快照）；手动 UI 入口捕获该错误后 SHALL 弹出确认对话框展示缺漏书籍与数量，允许用户选择「仍然继续（仅使用本机已有数据）」（并可选勾选「同时清除残留的未完整标记」以解除后续重复提示）或「取消」；此外，设置页在非 Cloud 模式下若检测到本机存在残留 `incomplete:*` 标记，SHALL 展示可见提示并提供一键清除残留标记操作

#### Scenario: 顶栏状态、弹窗与自动同步随当前同步方式联动

- **WHEN** 应用当前选中的同步方式为 `Tsukuyomi Cloud` 且用户已登录
- **THEN** 应用启动时自动恢复云账号与（若启用保持解锁）本机解锁状态；未解锁时顶栏显示锁定状态且点击弹层支持直接输入主密码解锁；已解锁时顶栏显示同步/变更/同步中状态，弹层展示账户、空间配额、上次/下次同步时间与「立即云同步」按钮（不展示 Gist 专属的强制推送开关），且 `useAutoSync` 仅在已解锁、未触发 `storageWritePaused` 且自动同步间隔 > 0 时按间隔执行云同步，绝不触发 Gist 自动同步
