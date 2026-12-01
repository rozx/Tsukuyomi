import { agentText, translateText } from 'src/i18n/translate';
import { agentErrorMessage, AgentError } from 'src/utils/localized-error';
import { describeTool, toolDefinition } from 'src/services/agent-base/tool-descriptions';
import {
  findTranslationReviewBlocker,
  type ReviewBlocker,
} from 'src/services/agent-base/task-progress';
import { incompleteTodoReminder } from './tool-feedback';
import type { ToolDefinition, ToolContext } from './types';
import type {
  TaskType,
  TaskStatus,
  AIProcessingStore,
} from 'src/services/ai/tasks/utils/task-types';

/**
 * 任务状态工具。阶段之间能不能切换（任务状态机）是站内任务通道自己的规则，留在这里；
 * 进入复核前的完整性检查（读书、章节与正文）与未完成待办在基底（agent-base/task-progress、
 * agent-base/todos），这里把结论写成说明。
 */

const VALID_STATUSES: TaskStatus[] = ['planning', 'preparing', 'working', 'review', 'end'];

interface StateTransitionRules {
  [key: string]: TaskStatus[];
}

// preparing 已并入 planning。规则里保留 preparing → working，
// 仅用于兼容旧版本持久化下来的任务状态，避免恢复后无路可走。
const TRANSITION_RULES: Record<TaskType, StateTransitionRules> = {
  translation: {
    planning: ['working'],
    preparing: ['working'],
    working: ['review'],
    review: ['working', 'end'],
    end: [],
  },
  polish: {
    planning: ['working'],
    preparing: ['working'],
    working: ['end'],
    end: [],
  },
  proofreading: {
    planning: ['working'],
    preparing: ['working'],
    working: ['end'],
    end: [],
  },
};

/**
 * 获取更友好的状态转换错误信息
 */
function getTransitionErrorMessage(
  taskType: TaskType,
  currentStatus: TaskStatus,
  newStatus: TaskStatus,
): string {
  if (newStatus === 'preparing') {
    return agentText('aiTaskFeedback.preparing');
  }

  if (taskType === 'translation' && currentStatus === 'working' && newStatus === 'end') {
    return agentText('aiTaskFeedback.translationReview');
  }

  if (newStatus === 'review') {
    if (taskType === 'polish') {
      return agentText('aiTaskFeedback.polishReview');
    }
    if (taskType === 'proofreading') {
      return agentText('aiTaskFeedback.proofreadReview');
    }
  }

  return agentText('aiTaskFeedback.invalidTransition', {
    previous: currentStatus,
    next: newStatus,
  });
}

/**
 * 验证状态值是否有效
 */
function isValidStatus(status: string): status is TaskStatus {
  return VALID_STATUSES.includes(status as TaskStatus);
}

/**
 * 验证状态转换是否有效
 */
function isValidTransition(
  taskType: TaskType,
  currentStatus: TaskStatus | undefined,
  newStatus: TaskStatus,
): { valid: boolean; error?: string } {
  // 如果是首次状态更新，必须是 planning
  if (!currentStatus) {
    if (newStatus !== 'planning') {
      return {
        valid: false,
        error: agentText('aiTaskFeedback.initial'),
      };
    }
    return { valid: true };
  }

  const rules = TRANSITION_RULES[taskType];
  if (!rules) {
    return {
      valid: false,
      error: agentText('aiTaskFeedback.unknownType', { type: taskType }),
    };
  }

  const allowedTransitions = rules[currentStatus];
  if (!allowedTransitions || !allowedTransitions.includes(newStatus)) {
    return {
      valid: false,
      error: getTransitionErrorMessage(taskType, currentStatus, newStatus),
    };
  }

  return { valid: true };
}

/**
 * 获取任务的当前状态
 */
function getTaskCurrentStatus(
  aiProcessingStore: AIProcessingStore | undefined,
  taskId: string,
): TaskStatus | undefined {
  if (!aiProcessingStore) {
    return undefined;
  }

  const task = aiProcessingStore.activeTasks.find((t) => t.id === taskId);
  const status = task?.workflowStatus;

  // 验证状态值有效性
  if (status !== undefined && !isValidStatus(status)) {
    console.warn(`[getTaskCurrentStatus] 无效的状态值: ${String(status)}，任务ID: ${taskId}`);
    return undefined;
  }

  return status;
}

