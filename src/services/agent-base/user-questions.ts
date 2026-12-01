import { GlobalConfig } from 'src/services/global-config-cache';
import type {
  AskUserBatchPayload,
  AskUserBatchResult,
  AskUserPayload,
  AskUserResult,
} from 'src/stores/ask-user';

/**
 * 基底 · 向用户提问并等待回答（站内的 ask_user / ask_user_batch）。
 * 书籍设置了「跳过 AI 追问」时不弹出界面；否则把问题交给界面挂在 window 上的提问入口，
 * 等用户回答或取消。工具只整理问题、上报操作并把这里的结果写成工具 JSON。
 */

export type AskOutcome<Result> =
  /** 这本书设置了跳过追问：没有提问 */
  | { status: 'skipped' }
  /** 没有可用的提问界面 */
  | { status: 'unavailable' }
  /** 用户已回答或取消（看 result.cancelled） */
  | { status: 'answered'; result: Result }
  /** 提问过程出错；error 是界面抛出的错误 */
  | { status: 'failed'; error: unknown };

interface AskBridges {
  __lunaAskUser?: (payload: AskUserPayload) => Promise<AskUserResult>;
  __lunaAskUserBatch?: (payload: AskUserBatchPayload) => Promise<AskUserBatchResult>;
}

async function ask<Payload, Result>(
  bookId: string | undefined,
  payload: Payload,
  bridge: (bridges: AskBridges) => ((payload: Payload) => Promise<Result>) | undefined,
): Promise<AskOutcome<Result>> {
  if (bookId && (await GlobalConfig.isSkipAskUserEnabledForBook(bookId))) {
    return { status: 'skipped' };
  }
  const askFn = typeof window === 'undefined' ? undefined : bridge(window as unknown as AskBridges);
  if (!askFn) return { status: 'unavailable' };
  try {
    return { status: 'answered', result: await askFn(payload) };
  } catch (error) {
    return { status: 'failed', error };
  }
}

/** 问用户一个问题 */
export function askUserQuestion(
  bookId: string | undefined,
  payload: AskUserPayload,
): Promise<AskOutcome<AskUserResult>> {
  return ask(bookId, payload, (bridges) => bridges.__lunaAskUser);
}

/** 一次问用户多个问题 */
export function askUserQuestions(
  bookId: string | undefined,
  payload: AskUserBatchPayload,
): Promise<AskOutcome<AskUserBatchResult>> {
  return ask(bookId, payload, (bridges) => bridges.__lunaAskUserBatch);
}
