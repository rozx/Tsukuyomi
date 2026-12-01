import type { AIWorkflowStatus } from 'src/constants/ai';

/**
 * 指南基底 · 任务流程：翻译、润色、校对各经过哪些阶段、按什么顺序。
 * 站内任务的状态机与给外部 Agent 的工作流说明都以这里为准。
 */

export type TaskType = 'translation' | 'polish' | 'proofreading';

export type TaskStatus = AIWorkflowStatus;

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
