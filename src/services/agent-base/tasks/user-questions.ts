import { GlobalConfig } from 'src/services/global-config-cache';
import type {
  AskUserBatchPayload,
  AskUserBatchResult,
  AskUserPayload,
  AskUserResult,
} from 'src/stores/ask-user';
import { readTrimmedString } from '../tooling/tool-args';

/**
 * 基底 · 向用户提问（ask_user / ask_user_batch）。问题怎么整理、提问有哪几种结局、回答写成
 * 什么结果只有这一份；问题怎么交给用户、回答怎么等到，由各 Agent 给出提问方式：站内是界面
 * 挂在 window 上的提问入口（弹出对话框，当场等用户回答或取消），导入 Agent 把问题存进导入
 * 任务并让出运行，用户回答后恢复。工具只上报操作并把这里的结果写成各自的回执。
 */

/**
 * 整理工具参数里的一个问题：问题与候选答案去掉首尾空白，空白的候选丢弃；没有候选答案时
 * 不能禁止自由输入（否则问题无法回答）；长度上限只收正数并取整。问题为空白时为 null。
 */
export function readUserQuestion(value: unknown): AskUserPayload | null {
  const entry = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const question = readTrimmedString(entry.question);
  if (!question) return null;
  const answers = Array.isArray(entry.suggested_answers)
    ? entry.suggested_answers.map(readTrimmedString).filter(Boolean)
    : undefined;
  return {
    question,
    ...(answers ? { suggested_answers: answers } : {}),
    ...(typeof entry.allow_free_text === 'boolean'
      ? { allow_free_text: entry.allow_free_text || !answers?.length }
      : {}),
    ...(typeof entry.placeholder === 'string' ? { placeholder: entry.placeholder } : {}),
    ...(typeof entry.submit_label === 'string' ? { submit_label: entry.submit_label } : {}),
    ...(typeof entry.cancel_label === 'string' ? { cancel_label: entry.cancel_label } : {}),
    ...(typeof entry.max_length === 'number' && entry.max_length > 0
      ? { max_length: Math.floor(entry.max_length) }
      : {}),
  };
}

/**
 * 整理一批问题：结果与给出的先后一一对应（回答按这个序号对回问题），空白的问题为 null。
 * 空白的问题是跳过还是报错由工具决定。
 */
export function readUserQuestions(value: unknown): Array<AskUserPayload | null> {
  return Array.isArray(value) ? value.map(readUserQuestion) : [];
}

/** 提问方式的答复：问题已交给用户、回答稍后才到（运行让出，之后恢复） */
export const ANSWER_PENDING = Symbol('answer-pending');

/**
 * 提问方式：把问题交给用户并带回答复。当场等不到回答的提问方式答复 ANSWER_PENDING。
 */
export type QuestionPresenter<Payload, Reply> = (payload: Payload) => Promise<Reply>;

export type AskOutcome<Result> =
  /** 这本书设置了跳过追问：没有提问 */
  | { status: 'skipped' }
  /** 没有可用的提问方式 */
  | { status: 'unavailable' }
  /** 用户已回答或取消（站内看 result.cancelled） */
  | { status: 'answered'; result: Result }
  /** 提问过程出错；error 是提问方式抛出的错误 */
  | { status: 'failed'; error: unknown };

/** 提问方式可能答复 ANSWER_PENDING 时，多一种「问题已保存，等用户回答」的结局 */
export type AskOutcomeOf<Reply> =
  | AskOutcome<Exclude<Reply, typeof ANSWER_PENDING>>
  | (typeof ANSWER_PENDING extends Reply ? { status: 'pending' } : never);

/**
 * 这本书是否设置了「跳过 AI 追问」（书库还没载入时先载入）。提问之前的把关与任务提示词里
 * 「不要向用户提问」的说明看的是同一个判断。
 */
export function isAskUserSkippedForBook(bookId: string): Promise<boolean> {
  return GlobalConfig.isSkipAskUserEnabledForBook(bookId);
}

/**
 * 经由给定的提问方式向用户提问。
 * @param bookId 给出时先看这本书是否设置了「跳过 AI 追问」；不给时不读这项设置
 */
export async function askUserThrough<Payload, Reply>(
  payload: Payload,
  present: QuestionPresenter<Payload, Reply> | undefined,
  bookId?: string,
): Promise<AskOutcomeOf<Reply>> {
  type Outcome = AskOutcomeOf<Reply>;
  if (bookId && (await isAskUserSkippedForBook(bookId))) {
    return { status: 'skipped' };
  }
  if (!present) return { status: 'unavailable' };
  try {
    const reply = await present(payload);
    if (reply === ANSWER_PENDING) return { status: 'pending' } as Outcome;
    return { status: 'answered', result: reply } as Outcome;
  } catch (error) {
    return { status: 'failed', error };
  }
}

interface AskBridges {
  __lunaAskUser?: QuestionPresenter<AskUserPayload, AskUserResult>;
  __lunaAskUserBatch?: QuestionPresenter<AskUserBatchPayload, AskUserBatchResult>;
}

/** 站内的提问方式：界面挂在 window 上的提问入口；没有界面时为空 */
function askBridges(): AskBridges {
  return typeof window === 'undefined' ? {} : (window as unknown as AskBridges);
}

/** 站内：问用户一个问题，等用户回答或取消 */
export function askUserQuestion(
  bookId: string | undefined,
  payload: AskUserPayload,
): Promise<AskOutcome<AskUserResult>> {
  return askUserThrough(payload, askBridges().__lunaAskUser, bookId);
}

/** 站内：一次问用户多个问题 */
export function askUserQuestions(
  bookId: string | undefined,
  payload: AskUserBatchPayload,
): Promise<AskOutcome<AskUserBatchResult>> {
  return askUserThrough(payload, askBridges().__lunaAskUserBatch, bookId);
}

/** 用户对一个问题的回答（或取消）写成给模型的结果；两边的 ask_user 用同一种写法 */
export function describeAnswer(question: string, result: AskUserResult) {
  return {
    success: !result.cancelled,
    ...(result.cancelled ? { cancelled: true } : {}),
    question,
    ...(typeof result.answer === 'string' ? { answer: result.answer } : {}),
    ...(typeof result.selected_index === 'number' ? { selected_index: result.selected_index } : {}),
  };
}

/** 用户对一批问题的回答（取消时为已答的部分）写成给模型的结果 */
export function describeAnswers(result: AskUserBatchResult) {
  return {
    success: !result.cancelled,
    ...(result.cancelled ? { cancelled: true } : {}),
    answers: result.answers,
  };
}
