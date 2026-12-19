# Design

## Context

详见 `proposal.md` 的背景说明。当前前端同时支持 `Tsukuyomi Cloud` 与 `GitHub Gist` 两种互斥同步方式（`resolveActiveSyncProvider` N 选 1），调度器 `useAutoSync` 为模块级单例，通常由 `MainLayout`（`useMainLayoutShell.ts`）统一启动与停止，而顶栏状态胶囊与同步状态面板通过 `useSyncComputations()`（`useSyncPendingChanges.ts`）读取状态与 `nextSyncTime`。应用启动时 `App.vue` 与 `MainLayout` 各自挂载并异步加载 IndexedDB Store，旧版本升级还涉及一次性的 `localStorage` → IndexedDB 迁移。

既有约束不变：

- `src/services/**` 不导入 `src/stores/*`；
- 自动同步与手动同步仍共用底层执行器（Gist 走 `useSyncExecutor`，Cloud 走 `cloudStore.syncNow()`），不改变既有同步协议与合并规则；
- 不允许在只读 UI 消费者中意外启动定时器或注册全局 watch。

## Goals / Non-Goals

**Goals:**

- 以真实截止时刻驱动自动同步，解决重开网页、解锁密文库、后台切回、系统休眠、离线失败恢复后不同步或下次同步时间停留在过去的问题。
- 让调度器与顶栏/同步状态面板共享单一计划时刻事实来源，且保持 UI 读侧零副作用。
- 保证冷启动逾期补跑严格发生在旧版 `localStorage` 迁移与全部同步相关本地 Store 预加载完成后，避免空库抢跑或遗漏旧数据迁移。
- 修正 `SyncNextTime` 副标题时间格式及页面切回可见时的时钟陈旧问题。

**Non-Goals:**

- 不改动 Gist 增量检测协议、Cloud E2EE 密文格式或冲突合并策略。
- 不改变同步间隔配置项的数据结构或默认值。
- 不引入 Service Worker / Background Sync API（浏览器标签页关闭期间不运行后台脚本，在重新打开或恢复可见时立即补跑即可）。

## Decisions

### 1. 用单次 `setTimeout` 链式调度替代固定 `setInterval`，并以代际号防在途续约竞态

- **决策**：在 `useAutoSync.ts` 中维护模块级 `autoSyncTimer`、`isSchedulerActive`、`scheduleGeneration`、`scheduledRunGen`、`lastAttemptFailed` 以及响应式的 `scheduledNextSyncTime` / `scheduledProvider`。每次通过 `armTimer(spec, delayMs, targetTime, gen)` 安排单次 `setTimeout`（延迟夹紧至 `0..2_147_483_647`），在 `runScheduledAutoSync(gen)` 结束后校验 `gen === scheduleGeneration && isSchedulerActive` 再按 `Date.now() + latestSpec.interval` 续约。
- **权衡**：相比 `setInterval`，单次链式 `setTimeout` 既天然支持首轮不等长延迟（立即补跑 `0ms` 或剩余时长 `dueAt - now`），又能在单轮同步耗时较长或失败时从完成时刻稳定顺延，且代际号可在锁定/停用/切换方式时安全丢弃在途同步完成后的续约，避免残留幽灵定时器。

### 2. 暴露无副作用的只读状态读取器与手动完成通知入口

- **决策**：独立导出 `useAutoSyncScheduleState()`（返回 `readonly(scheduledNextSyncTime)` 与 `readonly(scheduledProvider)`）与 `notifyManualSyncCompleted()`（仅当 `isSchedulerActive && activeRescheduleFromNow` 成立时触发 `setupAutoSync({ resetFromNow: true })`）。
- **替代方案**：直接在 `useSyncComputations` 或手动同步 composable 内调用 `useAutoSync()`。被否决的原因是 `useAutoSync()` 会注册全局配置 watcher 并依赖 `useSyncExecutor`，在独立组件渲染或单元测试中会引入意外副作用。

### 3. 生命周期事件按挂钟对账与离线失败后 `online` 即时重试

- **决策**：调度器激活时注册 `document.visibilitychange`（仅 `visible`）、`window.pageshow` 与 `window.online`，停用或 `cleanup()` 时全部注销。`reconcileAutoSyncTimer` 在无在途调度同步时比较 `Date.now()` 与 `scheduledNextSyncTime`：已越过计划时刻或 `online` 且 `lastAttemptFailed === true` 时立即以 `0ms` 补跑；未到期则按 `Math.min(target - now, spec.interval)` 重设 `setTimeout`，避免操作系统挂起导致定时器滞后。
- **权衡**：离线期间定时失败会先按常规 `interval` 推进计划时间（避免界面卡在「即将同步」并避免离线死循环重试），而一旦网络恢复触发 `online` 则立即重试，兼顾离线静默与联网即时性。

### 4. 冷启动迁移单飞屏障 + `MainLayout` 预加载 + `hasInitialized` 门控

- **决策**：
  - 在 `src/utils/indexed-db.ts` 新增单飞、会话幂等的 `ensureLocalStorageMigrated()`，共享同一个在途迁移 Promise 并在成功后写入 `sessionStorage['indexeddb-migration-done']`。`App.vue` 与 `useMainLayoutShell.ts` 在调用任意 Store `load*()` 之前均先 `await ensureLocalStorageMigrated()`。
  - `useMainLayoutShell.ts` 在 `onMounted` 中先等待 `settings`、`books`、`aiModels`、`coverHistory` 预加载完成，再执行 `cloudStore.initialize()` 与首次 `setupAutoSync()`。
  - `useAutoSync.ts` 使用 `hasInitialized` 门控顶层 `watch`：在 `MainLayout` 首次 `setupAutoSync()` 之前忽略配置/解锁状态变化。
- **替代方案**：在 `cloudStore.syncNow()` 内部自动预加载所有 Store。被否决的原因是会破坏现有云同步单元测试对 `syncNow()` 同步启动微任务时序和内存未标脏书库的既有假设；把数据就绪保证前移至应用壳层启动序列与迁移屏障更清晰且无回归风险。

### 5. `SyncNextTime` 绝对时钟副标题与 UI 时钟唤醒刷新

- **决策**：`SyncNextTime.vue` 不再向面向过去时间的 `formatRelativeTime` 传入未来或过期时间戳，改为在 `enabled && nextSyncTime && nextSyncTime > nowMs` 时按 `settingsStore.uiLocale` 渲染绝对时钟时刻（同日 `formatClockTime`，跨日含月日与时分），逾期时隐藏副标题。`SyncStatusBody.vue` 与 `useNowClock.ts` 监听 `visibilitychange` 并在切回 `visible` 时立即刷新当前时间戳（`SyncStatusBody` 同时监听 `nextSyncTime` 变化刷新 `nowMs`）。

## Risks / Trade-offs

- **旧版迁移失败重试语义**：`ensureLocalStorageMigrated()` 在迁移抛出异常时不写入 `indexeddb-migration-done` 并在 `finally` 清空在途 Promise，避免一次瞬时失败永久跳过迁移，同时捕获异常记录日志而不阻塞应用启动。
- **系统时钟大幅跳变**：时钟回拨时初始延迟与挂钟对账均夹紧在 `syncInterval` 内，时钟前跳时仅触发一次补跑并按新挂钟续约下一轮，不会出现负延迟或连环触发。
- **多标签页同时打开**：浏览器各标签页独立维护各自调度器，并发写入保护继续依赖远端 ETag / 乐观锁（Gist pseudo-CAS 与 Cloud 409 冲突合并）。
