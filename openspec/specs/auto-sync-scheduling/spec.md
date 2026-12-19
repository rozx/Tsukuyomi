# auto-sync-scheduling Specification

## Purpose

定义 Tsukuyomi Cloud 与 GitHub Gist 共用的自动同步调度语义与时间展示规范：包括基于截止时刻的链式定时器与重开/解锁逾期补跑、后台/休眠/恢复联网时的真实挂钟对账、成功与失败后的安全续约及并发保护、手动同步顺延、冷启动旧数据迁移屏障与本地 Store 预加载门控，以及顶栏与同步状态面板的统一计划时间来源与时钟刷新。

## Requirements

### Requirement: 基于截止时刻的自动同步调度与逾期补跑

`useAutoSync` SHALL 使用单次 `setTimeout` 链式调度（单次延迟夹紧在 32 位有符号整数毫秒上限 `2_147_483_647` 以内）替代固定周期 `setInterval`，并仅对当前唯一激活且满足运行条件的同步方式生效（`cloud` 需 `account.enabled && isUnlocked && !storageWritePaused && syncInterval > 0`；`gist` 需 `enabled && syncInterval > 0`；其余状态与 `none` MUST 保持停用）。启动或重算调度时 SHALL 基于 `lastSyncTime + syncInterval` 与当前挂钟 `Date.now()` 计算初始等待时长。

#### Scenario: 重新打开网页或解锁时已逾期则立即补跑

- **WHEN** 当前激活同步方式为 `cloud`（已解锁且未写熔断）或 `gist`（已启用），且 `lastSyncTime > 0` 并满足 `lastSyncTime + syncInterval <= Date.now()`
- **THEN** `setupAutoSync()` SHALL 以 `0ms` 延迟立即安排补跑同步，并在该轮同步结束后将 `scheduledNextSyncTime` 推进至 `Date.now() + syncInterval`

#### Scenario: 重新打开网页但尚未到期时按剩余时间对齐

- **WHEN** 当前激活同步方式满足调度条件且 `lastSyncTime > 0`、`lastSyncTime + syncInterval > Date.now()`
- **THEN** `setupAutoSync()` SHALL 按剩余时间 `lastSyncTime + syncInterval - Date.now()` 安排下一次同步（而非重新等待一个完整的 `syncInterval`），触发完成后再按完整 `syncInterval` 续约

#### Scenario: 系统时钟回拨时夹紧等待时长

- **WHEN** `lastSyncTime` 晚于当前系统时间 `Date.now()`（时钟回拨）
- **THEN** 计算出的初始等待时长 MUST 夹紧至不超过 `syncInterval`，避免同步被无限推迟

#### Scenario: 首次从未同步或显式重置时等待完整间隔

- **WHEN** `lastSyncTime <= 0` 或调用方显式传入 `setupAutoSync({ resetFromNow: true })`
- **THEN** 调度器 SHALL 从当前时刻起等待一个完整的 `syncInterval`，不触发立即补跑

#### Scenario: 高频状态字段不重置定时器而关键配置变更重算调度

- **WHEN** `lastSyncTime`、`knownRemoteHashes` 等高频同步状态字段发生变化
- **THEN** 调度器 SHALL NOT 重置现有定时器
- **WHEN** 激活同步方式、启用开关、同步间隔、云端解锁态或 `storageWritePaused` 状态发生变化（且已完成首次初始化）
- **THEN** 调度器 SHALL 自动按最新配置重新计算定时器或在条件不再满足时停止调度

### Requirement: 单轮同步结束后安全续约与并发保护

每轮由调度器触发的自动同步在执行结束后（无论成功或失败），只要调度器仍处于激活状态且调度代际号（`scheduleGeneration`）未被停用/重建变更，SHALL 按 `Date.now() + syncInterval` 续约下一轮；在途同步期间若调度器被停止、锁定、切换方式或触发写熔断，结束后 MUST 丢弃续约。执行前 MUST 尊重并发锁与互斥状态（Gist 跳过 `isSyncing` / `isRestoringSyncSnapshot`，Cloud 跳过 `isSyncing` / `isBusy`）。

#### Scenario: 自动同步失败后仍推进下一轮计划时刻