/**
 * 更新任务状态
 */
async function updateTaskStatus(
  aiProcessingStore: AIProcessingStore | undefined,
  taskId: string,
  newStatus: TaskStatus,
): Promise<void> {
  if (!aiProcessingStore) {
    throw new AgentError('AI_STORE_REQUIRED', 'aiTaskFeedback.storeMissing');
  }

  // 只更新 workflowStatus，不要设置 store 级 status。
  // store 级 status='end' 代表"整个任务结束"，会写入 endTime 并触发清理；
  // 而此处的 newStatus='end' 只表示某个 chunk 的工作流已到达 end 状态，
  // 后续可能还有更多 chunk 要处理。任务真正结束由 completeTask() 统一负责。
  await aiProcessingStore.updateTask(taskId, {
    workflowStatus: newStatus,
  });
}

const MAX_IDS_SHOW = 10;

/**
 * 将缺失段落 ID 列表截断为展示字符串
 */
function formatMissingIds(ids: string[]): string {
  const head = ids.slice(0, MAX_IDS_SHOW).join(', ');
  return ids.length > MAX_IDS_SHOW
    ? agentText('aiTaskFeedback.idSummary', { head, count: ids.length })
    : head;
}

interface ReviewCheckFailure {
  error: string;
}

/** 把基底的检查结论写成说明 */
function describeReviewBlocker(blocker: ReviewBlocker): string {
  switch (blocker.reason) {
    case 'TITLE_UNTRANSLATED':
      return agentText('aiTaskFeedback.missingTitle');
    case 'CHUNK_PARAGRAPHS_MISSING':
      return agentText('aiTaskFeedback.missingChunk', {
        count: blocker.ids.length,
        ids: formatMissingIds(blocker.ids),
      });
    case 'CHUNK_PARAGRAPHS_UNSUBMITTED':
      return agentText('aiTaskFeedback.missingUninitialized', {
        count: blocker.ids.length,
        ids: formatMissingIds(blocker.ids),
      });
    case 'PARAGRAPHS_UNTRANSLATED':
      return agentText('aiTaskFeedback.missingDatabase', {
        scope: agentText(
          blocker.scope === 'chunk' ? 'aiTaskFeedback.chunk' : 'aiTaskFeedback.chapter',
        ),
        count: blocker.ids.length,
        ids: formatMissingIds(blocker.ids),
      });
  }
}

/**
 * 对翻译任务进入 review 状态时进行完整性校验
 * 返回 null 表示通过，返回 {error} 表示校验失败需要阻止状态迁移
 */
async function validateTranslationReview(
  task: { chapterId?: string; bookId?: string },
  context: ToolContext,
): Promise<ReviewCheckFailure | null> {
  const language = context.languages?.targetLanguage ?? 'zh-CN';
  const chapterId = task.chapterId;
  const bookId = task.bookId || context.bookId;
  // 非首块不需要检查标题翻译（标题仅在首块处理）
  const isFirstChunk = context.chunkIndex === undefined || context.chunkIndex === 0;

  if (!chapterId || !bookId) {
    return {
      error: agentText('aiTaskFeedback.missingScope', {
        scope: agentText(
          !chapterId ? 'aiTaskFeedback.chapterAssociation' : 'aiTaskFeedback.bookAssociation',
        ),
      }),
    };
  }

  try {
    // 分块优先使用本次已完成保存的提交记录；全章/旧调用按执行语言读正文。
    const blocker = await findTranslationReviewBlocker({
      bookId,
      chapterId,
      language,
      checkTitle: isFirstChunk,
      submitted: context.accumulatedParagraphs,
      chunk: context.chunkBoundaries,
    });
    return blocker ? { error: describeReviewBlocker(blocker) } : null;
  } catch (checkError) {
    console.error('Review check failed:', checkError);
    return {
      error: agentText('aiTaskFeedback.reviewFailed', {
        detail: agentErrorMessage(checkError, 'aiTaskFeedback.unknownError'),
      }),
    };
  }
}

