import { agentText, translateText } from 'src/i18n/translate';
import { agentErrorMessage } from 'src/utils/localized-error';
import { describeTool, toolDefinition } from 'src/services/agent-base/tooling/tool-descriptions';
import {
  findTranslationReviewBlocker,
  type ReviewBlocker,
} from 'src/services/agent-base/tasks/task-progress';
import { incompleteTodoReminder } from './tool-feedback';
import type { ToolDefinition, ToolContext } from './types';
import {
  TASK_STATUSES,
  type TaskStatus,
  type TaskTransitionRejection,
} from 'src/services/agent-base/guide/task-flow';
import { requestTaskStatusChange } from 'src/services/agent-base/tasks/task-state';

/**
 * 任务状态工具。阶段之间能不能切换（状态机）、进入复核前的完整性检查、写入任务阶段都在基底
 * （agent-base/guide/task-flow、agent-base/tasks/task-state、agent-base/tasks/task-progress），
 * 这里只读参数、把结论写成说明、上报操作。
 */

/** 不允许的阶段切换，按原因写成说明 */
function describeTransitionRejection(
  rejection: TaskTransitionRejection | 'UNKNOWN_TASK_TYPE',
  taskType: string | undefined,
  previous: TaskStatus | undefined,
  next: TaskStatus,
): string {
  switch (rejection) {
    case 'INITIAL_NOT_PLANNING':
      return agentText('aiTaskFeedback.initial');
    case 'UNKNOWN_TASK_TYPE':
      return agentText('aiTaskFeedback.unknownType', { type: String(taskType) });
    case 'PREPARING_REMOVED':
      return agentText('aiTaskFeedback.preparing');
    case 'REVIEW_REQUIRED':
      return agentText('aiTaskFeedback.translationReview');
    case 'NO_REVIEW_PHASE':
      return agentText(
        taskType === 'polish' ? 'aiTaskFeedback.polishReview' : 'aiTaskFeedback.proofreadReview',
      );
    case 'NOT_ALLOWED':
      return agentText('aiTaskFeedback.invalidTransition', {
        previous: String(previous),
        next,
      });
  }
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

      // 阶段名、任务、这次切换是否允许、复核前的完整性检查与写入都在基底
      const change = await requestTaskStatusChange({
        store: context.aiProcessingStore,
        taskId,
        next: status,
        fallbackBookId: context.bookId,
        reviewCheck: ({ bookId, chapterId }) =>
          // 分块优先使用本次已完成保存的提交记录；全章/旧调用按执行语言读正文。
          findTranslationReviewBlocker({
            bookId,
            chapterId,
            language: context.languages?.targetLanguage ?? 'zh-CN',
            // 非首块不需要检查标题翻译（标题仅在首块处理）
            checkTitle: context.chunkIndex === undefined || context.chunkIndex === 0,
            submitted: context.accumulatedParagraphs,
            chunk: context.chunkBoundaries,
          }),
      });

      if (!change.ok) {
        switch (change.reason) {
          case 'INVALID_STATUS':
            return jsonError(
              agentText('aiTaskFeedback.invalidStatus', {
                status,
                valid: TASK_STATUSES.join('、'),
              }),
              'TASK_STATUS_INVALID',
            );
          case 'TASK_ID_MISSING':
            return jsonError(agentText('aiTaskFeedback.taskMissingId'), 'TASK_ID_REQUIRED');
          case 'STORE_MISSING':
            return jsonError(agentText('aiTaskFeedback.storeMissing'), 'AI_STORE_REQUIRED');
          case 'TASK_NOT_FOUND':
            return jsonError(
              agentText('aiTaskFeedback.taskMissing', { id: String(taskId) }),
              'TASK_NOT_FOUND',
            );
          case 'TRANSITION_REJECTED':
            return jsonError(
              describeTransitionRejection(
                change.rejection,
                change.taskType,
                change.previous,
                change.next,
              ),
              'TASK_TRANSITION_INVALID',
            );
          case 'REVIEW_SCOPE_MISSING':
            return jsonError(
              agentText('aiTaskFeedback.missingScope', {
                scope: agentText(
                  change.missing === 'chapter'
                    ? 'aiTaskFeedback.chapterAssociation'
                    : 'aiTaskFeedback.bookAssociation',
                ),
              }),
              'TRANSLATION_INCOMPLETE',
            );
          case 'REVIEW_BLOCKED':
            return jsonError(describeReviewBlocker(change.blocker), 'TRANSLATION_INCOMPLETE');
          case 'REVIEW_CHECK_FAILED':
            console.error('Review check failed:', change.error);
            return jsonError(
              agentText('aiTaskFeedback.reviewFailed', {
                detail: agentErrorMessage(change.error, 'aiTaskFeedback.unknownError'),
              }),
              'TRANSLATION_INCOMPLETE',
            );
          case 'UPDATE_FAILED':
            return jsonError(
              agentText('aiTaskFeedback.updateFailed', {
                detail: agentErrorMessage(change.error, 'aiTaskFeedback.unknownError'),
              }),
              'TASK_STATUS_UPDATE_FAILED',
            );
        }
      }
      const currentStatus = change.previous;

      // 报告操作
      if (onAction) {
        onAction({
          type: 'update',
          entity: 'todo',
          data: {
            id: taskId,
            // 操作名称展示在界面上，使用执行的界面语言
            name: translateText(actionLocale, 'aiTaskFeedback.actionName', {
              previous: currentStatus || translateText(actionLocale, 'aiTaskFeedback.initialLabel'),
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
    },
  },
];
