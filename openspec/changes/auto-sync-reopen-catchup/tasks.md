# Tasks

## 1. 自动同步截止时刻调度与生命周期对账（TDD）

- [x] 1.1 在 `src/__tests__/use-auto-sync.test.ts` 编写失败测试覆盖重开/解锁逾期立即补跑（Cloud 与 Gist）、未到期按剩余时间对齐、系统时钟回拨夹紧、失败后推进下一轮计划时刻、页面恢复可见对账、离线失败后 `online` 即时重试、在途锁定不续约与初始化前早期解锁门控；将 `src/composables/useAutoSync.ts` 重构为链式 `setTimeout` 调度并导出 `useAutoSyncScheduleState()` 与 `notifyManualSyncCompleted()`，确认 `use-auto-sync.test.ts` 全部转绿
- [x] 1.2 在 `src/composables/useCloudSyncActions.ts`、`src/composables/useGistUploadWithConflictCheck.ts` 与 `src/components/settings/SyncSettingsTab.vue` 接入手动同步完成顺延（`notifyManualSyncCompleted()` / `setupAutoSync({ resetFromNow: true })`）及同步间隔输入框 `@blur` 恢复调度，确认手动同步与失焦恢复路径通过单测与代码检查

## 2. 冷启动旧数据迁移屏障与本地 Store 预加载（TDD）

- [x] 2.1 在 `src/__tests__/indexed-db-reset.test.ts` 新增并发回归测试覆盖 `ensureLocalStorageMigrated()` 单飞去重、全量迁完书籍/模型/设置/封面后写入会话完成标记再放行 Store 加载；在 `src/utils/indexed-db.ts` 实现 `ensureLocalStorageMigrated()` 并在 `src/App.vue` 与 `src/composables/main-layout/useMainLayoutShell.ts` 共享等待该屏障后预加载 `settings` / `books` / `aiModels` / `coverHistory` 再初始化 `cloudStore` 并启动 `setupAutoSync()`，确认 `indexed-db-reset.test.ts` 转绿

## 3. 下次同步时间单一来源与界面时钟刷新（TDD）

- [x] 3.1 在 `src/__tests__/use-sync-pending-changes.test.ts` 新增测试验证 `useSyncComputations().nextSyncTime` 在调度器活跃时以 `scheduledNextSyncTime` 为准，更新 `src/composables/useSyncPendingChanges.ts` 使测试转绿
- [x] 3.2 在 `src/__tests__/sync-status-body.ui.test.ts` 与 `src/__tests__/use-now-clock.ui.test.ts` 新增 UI 测试覆盖 `SyncNextTime` 未来绝对时刻展示、逾期不显示过去相对时间以及 `visibilitychange` 立即刷新时钟；更新 `src/components/sync/SyncNextTime.vue`、`src/components/sync/SyncStatusBody.vue` 与 `src/composables/translation-progress/useNowClock.ts` 使测试转绿

## 4. 规格校验与全量回归验证

- [x] 4.1 运行 `npx @fission-ai/openspec validate auto-sync-reopen-catchup --strict --no-interactive`、ESLint、Prettier、`check:i18n`、Fallow 差异门禁与相关 Vitest 单元测试/UI 测试套件，确认零错误全部通过

## Workflow follow-up

- 在 PR #175 合并评审满足后按 `.agents/skills/openspec-archive-change/SKILL.md` 归档变更并同步主规格 `openspec/specs/`。