function jsonError(error: string, code: string): string {
  return JSON.stringify({ success: false, error_code: code, error });
}

export const taskStatusTools: ToolDefinition[] = [
  {
    definition: toolDefinition('update_task_status', {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['planning', 'working', 'review', 'end'],
          description: describeTool('update_task_status.parameters.properties.status'),
        },
        reason: {
          type: 'string',
          description: describeTool('update_task_status.parameters.properties.reason'),
        },
      },
      required: ['status'],
    }),
    handler: async (args, context: ToolContext) => {
      const actionLocale = context.languages?.uiLocale ?? 'zh-CN';
      const { taskId, onAction } = context;
      const { status, reason: _reason } = args as { status: string; reason?: string };

      // 验证状态值
      if (!isValidStatus(status)) {
        return jsonError(
          agentText('aiTaskFeedback.invalidStatus', {
            status,
            valid: VALID_STATUSES.join('、'),
          }),
          'TASK_STATUS_INVALID',
        );
      }

      // 获取 AI 处理 Store（由服务层注入）
      // 限制：当前工具只能在提供 aiProcessingStore 的调用链中使用（已在文档记录）
      const aiProcessingStore = context.aiProcessingStore;

      if (!taskId) {
        return jsonError(agentText('aiTaskFeedback.taskMissingId'), 'TASK_ID_REQUIRED');
      }
      if (!aiProcessingStore) {
        return jsonError(agentText('aiTaskFeedback.storeMissing'), 'AI_STORE_REQUIRED');
      }

      // 获取当前任务信息以确定任务类型
      const task = aiProcessingStore.activeTasks.find((t) => t.id === taskId);
      if (!task) {
        return jsonError(agentText('aiTaskFeedback.taskMissing', { id: taskId }), 'TASK_NOT_FOUND');
      }

      const taskType = task.type as TaskType;

      // 验证状态转换
      const currentStatus = getTaskCurrentStatus(aiProcessingStore, taskId);
      const validation = isValidTransition(taskType, currentStatus, status);
      if (!validation.valid) {
        return jsonError(
          validation.error ?? agentText('aiTaskFeedback.validationFailed'),
          'TASK_TRANSITION_INVALID',
        );
      }

      // 特殊检查：当翻译任务状态变更为 review 时，进行完整性检查
      if (taskType === 'translation' && status === 'review') {
        const reviewFailure = await validateTranslationReview(task, context);
        if (reviewFailure) {
          return jsonError(reviewFailure.error, 'TRANSLATION_INCOMPLETE');
        }
      }

      try {
        // 执行状态更新
        await updateTaskStatus(aiProcessingStore, taskId, status);

        // 报告操作
        if (onAction) {
          onAction({
            type: 'update',
            entity: 'todo',
            data: {
              id: taskId,
              // 操作名称展示在界面上，使用执行的界面语言
              name: translateText(actionLocale, 'aiTaskFeedback.actionName', {
                previous:
                  currentStatus || translateText(actionLocale, 'aiTaskFeedback.initialLabel'),
                next: status,
              }),
            },
          });
        }

        // 当状态变更为 review 时，获取并提醒未完成的待办事项（仅当有待办时返回，减少 token 消耗）
        const todoReminder = status === 'review' ? incompleteTodoReminder(taskId) : undefined;

        const result: Record<string, unknown> = {
          success: true,
          message: agentText('aiTaskFeedback.changed', {
            previous: currentStatus || agentText('aiTaskFeedback.initialLabel'),
            next: status,
          }),
          task_id: taskId,
          new_status: status,
        };
        if (todoReminder) {
          result.todo_reminder = todoReminder;
        }

        return JSON.stringify(result);
      } catch (error) {
        const errorMsg = agentErrorMessage(error, 'aiTaskFeedback.unknownError');
        return jsonError(
          agentText('aiTaskFeedback.updateFailed', { detail: errorMsg }),
          'TASK_STATUS_UPDATE_FAILED',
        );
      }
    },
  },
];
