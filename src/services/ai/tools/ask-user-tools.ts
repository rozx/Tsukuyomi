import { describeTool, toolDefinition } from 'src/services/agent-base/tooling/tool-descriptions';
import {
  askUserQuestion,
  askUserQuestions,
  describeAnswer,
  describeAnswers,
  readUserQuestion,
  readUserQuestions,
} from 'src/services/agent-base/tasks/user-questions';
import type { ActionInfo, ToolDefinition, ToolContext } from './types';
import type { AskUserPayload, AskUserResult } from 'src/stores/ask-user';
import { AGENT_LOCALE, translateText } from 'src/i18n/translate';
import { localizedErrorMessage, localizedErrorCode } from 'src/utils/localized-error';

/**
 * 追问工具。问题的整理、是否跳过追问、把问题交给界面并等待回答、回答写成什么结果都在基底
 * （agent-base/tasks/user-questions）；这里只上报操作并把各种结局写成工具 JSON。
 */

type AskUserOnAction = ToolContext['onAction'];

/**
 * ask_user / ask_user_batch 共用的单题 JSON Schema 字段：一个问题 + 候选答案 + 自由输入控制。
 */
const ASK_USER_QUESTION_PROPERTIES = {
  question: {
    type: 'string',
    description: describeTool('ask_user.parameters.properties.question'),
  },
  suggested_answers: {
    type: 'array',
    description: describeTool('ask_user.parameters.properties.suggested_answers'),
    items: { type: 'string' },
  },
  allow_free_text: {
    type: 'boolean',
    description: describeTool('ask_user.parameters.properties.allow_free_text'),
  },
  placeholder: {
    type: 'string',
    description: describeTool('ask_user.parameters.properties.placeholder'),
  },
  submit_label: {
    type: 'string',
    description: describeTool('ask_user.parameters.properties.submit_label'),
  },
  cancel_label: {
    type: 'string',
    description: describeTool('ask_user.parameters.properties.cancel_label'),
  },
  max_length: {
    type: 'number',
    description: describeTool('ask_user.parameters.properties.max_length'),
  },
} as const;

const ASK_USER_QUESTION_REQUIRED: string[] = ['question'];

function handleAskUserSkipped(payload: AskUserPayload, onAction: AskUserOnAction): string {
  const { question } = payload;
  onAction?.({
    type: 'ask',
    entity: 'user',
    data: {
      tool_name: 'ask_user',
      question,
      cancelled: true,
      ...(payload.suggested_answers ? { suggested_answers: payload.suggested_answers } : {}),
    },
  });
  return JSON.stringify(describeAnswer(question, { cancelled: true }));
}

/** 用户回答或取消之后：上报操作并写成工具 JSON */
function presentAskUserResult(
  payload: AskUserPayload,
  result: AskUserResult,
  onAction: AskUserOnAction,
): string {
  try {
    onAction?.({
      type: 'ask',
      entity: 'user',
      data: buildAskUserActionData(payload, result),
    });
    return JSON.stringify(describeAnswer(payload.question, result));
  } catch (error) {
    return JSON.stringify(buildAskUserErrorJson(payload.question, error));
  }
}

/**
 * 构造 ask_user 的 read/ask 操作回调数据（仅含实际存在的字段）
 */
function buildAskUserActionData(
  payload: AskUserPayload,
  result: AskUserResult,
): Extract<ActionInfo['data'], { tool_name: 'ask_user' }> {
  return {
    tool_name: 'ask_user',
    question: payload.question,
    ...(payload.suggested_answers ? { suggested_answers: payload.suggested_answers } : {}),
    ...(typeof result.answer === 'string' ? { answer: result.answer } : {}),
    ...(typeof result.selected_index === 'number' ? { selected_index: result.selected_index } : {}),
    ...(result.cancelled ? { cancelled: true } : {}),
  };
}

/**
 * ask_user 异常时的 JSON 响应体
 */
function buildAskUserErrorJson(question: string, error: unknown) {
  const msg = localizedErrorMessage(error, AGENT_LOCALE, 'aiEntityFeedback.askFailed');
  return { success: false, error_code: localizedErrorCode(error), error: msg, question };
}

