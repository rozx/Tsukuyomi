import { TRANSLATION_BATCH_LIMITS } from 'src/services/ai/constants';
import {
  checkTaskTransition,
  isTaskStatus,
  isTaskType,
  type TaskStatus,
  type TaskTransitionRejection,
} from '../guide/task-flow';
import type { ReviewBlocker } from './task-progress';

/**
 * 基底 · 任务推进时的把关：找到进行中的任务、读写它所处的阶段、译文能不能在这个阶段提交、
 * 一批能交多少段、切换阶段时依次过哪些检查。阶段之间怎么切换的表在 guide/task-flow。
 * 工具（update_task_status、add_translation_batch）只把这里的结论写成说明。
 */

/** 进行中的任务里与阶段有关的字段 */
export interface ActiveTaskRecord {
  id: string;
  type?: string | undefined;
  workflowStatus?: string | undefined;
  bookId?: string | undefined;
  chapterId?: string | undefined;
}

/** 保存进行中任务的地方（站内是 AI 处理 store） */
export interface TaskStateStore {
  activeTasks: ReadonlyArray<ActiveTaskRecord>;
  updateTask: (id: string, updates: { workflowStatus: TaskStatus }) => Promise<void>;
}

export type TaskLookupFailure = 'STORE_MISSING' | 'TASK_ID_MISSING' | 'TASK_NOT_FOUND';

export type TaskLookup<T extends ActiveTaskRecord = ActiveTaskRecord> =
  | { ok: true; task: T }
  | { ok: false; reason: TaskLookupFailure };

/** 按 ID 找进行中的任务 */
export function findActiveTask<T extends ActiveTaskRecord>(
  store: { activeTasks: ReadonlyArray<T> } | undefined,
  taskId: string | undefined,
): TaskLookup<T> {
  if (!store) return { ok: false, reason: 'STORE_MISSING' };
  if (!taskId) return { ok: false, reason: 'TASK_ID_MISSING' };
  const task = store.activeTasks.find((candidate) => candidate.id === taskId);
  return task ? { ok: true, task } : { ok: false, reason: 'TASK_NOT_FOUND' };
}

/** 任务现在的阶段；没有或记着不认得的值时为 undefined */
function readWorkflowStatus(task: ActiveTaskRecord): TaskStatus | undefined {
  const status = task.workflowStatus;
  if (status === undefined) return undefined;
  if (isTaskStatus(status)) return status;
  console.warn(`[task-state] 无效的状态值: ${String(status)}，任务ID: ${task.id}`);
  return undefined;
}

// ---- 提交译文 ----

/** 译文只能在翻译（working）与复核（review）阶段提交 */
export function checkSubmissionPhase(
  store: { activeTasks: ReadonlyArray<ActiveTaskRecord> } | undefined,
  taskId: string | undefined,
):
  | { ok: true; status: 'working' | 'review' }
  | { ok: false; reason: TaskLookupFailure }
  | { ok: false; reason: 'WRONG_PHASE'; currentStatus: string | undefined } {
  const found = findActiveTask(store, taskId);
  if (!found.ok) return found;
  const status = found.task.workflowStatus;
  return status === 'working' || status === 'review'
    ? { ok: true, status }
    : { ok: false, reason: 'WRONG_PHASE', currentStatus: status };
}

/**
 * 一批最多能交多少段。
 * - 平时：上限是 normal，允许一成容差（withTolerance）
 * - 这一块剩下没交的段落不超过 normal 的两倍时：放宽到两倍，一次交完
 * @returns hardMax 绝对上限，超过则拒绝；remainingCount 这一块还没交的段数
 */
export function calculateAllowedBatchSize(
  chunkTotal?: number,
  submittedCount?: number,
): { hardMax: number; allowDoubleBatchSize: boolean; remainingCount: number } {
  const submitted = submittedCount ?? 0;
  const remainingCount =
    typeof chunkTotal === 'number' && chunkTotal > 0 ? chunkTotal - submitted : 0;
  const allowDoubleBatchSize =
    remainingCount > 0 && remainingCount <= TRANSLATION_BATCH_LIMITS.remaining;
  return {
    hardMax: allowDoubleBatchSize
      ? TRANSLATION_BATCH_LIMITS.remaining
      : TRANSLATION_BATCH_LIMITS.withTolerance,
    allowDoubleBatchSize,
    remainingCount,
  };
}

export type BatchSizeCheck =
  | { ok: true; warning?: BatchSizeWarning }
  | { ok: false; reason: 'EMPTY' }
  | { ok: false; reason: 'EXCEEDED'; count: number; hardMax: number };

export type BatchSizeWarning =
  | { kind: 'tolerance'; count: number; normal: number; hardMax: number }
  | { kind: 'double'; count: number; normal: number; hardMax: number; remainingCount: number };