- **WHEN** 逾期补跑或定时触发的自动同步抛出异常或返回失败
- **THEN** 调度器 SHALL 记录最近一次尝试失败标记（`lastAttemptFailed = true`），且仍将 `scheduledNextSyncTime` 推进到 `Date.now() + syncInterval` 并武装下一次定时器，不得停留在过期时刻

#### Scenario: 在途同步期间锁定或停用时放弃续约

- **WHEN** 一轮自动同步正在执行期间，用户锁定云端密文库、关闭同步、切换同步方式、触发 `storageWritePaused` 或调用 `stopAutoSync()`
- **THEN** 调度器 SHALL 立即清空 `scheduledNextSyncTime` 并递增代际号；待该在途同步 Promise 结束时 MUST NOT 武装新的定时器

#### Scenario: 修订恢复或并发繁忙期间跳过自动同步

- **WHEN** 自动同步触发时 Gist 处于 `isRestoringSyncSnapshot` / `isSyncing` 状态，或 Cloud 处于 `isSyncing` / `isBusy` 状态
- **THEN** 调度器 SHALL 跳过本次底层同步调用，不产生并发写入冲突，并在结束后继续按下一轮间隔维持调度

### Requirement: 页面唤醒与网络恢复时的挂钟对账

调度器处于激活状态期间 SHALL 监听 `document` 的 `visibilitychange`（仅处理 `visibilityState === 'visible'`）、`window` 的 `pageshow` 与 `window` 的 `online` 事件，在停用或清理时完整注销监听。收到上述事件且当前无在途调度同步时，SHALL 按真实挂钟 `Date.now()` 对账并重设滞后定时器或立即补跑。

#### Scenario: 后台或休眠恢复可见且已越过计划时刻时立即补跑

- **WHEN** 调度器激活期间标签页切回 `visible` 或触发 `pageshow`，且真实挂钟满足 `Date.now() >= scheduledNextSyncTime`
- **THEN** 调度器 SHALL 立即以 `0ms` 延迟补跑自动同步，并在完成后刷新下一轮计划时刻

#### Scenario: 恢复可见但尚未到期时按真实挂钟重设剩余延迟

- **WHEN** 标签页切回 `visible` 或触发 `pageshow` 时 `Date.now() < scheduledNextSyncTime`
- **THEN** 调度器 SHALL 按 `Math.min(scheduledNextSyncTime - Date.now(), syncInterval)` 重新武装单次定时器，抵消系统休眠导致的单调时钟滞后

#### Scenario: 离线同步失败后恢复联网立即重试

- **WHEN** 上一轮自动同步因离线或网络异常失败（`lastAttemptFailed === true`）且已排程至下一轮间隔，随后浏览器触发 `window` `online` 事件
- **THEN** 调度器 SHALL 立即安排补跑重试而无需等待剩余间隔；重试成功后清除失败标记并恢复常规周期

### Requirement: 手动同步完成顺延与同步间隔编辑恢复

`useAutoSync` SHALL 导出无副作用的 `notifyManualSyncCompleted()`（以及实例方法 `rescheduleAutoSyncIfActive()`），仅在自动同步调度器已激活时将下一次自动同步顺延为 `Date.now() + syncInterval` 并清除失败标记；调度器未激活时 MUST 为空操作且不启动任何定时器或注册 watcher。手动 Cloud 同步、手动 Gist 同步及设置页手动同步/恢复成功后 SHALL 顺延自动同步；设置页同步间隔输入框聚焦暂停自动同步后，失焦时 SHALL 恢复调度。

#### Scenario: 调度器激活时手动同步成功顺延下一次自动同步

- **WHEN** 自动同步调度器处于激活状态，用户完成一次手动 Cloud 同步或手动 Gist 同步
- **THEN** 系统 SHALL 调用 `notifyManualSyncCompleted()` 或 `setupAutoSync({ resetFromNow: true })`，将 `scheduledNextSyncTime` 顺延至当前时刻起算的一个完整 `syncInterval`，并取消旧定时器

#### Scenario: 调度器未激活时手动同步通知无副作用

- **WHEN** 自动同步调度器尚未启动或已停止，调用 `notifyManualSyncCompleted()`
- **THEN** 调用 SHALL 直接返回，不创建定时器、不修改 `scheduledNextSyncTime`，也不注册生命周期监听

#### Scenario: 同步间隔输入框失焦后恢复调度

