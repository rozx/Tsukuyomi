import { describe, expect, it, vi } from 'vitest';
import {
  StateMachineEngine,
  checkTaskTransition,
  describeTaskFlow,
  isTaskStatus,
  taskPhases,
} from 'src/services/agent-base/guide/task-flow';
import {
  calculateAllowedBatchSize,
  checkBatchSize,
  checkSubmissionPhase,
  findActiveTask,
  requestTaskStatusChange,
  type TaskStateStore,
} from 'src/services/agent-base/tasks/task-state';
import { TRANSLATION_BATCH_LIMITS } from 'src/services/ai/constants';

/**
 * 任务状态机在基底只有一份：阶段怎么切换（guide/task-flow）与任务推进时的各项把关（task-state）。
 * 站内的 update_task_status、add_translation_batch 与任务执行器都用它，外部指南的阶段顺序也出自这里。
 */

function storeWith(
  task?: Partial<TaskStateStore['activeTasks'][number]> & { id: string },
): TaskStateStore & { updates: Array<[string, unknown]> } {
  const updates: Array<[string, unknown]> = [];
  return {
    activeTasks: task ? [task] : [],
    updates,
    updateTask: (id, update) => {
      updates.push([id, update]);
      return Promise.resolve();
    },
  };
}

describe('指南基底 · 任务流程：阶段怎么切换', () => {
  it('阶段顺序与文字说明出自同一张表', () => {
    expect(taskPhases('translation')).toEqual(['planning', 'working', 'review']);
    expect(describeTaskFlow('translation')).toBe('planning → working → review → end');
    expect(describeTaskFlow('polish')).toBe('planning → working → end');
    expect(describeTaskFlow('proofreading')).toBe('planning → working → end');
  });

  it('认得的阶段名', () => {
    for (const status of ['planning', 'preparing', 'working', 'review', 'end']) {
      expect(isTaskStatus(status)).toBe(true);
    }
    expect(isTaskStatus('done')).toBe(false);
    expect(isTaskStatus(undefined)).toBe(false);
  });

  it('翻译：planning → working → review → end，复核可以退回 working', () => {
    expect(checkTaskTransition('translation', 'planning', 'working')).toEqual({ ok: true });
    expect(checkTaskTransition('translation', 'working', 'review')).toEqual({ ok: true });
    expect(checkTaskTransition('translation', 'review', 'end')).toEqual({ ok: true });
    expect(checkTaskTransition('translation', 'review', 'working')).toEqual({ ok: true });
    // 旧任务留下的 preparing 还有一条出路
    expect(checkTaskTransition('translation', 'preparing', 'working')).toEqual({ ok: true });
  });

  it('不允许的切换给出原因', () => {
    // 还没有阶段时只能从 planning 开始
    expect(checkTaskTransition('translation', undefined, 'planning')).toEqual({ ok: true });
    expect(checkTaskTransition('translation', undefined, 'working')).toEqual({
      ok: false,
      reason: 'INITIAL_NOT_PLANNING',
    });
    // preparing 已并入 planning，不能再进入
    expect(checkTaskTransition('translation', 'planning', 'preparing')).toEqual({
      ok: false,
      reason: 'PREPARING_REMOVED',
    });
    // 翻译不能跳过复核
    expect(checkTaskTransition('translation', 'working', 'end')).toEqual({
      ok: false,
      reason: 'REVIEW_REQUIRED',
    });
    // 润色、校对没有复核阶段
    expect(checkTaskTransition('polish', 'working', 'review')).toEqual({
      ok: false,
      reason: 'NO_REVIEW_PHASE',
    });
    expect(checkTaskTransition('proofreading', 'working', 'review')).toEqual({
      ok: false,
      reason: 'NO_REVIEW_PHASE',
    });
    // 其余：不在表里（含原地不动）
    expect(checkTaskTransition('translation', 'planning', 'review')).toEqual({
      ok: false,
      reason: 'NOT_ALLOWED',
    });
    expect(checkTaskTransition('translation', 'working', 'working')).toEqual({
      ok: false,
      reason: 'NOT_ALLOWED',
    });
    expect(checkTaskTransition('polish', 'end', 'working')).toEqual({
      ok: false,
      reason: 'NOT_ALLOWED',
    });
  });

  it('任务执行器用的状态机走同一张表；原地不动算合法（重复同步同一阶段）', () => {
    const machine = new StateMachineEngine('translation');
    expect(machine.isValidTransition('planning')).toBe(true);
    expect(machine.isValidTransition('working')).toBe(true);
    expect(machine.isValidTransition('end')).toBe(false);
    machine.setCurrentStatus('review');
    expect(machine.isValidTransition('working')).toBe(true);
    expect(machine.isValidTransition('end')).toBe(true);
    expect(new StateMachineEngine('polish', 'working').isValidTransition('review')).toBe(false);
  });
});