export const askUserTools: ToolDefinition[] = [
  {
    definition: toolDefinition('ask_user', {
      type: 'object',
      properties: ASK_USER_QUESTION_PROPERTIES,
      required: ASK_USER_QUESTION_REQUIRED,
    }),
    handler: async (args, context: ToolContext) => {
      const { onAction } = context;
      const payload = readUserQuestion(args);
      if (!payload) {
        return JSON.stringify({
          success: false,
          error_code: 'QUESTION_REQUIRED',
          error: translateText(AGENT_LOCALE, 'aiEntityFeedback.questionRequired'),
        });
      }

      const bookId = typeof context?.bookId === 'string' ? context.bookId : undefined;
      const outcome = await askUserQuestion(bookId, payload);
      switch (outcome.status) {
        case 'skipped':
          return handleAskUserSkipped(payload, onAction);
        case 'unavailable':
          return JSON.stringify({
            success: false,
            error_code: 'ASK_UI_UNAVAILABLE',
            error: translateText(AGENT_LOCALE, 'aiEntityFeedback.askUnavailable'),
          });
        case 'failed':
          return JSON.stringify(buildAskUserErrorJson(payload.question, outcome.error));
        case 'answered':
          return presentAskUserResult(payload, outcome.result, onAction);
      }
    },
  },
  {
    definition: toolDefinition('ask_user_batch', {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          description: describeTool('ask_user_batch.parameters.properties.questions'),
          items: {
            type: 'object',
            properties: ASK_USER_QUESTION_PROPERTIES,
            required: ASK_USER_QUESTION_REQUIRED,
          },
        },
      },
      required: ['questions'],
    }),
    handler: async (args, context: ToolContext) => {
      const { onAction } = context;
      // 空白的问题跳过但保留位置：ask-user store 按输入数组的下标给出 question_index，交给界面
      // 的问题与 action 记录的 questions 都必须按原始下标对齐，避免之后用
      // questions[question_index] 对回问题时错位或越界。
      const questions = readUserQuestions(args.questions).map(
        (question) => question ?? { question: '' },
      );
      const questionTextsByIndex = questions.map((question) => question.question);

      if (!questionTextsByIndex.some(Boolean)) {
        return JSON.stringify({
          success: false,
          error_code: 'QUESTIONS_REQUIRED',
          error: translateText(AGENT_LOCALE, 'aiEntityFeedback.questionsRequired'),
        });
      }

      const batchErrorJson = (error: unknown) =>
        JSON.stringify({
          success: false,
          error_code: localizedErrorCode(error),
          error: localizedErrorMessage(error, AGENT_LOCALE, 'aiEntityFeedback.askFailed'),
        });

      const bookId = typeof context?.bookId === 'string' ? context.bookId : undefined;
      const outcome = await askUserQuestions(bookId, { questions });

      // 书籍级配置：若开启“跳过 AI 追问”，则直接返回 cancelled（不弹 UI）
      if (outcome.status === 'skipped') {
        if (onAction) {
          onAction({
            type: 'ask',
            entity: 'user',
            data: {
              tool_name: 'ask_user_batch',
              questions: questionTextsByIndex,
              cancelled: true,
              answers: [],
            },
          });
        }

        return JSON.stringify(describeAnswers({ cancelled: true, answers: [] }));
      }

      if (outcome.status === 'unavailable') {
        return JSON.stringify({
          success: false,
          error_code: 'ASK_UI_UNAVAILABLE',
          error: translateText(AGENT_LOCALE, 'aiEntityFeedback.askBatchUnavailable'),
        });
      }
      if (outcome.status === 'failed') return batchErrorJson(outcome.error);

      try {
        const { result } = outcome;

        if (onAction) {
          onAction({
            type: 'ask',
            entity: 'user',
            data: {
              tool_name: 'ask_user_batch',
              questions: questionTextsByIndex,
              answers: result.answers,
              ...(result.cancelled ? { cancelled: true } : {}),
            },
          });
        }

        return JSON.stringify(describeAnswers(result));
      } catch (error) {
        return batchErrorJson(error);
      }
    },
  },
];
