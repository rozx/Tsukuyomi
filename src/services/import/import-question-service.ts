import { importError } from './import-error';
import type {
  ImportPendingQuestion,
  ImportQuestionAnswer,
  ImportQuestionItem,
  ImportRunContext,
  ImportTask,
} from 'src/models/import';
import { ImportRepository } from './import-repository';
import type { NewEvent } from './import-repository';
import {
  ANSWER_PENDING,
  askUserThrough,
  describeAnswer,
  describeAnswers,
  readUserQuestion,
  readUserQuestions,
} from 'src/services/agent-base/tasks/user-questions';
import type { AskUserPayload } from 'src/stores/ask-user';

type AskTool = 'ask_user' | 'ask_user_batch';
type AnswerInput = ImportQuestionAnswer['answers'];

/** 仍等待用户实际回答的必要问题；已回答但尚未补入工具结果的问题不再阻止继续执行。 */
export function awaitingImportAnswer(task: ImportTask): boolean {
  return Boolean(task.pendingQuestion?.required && !task.pendingQuestion.answer);
}

/** 基底整理好的问题存成导入任务上的题目；问题为空白时报参数错误 */
function questionItem(question: AskUserPayload | null): ImportQuestionItem {
  if (!question)
    throw importError('INVALID_ARGUMENTS', 'invalidArgumentsQuestionMustBeNonempty', {});
  return {
    question: question.question,
    suggestedAnswers: question.suggested_answers ?? [],
    allowFreeText: question.allow_free_text !== false,
    ...(question.placeholder !== undefined ? { placeholder: question.placeholder } : {}),
    ...(question.max_length !== undefined ? { maxLength: question.max_length } : {}),
  };
}

/** 问题的整理用基底的同一份；与普通助手不同，一批里有空白的问题时整次报错 */
function questionItems(tool: AskTool, args: Record<string, unknown>): ImportQuestionItem[] {
  if (tool === 'ask_user') return [questionItem(readUserQuestion(args))];
  const items = readUserQuestions(args.questions).map(questionItem);
  if (!items.length)
    throw importError('INVALID_ARGUMENTS', 'invalidArgumentsQuestionsMustBeNonempty', {});
  return items;
}

/** 已保存的回答按基底的写法写成工具结果，模型在恢复后看到的与普通问答工具是同一种回答。 */
function answerResult(question: ImportPendingQuestion): Record<string, unknown> {
  const answers = question.answer!.answers.map((entry) => ({
    question_index: entry.questionIndex,
    answer: entry.answer,
    ...(entry.selectedIndex !== undefined ? { selected_index: entry.selectedIndex } : {}),
  }));
  if (question.tool !== 'ask_user') return describeAnswers({ cancelled: false, answers });
  const { question_index: _, ...first } = answers[0]!;
  return describeAnswer(question.question, { cancelled: false, ...first });
}

/**
 * 导入的提问方式：问题存进导入任务并让出运行，不等待界面；用户回答后恢复执行同一调用时
 * 取出回答、移除问题。恢复时不再整理参数，已保存的问题就是当时问的问题。
 */
async function presentOnTask(
  run: ImportRunContext,
  callId: string,
  tool: AskTool,
  args: Record<string, unknown>,
  finish: (data: unknown) => { events?: NewEvent[] },
): Promise<Record<string, unknown> | typeof ANSWER_PENDING> {
  const task = await ImportRepository.getTask(run.taskId);
  const existing = task?.pendingQuestion;
  if (existing?.toolCallId === callId && existing.answer) {
    return ImportRepository.mutateTask(
      run.taskId,
      (current) => {
        const question = current.pendingQuestion;
        if (question?.toolCallId !== callId || !question.answer)
          throw importError('QUESTION_CHANGED', 'questionChangedTheQuestionChanged', {});
        delete current.pendingQuestion;
        return Promise.resolve(answerResult(question));
      },
      { run, finish },
    );
  }
  if (existing?.toolCallId === callId) return ANSWER_PENDING;
  const items = questionItems(tool, args);
  await ImportRepository.mutateTask(
    run.taskId,
    (current) => {
      const id = crypto.randomUUID();
      current.pendingQuestion = {
        id,
        toolCallId: callId,
        kind: 'general',
        required: true,
        tool,
        items,
        question: items.map((item) => item.question).join('\n'),
        options: items[0]!.suggestedAnswers.map((label, index) => ({
          id: String(index),
          label,
        })),
        scopeRevision: current.draft.novelScope.revision,
        draftRevision: current.draft.revision,
      };
      return Promise.resolve(id);
    },
    {
      run,
      finish: (questionId) => ({
        events: [{ kind: 'question', callId, toolName: tool, data: { questionId, items } }],
      }),
    },
  );
  return ANSWER_PENDING;
}