describe('基底 · 任务推进时的把关', () => {
  it('找任务：缺 store、缺 ID、找不到各有原因', () => {
    expect(findActiveTask(undefined, 't1')).toEqual({ ok: false, reason: 'STORE_MISSING' });
    expect(findActiveTask(storeWith(), undefined)).toEqual({
      ok: false,
      reason: 'TASK_ID_MISSING',
    });
    expect(findActiveTask(storeWith(), 't1')).toEqual({ ok: false, reason: 'TASK_NOT_FOUND' });
    expect(findActiveTask(storeWith({ id: 't1', type: 'polish' }), 't1')).toMatchObject({
      ok: true,
      task: { id: 't1' },
    });
  });

  it('提交译文只在 working 与 review 阶段', () => {
    expect(checkSubmissionPhase(storeWith({ id: 't1', workflowStatus: 'working' }), 't1')).toEqual({
      ok: true,
      status: 'working',
    });
    expect(checkSubmissionPhase(storeWith({ id: 't1', workflowStatus: 'review' }), 't1')).toEqual({
      ok: true,
      status: 'review',
    });
    expect(checkSubmissionPhase(storeWith({ id: 't1', workflowStatus: 'planning' }), 't1')).toEqual(
      {
        ok: false,
        reason: 'WRONG_PHASE',
        currentStatus: 'planning',
      },
    );
    expect(checkSubmissionPhase(undefined, 't1')).toEqual({ ok: false, reason: 'STORE_MISSING' });
  });

  it('批次大小：平时带一成容差，本块剩得不多时放宽到两倍', () => {
    const { normal, withTolerance, remaining } = TRANSLATION_BATCH_LIMITS;
    expect(calculateAllowedBatchSize()).toEqual({
      hardMax: withTolerance,
      allowDoubleBatchSize: false,
      remainingCount: 0,
    });
    expect(calculateAllowedBatchSize(100, 0).hardMax).toBe(withTolerance);
    expect(calculateAllowedBatchSize(remaining, 0)).toEqual({
      hardMax: remaining,
      allowDoubleBatchSize: true,
      remainingCount: remaining,
    });

    expect(checkBatchSize(0)).toEqual({ ok: false, reason: 'EMPTY' });
    expect(checkBatchSize(normal)).toEqual({ ok: true });
    expect(checkBatchSize(withTolerance, 100, 0)).toEqual({
      ok: true,
      warning: { kind: 'tolerance', count: withTolerance, normal, hardMax: withTolerance },
    });
    expect(checkBatchSize(withTolerance + 1, 100, 0)).toEqual({
      ok: false,
      reason: 'EXCEEDED',
      count: withTolerance + 1,
      hardMax: withTolerance,
    });
    expect(checkBatchSize(remaining, remaining, 0)).toEqual({
      ok: true,
      warning: {
        kind: 'double',
        count: remaining,
        normal,
        hardMax: remaining,
        remainingCount: remaining,
      },
    });
  });

  it('切换阶段：合法时写入任务的 workflowStatus 并带回前后阶段', async () => {
    const store = storeWith({ id: 't1', type: 'polish', workflowStatus: 'planning' });
    expect(await requestTaskStatusChange({ store, taskId: 't1', next: 'working' })).toEqual({
      ok: true,
      previous: 'planning',
      next: 'working',
      taskType: 'polish',
    });
    expect(store.updates).toEqual([['t1', { workflowStatus: 'working' }]]);
  });

  it('切换阶段：不认得的阶段名、找不到任务、表里不允许的切换都不写入', async () => {
    const store = storeWith({ id: 't1', type: 'translation', workflowStatus: 'working' });
    expect(await requestTaskStatusChange({ store, taskId: 't1', next: 'done' })).toEqual({
      ok: false,
      reason: 'INVALID_STATUS',
    });
    expect(await requestTaskStatusChange({ store, taskId: 'nope', next: 'review' })).toEqual({
      ok: false,
      reason: 'TASK_NOT_FOUND',
    });
    expect(await requestTaskStatusChange({ store, taskId: 't1', next: 'end' })).toEqual({
      ok: false,
      reason: 'TRANSITION_REJECTED',
      rejection: 'REVIEW_REQUIRED',
      previous: 'working',
      next: 'end',
      taskType: 'translation',
    });
    expect(store.updates).toEqual([]);
  });

  it('切换阶段：类型不认得的任务只能进入 planning，之后的切换都拒绝', async () => {
    const fresh = storeWith({ id: 't1', type: 'explain' });
    expect(
      await requestTaskStatusChange({ store: fresh, taskId: 't1', next: 'planning' }),
    ).toMatchObject({ ok: true, next: 'planning' });
    const started = storeWith({ id: 't1', type: 'explain', workflowStatus: 'planning' });
    expect(
      await requestTaskStatusChange({ store: started, taskId: 't1', next: 'working' }),
    ).toMatchObject({ ok: false, reason: 'TRANSITION_REJECTED', rejection: 'UNKNOWN_TASK_TYPE' });
  });

  it('切换阶段：任务里记着不认得的阶段时当作还没有阶段', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = storeWith({ id: 't1', type: 'translation', workflowStatus: 'bogus' });
    expect(await requestTaskStatusChange({ store, taskId: 't1', next: 'planning' })).toMatchObject({
      ok: true,
      previous: undefined,
      next: 'planning',
    });
    warn.mockRestore();
  });

  it('翻译进入复核前先过完整性检查：没通过时不写入，并带回卡在哪里', async () => {
    const store = storeWith({
      id: 't1',
      type: 'translation',
      workflowStatus: 'working',
      chapterId: 'c1',
    });
    const scopes: unknown[] = [];
    const blocked = await requestTaskStatusChange({
      store,
      taskId: 't1',
      next: 'review',
      fallbackBookId: 'book-1',
      reviewCheck: (scope) => {
        scopes.push(scope);
        return Promise.resolve({ reason: 'TITLE_UNTRANSLATED' as const });
      },
    });
    // 任务上没有记书籍 ID 时用工具所在的书
    expect(scopes).toEqual([{ bookId: 'book-1', chapterId: 'c1' }]);
    expect(blocked).toEqual({
      ok: false,
      reason: 'REVIEW_BLOCKED',
      blocker: { reason: 'TITLE_UNTRANSLATED' },
    });
    expect(store.updates).toEqual([]);

    const failed = await requestTaskStatusChange({
      store,
      taskId: 't1',
      next: 'review',
      fallbackBookId: 'book-1',
      reviewCheck: () => Promise.reject(new Error('读不到正文')),
    });
    expect(failed).toMatchObject({ ok: false, reason: 'REVIEW_CHECK_FAILED' });
    expect(store.updates).toEqual([]);

    const passed = await requestTaskStatusChange({
      store,
      taskId: 't1',
      next: 'review',
      fallbackBookId: 'book-1',
      reviewCheck: () => Promise.resolve(null),
    });
    expect(passed).toMatchObject({ ok: true, previous: 'working', next: 'review' });
    // 不知道查哪本书、哪一章时不放行
    expect(
      await requestTaskStatusChange({
        store,
        taskId: 't1',
        next: 'review',
        reviewCheck: () => Promise.resolve(null),
      }),
    ).toEqual({ ok: false, reason: 'REVIEW_SCOPE_MISSING', missing: 'book' });
    expect(
      await requestTaskStatusChange({
        store: storeWith({ id: 't3', type: 'translation', workflowStatus: 'working' }),
        taskId: 't3',
        next: 'review',
        fallbackBookId: 'book-1',
        reviewCheck: () => Promise.resolve(null),
      }),
    ).toEqual({ ok: false, reason: 'REVIEW_SCOPE_MISSING', missing: 'chapter' });
    // 润色没有复核阶段：不会去跑检查
    const check = vi.fn(() => Promise.resolve(null));
    await requestTaskStatusChange({
      store: storeWith({ id: 't2', type: 'polish', workflowStatus: 'planning' }),
      taskId: 't2',
      next: 'working',
      reviewCheck: check,
    });
    expect(check).not.toHaveBeenCalled();
  });

  it('写入失败时带回错误，不当作切换成功', async () => {
    const store = storeWith({ id: 't1', type: 'polish', workflowStatus: 'planning' });
    store.updateTask = () => Promise.reject(new Error('写入失败'));
    expect(await requestTaskStatusChange({ store, taskId: 't1', next: 'working' })).toMatchObject({
      ok: false,
      reason: 'UPDATE_FAILED',
    });
  });
});