- **WHEN** 用户在设置页聚焦 Gist 同步间隔输入框（触发 `stopAutoSync`）后未修改数值直接失焦（`@blur`）
- **THEN** 输入框失焦回调 SHALL 调用 `setupAutoSync()` 恢复自动同步调度，不导致自动同步被永久停用

### Requirement: 启动阶段旧数据迁移屏障与本地 Store 预加载门控

`src/utils/indexed-db.ts` SHALL 提供单飞、会话幂等的 `ensureLocalStorageMigrated()` 屏障函数，供 `App.vue` 与 `MainLayout` 共享等待，确保旧版 `localStorage` 数据（书籍、AI 模型、设置、封面历史）全部迁移至 IndexedDB 后再加载各 Store。`MainLayout` SHALL 在预加载 `settings`、`books`、`aiModels`、`coverHistory` 完成后再执行 `cloudStore.initialize()` 与首次 `setupAutoSync()`；`useAutoSync` 的响应式配置监听在首次 `setupAutoSync()` 调用前 MUST 保持门控，防止提前抢跑补同步。

#### Scenario: 并发启动迁移单飞去重且阻塞 Store 预加载直至迁完

- **WHEN** 应用启动时 `App.vue` 与 `MainLayout` 并发调用 `ensureLocalStorageMigrated()`，且当前会话尚未写入 `indexeddb-migration-done` 标记
- **THEN** `migrateFromLocalStorage()` SHALL 仅执行一次，两个调用方均等待该同一次迁移全部写完书籍、AI 模型、设置与封面历史并写入会话完成标记后再放行 Store 的 `load*()`，避免某 Store 过早读到空表并锁定 `isLoaded = true`

#### Scenario: 首次初始化完成前的早期解锁不抢跑补同步

- **WHEN** 在 `MainLayout` 完成本地 Store 预加载并首次调用 `setupAutoSync()` 之前，子组件触发了 `cloudStore.isUnlocked` 变为 `true`
- **THEN** `useAutoSync` 的 watcher MUST 忽略该早期变化而不触发补同步；待首次 `setupAutoSync()` 完成后，后续手动解锁逾期云账号 SHALL 立即触发逾期补跑

### Requirement: 统一计划同步时间计算与界面时钟展示

`useAutoSync` SHALL 导出无副作用的只读状态读取器 `useAutoSyncScheduleState()`。`useSyncComputations().nextSyncTime` 在调度器对当前激活方式活跃且存在 `scheduledNextSyncTime` 时 MUST 优先返回 `scheduledNextSyncTime`，仅在调度器未激活时回退至 `lastSyncTime + syncInterval`。`SyncNextTime` 副标题 SHALL 仅在计划时间晚于当前时刻时展示格式化绝对时钟时刻，不得将未来或逾期时间戳传入 `formatRelativeTime`。`SyncStatusBody` 与 `useNowClock` SHALL 在页面恢复可见时立即刷新当前时钟。

#### Scenario: 顶栏与同步面板优先读取真实调度计划时刻

- **WHEN** `useAutoSync` 已为当前激活同步方式（`cloud` 或 `gist`）建立调度（例如逾期补跑或失败续约后）
- **THEN** `useSyncComputations().nextSyncTime` SHALL 返回 `scheduledNextSyncTime`，不再被陈旧的 `lastSyncTime + syncInterval` 拖留在过去

#### Scenario: 下次同步时间副标题展示未来时刻且逾期时不显示过去相对时间

- **WHEN** `SyncNextTime` 接收到 `enabled = true` 且 `nextSyncTime > nowMs`
- **THEN** 主文案展示剩余倒计时（如「X 分钟后」/「X 小时后」/「即将同步」），副标题展示格式化绝对时钟时刻（同日 `HH:mm`，跨日含月日与时分），不出现「刚刚」
- **WHEN** `SyncNextTime` 接收到 `enabled = true` 且 `nextSyncTime <= nowMs`
- **THEN** 主文案展示「即将同步」，副标题隐藏，不出现「XX 分钟前」等过去相对时间

#### Scenario: 页面恢复可见或计划时间变化时界面时钟立即刷新

- **WHEN** 标签页从后台切回 `visible`（或 `SyncStatusBody` 中的 `nextSyncTime` 发生变化）
- **THEN** `SyncStatusBody` 的 `nowMs` 与处于激活态的 `useNowClock` 的 `now` SHALL 立即更新为当前 `Date.now()`，无需等待下一个轮询滴答