/** 这一批的段数能不能收：空的、超过上限的拒绝；超过平时上限但在放宽范围内的带一条提醒 */
export function checkBatchSize(
  count: number,
  chunkTotal?: number,
  submittedCount?: number,
): BatchSizeCheck {
  if (count <= 0) return { ok: false, reason: 'EMPTY' };
  const normal = TRANSLATION_BATCH_LIMITS.normal;
  if (count <= normal) return { ok: true };
  const { hardMax, allowDoubleBatchSize, remainingCount } = calculateAllowedBatchSize(
    chunkTotal,
    submittedCount,
  );
  if (count > hardMax) return { ok: false, reason: 'EXCEEDED', count, hardMax };
  return {
    ok: true,
    warning: allowDoubleBatchSize
      ? { kind: 'double', count, normal, hardMax, remainingCount }
      : { kind: 'tolerance', count, normal, hardMax },
  };
}

// ---- 切换阶段 ----

export type TaskStatusChange =
  | { ok: true; previous: TaskStatus | undefined; next: TaskStatus; taskType: string | undefined }
  | { ok: false; reason: 'INVALID_STATUS' | TaskLookupFailure }
  | {
      ok: false;
      /** rejection 为 UNKNOWN_TASK_TYPE 时任务的类型不是翻译、润色、校对之一 */
      reason: 'TRANSITION_REJECTED';
      rejection: TaskTransitionRejection | 'UNKNOWN_TASK_TYPE';
      previous: TaskStatus | undefined;
      next: TaskStatus;
      taskType: string | undefined;
    }
  /** 复核前的检查不知道查哪本书、哪一章 */
  | { ok: false; reason: 'REVIEW_SCOPE_MISSING'; missing: 'chapter' | 'book' }
  | { ok: false; reason: 'REVIEW_BLOCKED'; blocker: ReviewBlocker }
  | { ok: false; reason: 'REVIEW_CHECK_FAILED' | 'UPDATE_FAILED'; error: unknown };

/** 这次切换是否允许；类型不认得的任务只允许从没有阶段进入 planning */
function checkTransitionOf(
  taskType: string | undefined,
  previous: TaskStatus | undefined,
  next: TaskStatus,
): { ok: true } | { ok: false; reason: TaskTransitionRejection | 'UNKNOWN_TASK_TYPE' } {
  if (isTaskType(taskType)) return checkTaskTransition(taskType, previous, next);
  return previous
    ? { ok: false, reason: 'UNKNOWN_TASK_TYPE' }
    : checkTaskTransition('translation', undefined, next);
}

/**
 * 模型请求切换任务阶段：依次检查阶段名、任务是否存在、这次切换是否允许，翻译进入复核前
 * 再过完整性检查，都通过才写入。只改任务的 workflowStatus：任务本身的结束由执行器负责
 * （这里的 end 只表示这一块的流程走完了，后面可能还有别的块）。
 * @param input.fallbackBookId 任务上没有记书籍 ID 时用的（工具所在的书）
 * @param input.reviewCheck 翻译进入复核前的完整性检查；返回卡在哪里，通过时为 null
 */
export async function requestTaskStatusChange(input: {
  store: TaskStateStore | undefined;
  taskId: string | undefined;
  next: string;
  fallbackBookId?: string | undefined;
  reviewCheck?: (scope: { bookId: string; chapterId: string }) => Promise<ReviewBlocker | null>;
}): Promise<TaskStatusChange> {
  const { store, next } = input;
  if (!isTaskStatus(next)) return { ok: false, reason: 'INVALID_STATUS' };
  // 没有任务 ID 先于没有 store 报出，与工具一直以来的顺序一致
  if (!input.taskId) return { ok: false, reason: 'TASK_ID_MISSING' };
  const found = findActiveTask(store, input.taskId);
  if (!found.ok) return found;
  const { task } = found;
  const taskType = task.type;
  const previous = readWorkflowStatus(task);

  const transition = checkTransitionOf(taskType, previous, next);
  if (!transition.ok) {
    return {
      ok: false,
      reason: 'TRANSITION_REJECTED',
      rejection: transition.reason,
      previous,
      next,
      taskType,
    };
  }

  if (taskType === 'translation' && next === 'review' && input.reviewCheck) {
    const chapterId = task.chapterId;
    const bookId = task.bookId || input.fallbackBookId;
    if (!chapterId || !bookId) {
      return { ok: false, reason: 'REVIEW_SCOPE_MISSING', missing: chapterId ? 'book' : 'chapter' };
    }
    try {
      const blocker = await input.reviewCheck({ bookId, chapterId });
      if (blocker) return { ok: false, reason: 'REVIEW_BLOCKED', blocker };
    } catch (error) {
      return { ok: false, reason: 'REVIEW_CHECK_FAILED', error };
    }
  }

  try {
    await store!.updateTask(task.id, { workflowStatus: next });
  } catch (error) {
    return { ok: false, reason: 'UPDATE_FAILED', error };
  }
  return { ok: true, previous, next, taskType };
}
