# Spec Delta

## Purpose

定义面向官方 `Tsukuyomi-backend`（`https://api.tsukuyomi.rozx.moe`）的前端零知识端到端加密云同步能力：包括客户端密钥派生与密文信封、邮箱 + 主密码零知识认证与 Recovery Key 恢复、Cloud-Backed Local-First 按章细粒度密文读写与本地热缓存增量同步、配额与 5 GB 全站只读熔断降级，以及 N 选 1 互斥同步方式设置与顶栏/自动同步统一联动。

## ADDED Requirements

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

前端 API 客户端与云同步 Store SHALL 对接 `Tsukuyomi-backend` 的 `/v1/auth/*` 与 `/v1/me/*` 接口，支持邮箱 OTP 注册、登录、Access Token 过期单飞自动刷新、本地解锁/锁定、修改主密码（仅重包 DEK）与 Recovery Key 无损恢复。

#### Scenario: 注册强制生成并展示 Recovery Key

- **WHEN** 用户在设置面板完成邮箱验证码注册
- **THEN** 客户端在本地生成随机 256-bit `vaultKey` 与 Recovery Key，向服务端仅提交 `authKey`、`wrappedVaultKey`、`recoveryAuthKey` 与 `recoveryWrappedVaultKey`，并在 UI 显式提示用户妥善保存 Recovery Key

#### Scenario: 登录与解包 DEK

- **WHEN** 用户输入邮箱与主密码执行登录
- **THEN** 客户端先请求 `POST /v1/auth/kdf-params` 获取盐与参数，本地派生 `authKey` 与 `wrappingKey`，调用 `POST /v1/auth/login` 后使用 `wrappingKey` 解包 `wrappedVaultKey` 驻留内存，并持久化非敏感会话元数据（不含主密码与明文 `vaultKey`）

#### Scenario: Access Token 过期单飞自动刷新

- **WHEN** 并发密文请求收到服务端 `401 TOKEN_EXPIRED`
- **THEN** API 客户端 SHALL 合并为单次 `POST /v1/auth/refresh` 请求刷新令牌并自动重放原请求；若刷新失败（如 `TOKEN_REUSE_DETECTED` 或 `TOKEN_REVOKED`）则清空本地活跃会话并通知用户重新登录

#### Scenario: 修改主密码不重加密密文库

- **WHEN** 已解锁用户执行修改主密码
- **THEN** 客户端仅使用新主密码派生新 `authKey` 与 `wrappingKey` 重包内存中的 `vaultKey`，调用 `POST /v1/auth/password/change`，不重传或重写任何密文库条目

#### Scenario: Recovery Key 无损恢复主密码

- **WHEN** 用户使用邮箱 + Recovery Key 执行恢复并设置新主密码
- **THEN** 客户端依次调用 `POST /v1/auth/recovery/verify` 获取 `recoveryWrappedVaultKey`、本地解包原 `vaultKey`、用新主密码重包并调用 `POST /v1/auth/recovery/complete`，恢复后原有密文库全部可读

### Requirement: Cloud-Backed Local-First 密文同步引擎

前端 SHALL 维护设备本地 IndexedDB `cloud-sync-meta` 仓库记录每条远端实体的 `version`、`seq`、`etag`、本地哈希与脏状态，实现冷启动 `bootstrap`、单调 `seq` 增量拉取、按章按需懒加载、按书预热记忆与批量推送；本地纯设备字段（`embeddings`、`full-text-indexes`、`task-queue`、`agentMcp`、`syncs` 等）MUST NOT 上传至云端。

#### Scenario: 新设备冷启动仅拉取元数据与单件配置

- **WHEN** `lastSyncedSeq === 0` 的已解锁设备执行冷启动拉取
- **THEN** 客户端调用 `GET /v1/vault/bootstrap`，解密并合并 `singleton:settings`、`singleton:ai_models`、`singleton:cover_history` 与所有 `book:<bookId>` 元数据，记录 `latestSeq`，而不一次性下载所有章节正文

#### Scenario: 单调增量流定向更新与章节热缓存失效

- **WHEN** 设备执行增量同步并调用 `GET /v1/vault/changes?since=<lastSyncedSeq>`
- **THEN** 对变更的 `singleton`、`book` 与 `memory` 条目立即拉取解密合并（保留本地已有记忆向量）；对变更的 `chapter` 条目仅在本地记录最新远端版本与待拉取标记（若本地无脏改则失效旧缓存，待打开章节时按需懒加载）；对 `deleted = true` 墓碑条目清理本地对应记录；若服务端返回 `resetRequired = true` 则自动回退执行 `bootstrap`

