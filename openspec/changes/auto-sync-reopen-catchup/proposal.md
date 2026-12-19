# Proposal

## Why

启用自动同步（Tsukuyomi Cloud 或 GitHub Gist）后，关闭网页、切换后台或系统休眠超过一个同步间隔再重新打开或唤醒时，应用原先仅按固定周期 `setInterval` 重新等待一整轮间隔，不会检测距上次同步是否已逾期，也不会响应页面恢复可见与恢复联网事件。同时，`nextSyncTime` 脱离实际定时器、固定按 `lastSyncTime + syncInterval` 推导，`SyncNextTime` 又把未来或已过期时间戳传入面向过去时间的 `formatRelativeTime`，导致顶栏长期显示「已同步 | 即将」、同步面板同时出现「即将同步 / XX 分钟前」或「刚刚」等矛盾文案。

## What Changes

- **基于截止时刻的自动同步调度与逾期补跑（`useAutoSync`）**：
  - 将固定 `setInterval` 改为基于单次 `setTimeout` 的链式调度，并导出无副作用只读计划状态 `useAutoSyncScheduleState()`。
  - 重新打开网页或解锁密文库时按 `lastSyncTime + syncInterval` 计算剩余延迟：已逾期立即补跑；未到期按剩余时间对齐并夹紧至 `syncInterval` 防止系统时钟回拨拖长等待；从未同步过（`lastSyncTime <= 0`）或显式 `resetFromNow` 时等待一个完整间隔。
  - 无论单轮自动同步成功或失败，结束后均按 `Date.now() + syncInterval` 续约下一轮（在途同步期间若被停止、锁定、切方式或写熔断则丢弃续约）；保留并发锁及 `cloudStore.isBusy` / `isRestoringSyncSnapshot` 保护。
- **页面唤醒与网络恢复对账**：
  - 调度器活跃期间监听 `visibilitychange`（切回 `visible`）、`pageshow` 与 `online` 事件，按真实挂钟时间重新对账：越过计划时刻或上次离线同步失败后恢复联网时立即补跑；尚未到期时按剩余挂钟时间重设定时器，抵消操作系统休眠导致的定时器漂移。
- **手动同步完成顺延与设置项编辑恢复**：
  - 导出无副作用的 `notifyManualSyncCompleted()`（及 `rescheduleAutoSyncIfActive`），在手动 Cloud 同步或 Gist 同步成功后仅当调度器处于激活状态时从当前时刻顺延一个完整间隔；设置页手动同步/恢复后使用 `setupAutoSync({ resetFromNow: true })`，并在同步间隔输入框失焦（`@blur`）时恢复调度。
- **启动阶段本地数据迁移屏障与预加载门控**：
  - 在 `src/utils/indexed-db.ts` 提供单飞、会话幂等的 `ensureLocalStorageMigrated()`，由 `App.vue` 与 `MainLayout` 共同等待，确保旧版 `localStorage` 数据全量迁完后再加载各 Store。
  - `MainLayout` 挂载后先完成 `settings`、`books`、`aiModels`、`coverHistory` 预加载再初始化 `cloudStore` 并首次启动 `setupAutoSync()`；`useAutoSync` 对早期配置/解锁 watcher 做 `hasInitialized` 门控，避免逾期补跑在本地数据尚未读盘时抢跑。
- **统一计划时间来源与界面时钟刷新**：
  - `useSyncComputations().nextSyncTime` 在调度器对当前激活方式活跃时直接采用 `scheduledNextSyncTime`，仅在调度器未激活时回退到 `lastSyncTime + syncInterval`。
  - `SyncNextTime` 副标题改为展示未来计划的绝对时钟时刻（同日 `HH:mm`，跨日含月日），计划已到期时隐藏副标题，不再传入 `formatRelativeTime`。
  - `SyncStatusBody` 与 `useNowClock` 在 `visibilitychange` 恢复可见（及 `SyncStatusBody` 的 `nextSyncTime` 变化）时立即刷新当前时钟。

## Capabilities

### New Capabilities

- `auto-sync-scheduling`: 覆盖 Tsukuyomi Cloud 与 GitHub Gist 共用的自动同步截止时刻调度、重开/解锁逾期补跑、后台/休眠/恢复联网对账、失败安全续约、手动同步顺延、冷启动迁移与预加载门控，以及顶栏/同步面板的下次同步时间计算与展示。

### Modified Capabilities

<!-- 既有 `data-sync` 与 `sync-change-detection` 的手动同步、增量检测与共享执行器需求保持不变，无需修改。 -->

## Impact

- **核心调度与状态**：`src/composables/useAutoSync.ts`、`src/composables/useSyncPendingChanges.ts`、`src/composables/useCloudSyncActions.ts`、`src/composables/useGistUploadWithConflictCheck.ts`。
- **启动迁移与布局**：`src/utils/indexed-db.ts`、`src/App.vue`、`src/composables/main-layout/useMainLayoutShell.ts`。
- **界面展示与时钟**：`src/components/sync/SyncNextTime.vue`、`src/components/sync/SyncStatusBody.vue`、`src/components/settings/SyncSettingsTab.vue`、`src/composables/translation-progress/useNowClock.ts`。
- **测试**：`src/__tests__/use-auto-sync.test.ts`、`src/__tests__/use-sync-pending-changes.test.ts`、`src/__tests__/sync-status-body.ui.test.ts`、`src/__tests__/use-now-clock.ui.test.ts`、`src/__tests__/indexed-db-reset.test.ts`。
