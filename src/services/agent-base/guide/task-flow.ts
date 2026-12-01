import type { AIWorkflowStatus } from 'src/constants/ai';

/**
 * 指南基底 · 任务流程：翻译、润色、校对各经过哪些阶段、按什么顺序。
 * 状态机只有这一份：站内的任务执行器、update_task_status 工具与给外部 Agent 的工作流说明
 * 都以这里为准。
 */

export type TaskType = 'translation' | 'polish' | 'proofreading';

export type TaskStatus = AIWorkflowStatus;

const TASK_TYPES: readonly TaskType[] = ['translation', 'polish', 'proofreading'];

export function isTaskType(value: unknown): value is TaskType {
  return typeof value === 'string' && (TASK_TYPES as readonly string[]).includes(value);
}

/** 全部阶段名（preparing 已并入 planning，只为旧任务保留） */
export const TASK_STATUSES: readonly TaskStatus[] = [
  'planning',
  'preparing',
  'working',
  'review',
  'end',
];

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value);
}

/** 任务在结束之前经过的阶段 */
export type TaskPhase = Exclude<TaskStatus, 'end'>;

export function getValidTransitionsForTaskType(
  taskType: TaskType,
): Record<TaskStatus, TaskStatus[]> {
  switch (taskType) {
    // 翻译任务：planning → working → review → end（review 可回退 working）
    // preparing 已并入 planning，仅为旧持久化任务保留一条出路，避免恢复后卡死。
    case 'translation':
      return {
        planning: ['working'],
        preparing: ['working'],
        working: ['review'],
        review: ['end', 'working'],
        end: [],
      };

    // 润色/校对：planning → working → end（禁用 review）
    case 'polish':
    case 'proofreading':
      return {
        planning: ['working'],
        preparing: ['working'],
        working: ['end'],
        review: [],
        end: [],
      };

    default: {
      const _exhaustive: never = taskType;
      throw new Error('Unknown task type: ' + String(_exhaustive));
    }
  }
}

/** 任务依次经过的阶段（不含结束），沿状态机每一步的第一个去向走到结束 */
export function taskPhases(taskType: TaskType): TaskPhase[] {
  const transitions = getValidTransitionsForTaskType(taskType);
  const phases: TaskPhase[] = [];
  let current: TaskStatus = 'planning';
  while (current !== 'end' && !phases.includes(current)) {
    phases.push(current);
    current = transitions[current][0] ?? 'end';
  }
  return phases;
}

/** 阶段顺序的文字说明，如「planning → working → review → end」 */
export function describeTaskFlow(taskType: TaskType): string {
  return [...taskPhases(taskType), 'end'].join(' → ');
}

/**
 * 一次阶段切换为什么不被允许：
 * - INITIAL_NOT_PLANNING：还没有阶段时只能从 planning 开始
 * - PREPARING_REMOVED：preparing 已并入 planning，不能再进入
 * - REVIEW_REQUIRED：翻译不能从 working 直接结束，要先复核
 * - NO_REVIEW_PHASE：润色、校对没有复核阶段
 * - NOT_ALLOWED：其余不在表里的切换
 */
export type TaskTransitionRejection =
  | 'INITIAL_NOT_PLANNING'
  | 'PREPARING_REMOVED'
  | 'REVIEW_REQUIRED'
  | 'NO_REVIEW_PHASE'
  | 'NOT_ALLOWED';

/**
 * 模型请求把任务从一个阶段切到另一个阶段时是否允许。原地不动不算切换，不允许。
 * @param current 任务现在的阶段；还没有时为 undefined
 */
export function checkTaskTransition(
  taskType: TaskType,
  current: TaskStatus | undefined,
  next: TaskStatus,
): { ok: true } | { ok: false; reason: TaskTransitionRejection } {
  if (!current) {
    return next === 'planning' ? { ok: true } : { ok: false, reason: 'INITIAL_NOT_PLANNING' };
  }
  if (getValidTransitionsForTaskType(taskType)[current].includes(next)) return { ok: true };
  if (next === 'preparing') return { ok: false, reason: 'PREPARING_REMOVED' };
  if (taskType === 'translation' && current === 'working' && next === 'end') {
    return { ok: false, reason: 'REVIEW_REQUIRED' };
  }
  if (next === 'review' && taskType !== 'translation') {
    return { ok: false, reason: 'NO_REVIEW_PHASE' };
  }
  return { ok: false, reason: 'NOT_ALLOWED' };
}

/**
 * 任务执行器跟踪阶段用的状态机：保存当前阶段，校验迁移是否合法。
 * 与 checkTaskTransition 用的是同一张表；这里原地不动算合法（执行器会重复同步同一阶段）。
 */
export class StateMachineEngine {
  private currentStatus: TaskStatus;
  private readonly validTransitions: Record<TaskStatus, TaskStatus[]>;

  constructor(taskType: TaskType, initialStatus: TaskStatus = 'planning') {
    this.currentStatus = initialStatus;
    this.validTransitions = getValidTransitionsForTaskType(taskType);
  }

  public isValidTransition(next: TaskStatus): boolean {
    if (this.currentStatus === next) return true;
    return this.validTransitions[this.currentStatus].includes(next);
  }

  /** 直接同步阶段（例如复核内部退回 working） */
  public setCurrentStatus(status: TaskStatus): void {
    this.currentStatus = status;
  }
}
