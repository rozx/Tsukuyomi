import type { AppLocale } from 'src/models/locale';
import type { Chapter, Novel } from 'src/models/novel';
import { titleOriginal } from 'src/services/localization/title-edit';
import { useBooksStore } from 'src/stores/books';

/**
 * 基底 · 特殊指令（书籍级 / 章节级的翻译、润色、校对指令）：读取、按任务取用、合并与写入。
 * 站内聊天助手的工具与外部 Agent（MCP）的同名工具都走这里：参数相同（三类指令各一个参数，
 * 可一次改多类），默认都是追加。
 */

export const INSTRUCTION_TASKS = ['translation', 'polish', 'proofreading'] as const;
export type InstructionTask = (typeof INSTRUCTION_TASKS)[number];
export type InstructionMode = 'append' | 'replace';

const INSTRUCTION_FIELDS = {
  translation: 'translationInstructions',
  polish: 'polishInstructions',
  proofreading: 'proofreadingInstructions',
} as const satisfies Record<InstructionTask, keyof Novel & keyof Chapter>;

type InstructionField = (typeof INSTRUCTION_FIELDS)[InstructionTask];
export type InstructionHolder = Partial<Record<InstructionField, string | undefined>>;

/** 工具参数里各类指令的参数名，两个通道相同 */
const INSTRUCTION_ARGUMENTS = {
  translation: 'translation_instructions',
  polish: 'polish_instructions',
  proofreading: 'proofreading_instructions',
} as const satisfies Record<InstructionTask, string>;

/**
 * 读工具参数里给出的各类指令与写入方式。不给 mode 时追加（不会盖掉已有的指令）；
 * mode 不是 append / replace 时为 null，由调用方报错。
 */
export function readInstructionsRequest(args: Record<string, unknown>): {
  fields: Partial<Record<InstructionTask, string>>;
  mode: InstructionMode | null;
} {
  const fields: Partial<Record<InstructionTask, string>> = {};
  for (const task of INSTRUCTION_TASKS) {
    const value = args[INSTRUCTION_ARGUMENTS[task]];
    if (typeof value === 'string') fields[task] = value;
  }
  const mode =
    args.mode === undefined
      ? 'append'
      : args.mode === 'append' || args.mode === 'replace'
        ? args.mode
        : null;
  return { fields, mode };
}

/** 按工具的参数名给出各类指令的全文（只含给出的那几类） */
export function instructionsByArgument(
  values: Partial<Record<InstructionTask, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const task of INSTRUCTION_TASKS) {
    const value = values[task];
    if (value !== undefined) out[INSTRUCTION_ARGUMENTS[task]] = value;
  }
  return out;
}

/** 书或章节上三类任务的指令；没有时为空字符串 */
export function readInstructions(holder: InstructionHolder): Record<InstructionTask, string> {
  return {
    translation: holder.translationInstructions ?? '',
    polish: holder.polishInstructions ?? '',
    proofreading: holder.proofreadingInstructions ?? '',
  };
}

/** 某类任务实际生效的指令：章节级有内容时覆盖书籍级 */
export function resolveSpecialInstructionsForTask(
  book: InstructionHolder,
  chapter: InstructionHolder | undefined,
  taskType: InstructionTask,
): string | undefined {
  const field = INSTRUCTION_FIELDS[taskType];
  return chapter?.[field] || book[field];
}

/** append 模式按行追加，原指令为空时不留多余换行；replace 整体替换 */
export function mergeInstructions(previous: string, addition: string, mode: InstructionMode) {
  const next = addition.trim();
  if (mode === 'replace' || !previous.trim()) return next;
  return `${previous.trimEnd()}\n${next}`;
}

export type InstructionsPlan =
  | { ok: false; reason: 'NO_FIELDS' | 'EMPTY_APPEND' }
  | {
      ok: true;
      /** 写入的各类任务改之前的全文 */
      previous: Partial<Record<InstructionTask, string>>;
      /** 写入的各类任务改之后的全文；空字符串表示清除 */
      next: Partial<Record<InstructionTask, string>>;
    };

/**
 * 算出一次修改之后各类指令的全文，不写入。
 * replace 时空字符串表示清除；append 时内容为空算错误，避免什么也没追加却回报成功。
 * @param fields 要修改的任务及其内容；没有给的任务不动
 */
export function planInstructionsUpdate(
  holder: InstructionHolder,
  fields: Partial<Record<InstructionTask, string>>,
  mode: InstructionMode,
): InstructionsPlan {
  const current = readInstructions(holder);
  const previous: Partial<Record<InstructionTask, string>> = {};
  const next: Partial<Record<InstructionTask, string>> = {};
  let given = 0;
  for (const task of INSTRUCTION_TASKS) {
    const value = fields[task];
    if (typeof value !== 'string') continue;
    given += 1;
    if (mode === 'append' && !value.trim()) return { ok: false, reason: 'EMPTY_APPEND' };
    previous[task] = current[task];
    next[task] = mergeInstructions(current[task], value, mode);
  }
  return given === 0 ? { ok: false, reason: 'NO_FIELDS' } : { ok: true, previous, next };
}

/**
 * 写入算好的指令（planInstructionsUpdate 的 next）。章节级经由标题编辑的入口写入，
 * 只改这一章的字段、不整体覆盖卷章结构；清除的字段不留空字符串。
 */
export async function saveInstructions(
  book: Novel,
  chapter: Chapter | undefined,
  next: Partial<Record<InstructionTask, string>>,
  language: AppLocale,
): Promise<void> {
  const updates: InstructionHolder = {};
  for (const task of INSTRUCTION_TASKS) {
    const value = next[task];
    if (value !== undefined) updates[INSTRUCTION_FIELDS[task]] = value || undefined;
  }
  const booksStore = useBooksStore();
  if (!chapter) {
    await booksStore.updateBook(book.id, updates);
    return;
  }
  await booksStore.editTitle(
    book.id,
    language,
    {
      kind: 'chapter',
      id: chapter.id,
      expectedOriginal: titleOriginal(chapter.title),
      updates,
    },
    language,
  );
}