#### Scenario: 按章按需懒加载与 ETag 命中

- **WHEN** 用户打开本地缺失或已失效的章节
- **THEN** 客户端调用 `GET /v1/vault/books/:bookId/chapters/:chapterId`（如有本地 `etag` 则附带 `If-None-Match`），收到 `200` 时解密并写入本地 IndexedDB `chapter-contents` 热缓存，收到 `304` 时直接复用本地缓存

#### Scenario: 批量增量推送与 409 乐观锁冲突收敛

- **WHEN** 本地存在已修改或新建的条目需要推送至云端
- **THEN** 客户端按单批最多 50 项调用 `POST /v1/vault/batch`；若单条或批量返回 `409 CONFLICT` 并附带远端当前密文，客户端解密远端条目并与本地状态合并后以远端 `version` 作为新的 `expectedVersion` 重试写入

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
- **THEN** 认证表单仅展示登录/注册/恢复密钥模式切换、邮箱、验证码/恢复密钥（按模式）与主密码输入框，不展示任何后端 API 地址输入框，且所有认证与同步请求均发送至 `https://api.tsukuyomi.rozx.moe`

### Requirement: N 选 1 互斥同步方式与顶栏/自动同步联动

设置页「同步」标签页 SHALL 提供三选一（`不启用` / `Tsukuyomi Cloud` / `GitHub Gist`）的同步方式选择器，同一时刻仅允许一种同步方式生效，且 `syncProvider` 属于设备本地配置（MUST NOT 参与远端同步、备份导出，也不得被远端同步或快照恢复覆盖）。顶栏同步按钮、状态弹窗（`SyncStatusPanel`）与自动同步定时器（`useAutoSync`）SHALL 统一跟随当前激活的同步方式联动，所有新增文案 SHALL 同步提供 `zh-CN`、`zh-TW`、`en-US` 三语翻译并通过 `check:i18n` 校验。

#### Scenario: 设置页仅展示当前选中同步方式的配置面板

- **WHEN** 用户在设置页「同步」标签页在 `不启用`、`Tsukuyomi Cloud`、`GitHub Gist` 之间切换
- **THEN** 选 `不启用` 时仅显示已关闭提示并停用 Gist 与 Cloud；选 `Tsukuyomi Cloud` 时仅显示 `CloudSyncPanel`（未登录显示登录/注册/恢复表单，已登录未解锁显示主密码解锁面板，已解锁显示账号、额度、自动同步、立即同步与设备会话）并停用 Gist；选 `GitHub Gist` 时仅显示 Gist 配置、自动同步、立即同步、清理、修订历史与删除 Gist（不再展示冗余的「启用 Gist 同步」独立开关）并安全停用 Cloud

#### Scenario: 切走同步方式时保留凭证并保护云端未缓存数据完整性

- **WHEN** 用户从已登录的 `Tsukuyomi Cloud` 切换至 `不启用` 或 `GitHub Gist`
- **THEN** 系统立即锁定云端内存密钥并注销云端钩子、将未缓存章节与未预热记忆快照至设备本地 `incomplete:*` 标记后设 `account.enabled = false`（保留账号与同步游标以便切回后输入主密码恢复），且若存在未缓存云端数据则向用户展示警告并在后续导出或 Gist 上传时阻止生成残缺快照；从 `GitHub Gist` 切走时设 `gistSync.enabled = false` 并停止 Gist 自动同步，同时保留用户名、Token 与 Gist ID

#### Scenario: 顶栏状态、弹窗与自动同步随当前同步方式联动

- **WHEN** 应用当前选中的同步方式为 `Tsukuyomi Cloud` 且用户已登录
- **THEN** 应用启动时自动恢复云账号状态；未解锁时顶栏显示锁定状态且点击弹层支持直接输入主密码解锁；已解锁时顶栏显示同步/变更/同步中状态，弹层展示账户、空间配额、上次/下次同步时间与「立即云同步」按钮（不展示 Gist 专属的强制推送开关），且 `useAutoSync` 仅在已解锁、未触发 `storageWritePaused` 且自动同步间隔 > 0 时按间隔执行云同步，绝不触发 Gist 自动同步