function checkAnswer(item: ImportQuestionItem, entry: AnswerInput[number]): void {
  const answer = entry.answer.trim();
  if (!answer) throw importError('INVALID_ANSWER', 'invalidAnswerAnswersMustBeNonempty', {});
  if (item.maxLength && answer.length > item.maxLength)
    throw importError('INVALID_ANSWER', 'invalidAnswerAnswersAreLimitedToDetailCharacters', {
      value1: String(item.maxLength),
    });
  if (entry.selectedIndex !== undefined && item.suggestedAnswers[entry.selectedIndex] !== answer)
    throw importError('INVALID_ANSWER', 'invalidAnswerTheSelectedOptionDoesNotMatch', {});
  if (!item.allowFreeText && !item.suggestedAnswers.includes(answer))
    throw importError('INVALID_ANSWER', 'invalidAnswerChooseOnlyFromTheProvidedOptions', {});
}

function normalizedAnswers(question: ImportPendingQuestion, answers: AnswerInput): AnswerInput {
  const items = question.items ?? [];
  const indexes = new Set(answers.map((entry) => entry.questionIndex));
  // 部分回答等同于中途取消，不能解除等待
  if (answers.length !== items.length || indexes.size !== items.length)
    throw importError('INVALID_ANSWER', 'invalidAnswerAnswerEveryQuestion', {});
  return [...answers]
    .sort((a, b) => a.questionIndex - b.questionIndex)
    .map((entry) => {
      const item = items[entry.questionIndex];
      if (!item) throw importError('INVALID_ANSWER', 'invalidAnswerInvalidQuestionIndex', {});
      checkAnswer(item, entry);
      return { ...entry, answer: entry.answer.trim() };
    });
}

export class ImportQuestionService {
  /**
   * Agent 提问：经由基底向用户提问，提问方式是「存进导入任务并让出运行」。已回答时返回原格式
   * 的工具结果并移除问题；返回 undefined 表示仍在等待用户回答。
   */
  static async ask(
    run: ImportRunContext,
    callId: string,
    tool: AskTool,
    args: Record<string, unknown>,
    finish: (data: unknown) => { events?: NewEvent[] },
  ): Promise<unknown> {
    // 不给书籍：导入的问题不受目标小说「跳过 AI 追问」设置的影响
    const outcome = await askUserThrough(args, (asked) =>
      presentOnTask(run, callId, tool, asked, finish),
    );
    switch (outcome.status) {
      case 'answered':
        return outcome.result;
      case 'failed':
        throw outcome.error;
      default:
        return undefined;
    }
  }

  /** 用户在导入工作台回答 Agent 的问题；取消、部分回答或其他任务的回答都不解除等待。 */
  static async answer(
    taskId: string,
    questionId: string,
    answers: AnswerInput,
  ): Promise<ImportTask> {
    return ImportRepository.mutateTask(
      taskId,
      (task) => {
        const question = task.pendingQuestion;
        if (
          !question ||
          question.id !== questionId ||
          question.kind !== 'general' ||
          question.answer ||
          question.scopeRevision !== task.draft.novelScope.revision
        )
          throw importError(
            'QUESTION_CHANGED',
            'questionChangedTheQuestionChangedOrWasAlready',
            {},
          );
        question.answer = { answers: normalizedAnswers(question, answers), answeredAt: Date.now() };
        if (task.state === 'waiting_user') task.state = 'paused';
        return Promise.resolve(task);
      },
      {
        finish: (task) => ({
          events: [
            {
              kind: 'answer',
              callId: task.pendingQuestion!.toolCallId,
              data: { questionId, answers: task.pendingQuestion!.answer!.answers },
            },
          ],
        }),
      },
    );
  }
}
