import { agentText, translateText } from 'src/i18n/translate';
import type { MessageKey } from 'src/i18n/types';
import type { ExecutionLanguages, AppLocale } from 'src/models/locale';
import { captureExecutionLanguages } from './execution-languages';
/**
 * TodoWorkflow — 结构化待办事项工作流
 * 负责预定义待办模板、状态入口生成、gate 检查和上下文块构建
 */

import type { TodoItem, TodoParagraphInput } from 'src/services/todo-list-service';
import {
  clearEarlierChunkTodos,
  createPhaseTodos,
  listPhaseTodos,
  resumePhaseTodos,
  type PhaseTodoScope,
} from 'src/services/agent-base/tasks/todos';
import { MAX_TRANSLATION_BATCH_SIZE } from 'src/services/ai/constants';
import { getPhaseChecklist } from 'src/services/agent-base/guide/checklists';
import type { TaskType, TaskStatus } from './task-types';

/** 预定义待办模板（固定文本） */
type TodoTemplate = string[];

/** working 状态的动态配置 */
export interface WorkingTodoConfig {
  paragraphIds: string[];
  chunkText: string;
  paragraphInputs?: readonly TodoParagraphInput[];
  chunkIndex: number;
  chapterTitle?: string | undefined;
}

/** gate 检查结果 */
export interface GateResult {
  allowed: boolean;
  incompleteItems: TodoItem[];
}

function getTemplates(
  taskType: TaskType,
  state: TaskStatus,
  isBriefPlanning: boolean,
  uiLocale: AppLocale,
): TodoTemplate | null {
  if (state === 'planning')
    return getPhaseChecklist(isBriefPlanning ? 'brief' : 'planning', uiLocale);
  return state === 'review' && taskType === 'translation'
    ? getPhaseChecklist('review', uiLocale)
    : null;
}

function buildWorkingTodos(
  config: WorkingTodoConfig,
  uiLocale: AppLocale,
): Array<{ text: string; paragraphInputs?: TodoParagraphInput[] }> {
  const { paragraphIds, chunkIndex, chapterTitle } = config;
  const todos: Array<{ text: string; paragraphInputs?: TodoParagraphInput[] }> = [];
  if (chunkIndex === 0 && chapterTitle)
    todos.push({ text: translateText(uiLocale, 'aiWorkflow.title', { title: chapterTitle }) });
  const total = Math.ceil(paragraphIds.length / MAX_TRANSLATION_BATCH_SIZE);
  const inputs = new Map(config.paragraphInputs?.map((paragraph) => [paragraph.id, paragraph]));
  for (let index = 0; index < total; index++) {
    const ids = paragraphIds.slice(
      index * MAX_TRANSLATION_BATCH_SIZE,
      (index + 1) * MAX_TRANSLATION_BATCH_SIZE,
    );
    const paragraphInputs = ids.map(
      (id, offset) =>
        inputs.get(id) ?? {
          id,
          displayIndex: index * MAX_TRANSLATION_BATCH_SIZE + offset + 1,
        },
    );
    // 只列编号与 ID：原文已在分块上下文里，待办文本每轮都会进上下文，带原文预览会重复堆积
    const lines = paragraphInputs
      .map((paragraph) => `  [${paragraph.displayIndex}] [${paragraph.id}]`)
      .join('\n');
    todos.push({
      text: translateText(uiLocale, total > 1 ? 'aiWorkflow.batch' : 'aiWorkflow.all', {
        index: index + 1,
        total,
        count: ids.length,
        lines,
      }),
      paragraphInputs,
    });
  }
  return todos;
}

/**
 * TodoWorkflow 类
 */
export class TodoWorkflow {
  private taskType: TaskType;
  private taskId: string;
  private chunkIndex: number;
  private isBriefPlanning: boolean;
  private readonly languages: ExecutionLanguages;
  private initializedStates: Set<TaskStatus> = new Set();

  constructor(
    taskType: TaskType,
    taskId: string,
    chunkIndex: number = 0,
    isBriefPlanning: boolean = false,
    languages: ExecutionLanguages = captureExecutionLanguages('zh-CN'),
  ) {
    this.languages = captureExecutionLanguages(languages.uiLocale, languages.targetLanguage);
    this.taskType = taskType;
    this.taskId = taskId;
    this.chunkIndex = chunkIndex;
    this.isBriefPlanning = isBriefPlanning;

    // 切换到新 chunk 时，清掉上一个 chunk 残留的待办（包括 agent 自创的 ad-hoc）。
    // 否则 list_todos 工具和 UI 都会把历史 chunk 的完成记录暴露给 agent / 用户，造成上下文混淆。
    clearEarlierChunkTodos(taskId, chunkIndex);
  }

  /** 某个阶段的预定义待办在基底里的归属：本任务、本块 */
  private phaseScope(phase: TaskStatus): PhaseTodoScope {
    return { taskId: this.taskId, phase, chunkIndex: this.chunkIndex };
  }

  /**
   * 为新状态生成预定义待办（仅首次进入时）
   * 对于 working 状态需要传入 config
   */
  generateForState(state: TaskStatus, config?: WorkingTodoConfig): TodoItem[] {
    if (state === 'end') return [];
    if (this.initializedStates.has(state)) return [];

    const scope = this.phaseScope(state);
    // 恢复场景：待办已存在但可能没有进行中项，基底会补一次自动推进
    const alreadyGenerated = resumePhaseTodos(scope);
    this.initializedStates.add(state);
    if (alreadyGenerated) return [];

    // 静态模板
    const templates = getTemplates(
      this.taskType,
      state,
      this.isBriefPlanning,
      this.languages.uiLocale,
    );
    if (templates) {
      return createPhaseTodos(
        scope,
        templates.map((text) => ({ text })),
        this.languages.uiLocale,
      );
    }

    // working 状态的动态模板
    if (state === 'working' && config) {
      return createPhaseTodos(
        scope,
        buildWorkingTodos(config, this.languages.uiLocale),
        this.languages.uiLocale,
      );
    }

    return [];
  }

  /**
   * 检查当前状态的 gate：所有预定义待办是否都已完成
   * 仅检查 predefined=true 的待办，忽略 agent 自创的 ad-hoc 待办
   */
  checkGate(currentState: TaskStatus): GateResult {
    const predefinedTodos = listPhaseTodos(this.phaseScope(currentState));

    // 如果该状态没有初始化过待办，则不阻塞
    if (!this.initializedStates.has(currentState)) {
      return { allowed: true, incompleteItems: [] };
    }

    const incompleteItems = predefinedTodos.filter((t) => t.status !== 'done');
    return {
      allowed: incompleteItems.length === 0,
      incompleteItems,
    };
  }

  /**
   * 构建 【待办清单】 上下文块
   */
  buildTodoContextBlock(currentState: TaskStatus): string {
    // 仅展示当前阶段/区块的 predefined 待办（ad-hoc 待办在 helper 里展示）
    const predefinedTodos = listPhaseTodos(this.phaseScope(currentState));
    if (predefinedTodos.length === 0) return '';

    const allDone = predefinedTodos.every((t) => t.status === 'done');

    // 只展开"当前项"的完整文本，其余一律折叠为首行。
    // working 阶段的待办正文含逐段清单（每段一行），全量展开会在每轮工具调用后
    // 被复制进上下文，长章节可轻易堆出上千行冗余。
    // 打卡协议放宽后模型可能不再标记 working，故回退到第一个未完成项，
    // 保证"当前该做的那一项"始终可见。
    const currentTodo =
      predefinedTodos.find((t) => t.status === 'working') ??
      predefinedTodos.find((t) => t.status !== 'done');

    let block = agentText('aiWorkflow.header');

    for (const todo of predefinedTodos) {
      const firstLine = todo.text.split('\n')[0]!;
      if (todo.status === 'done') {
        block += `✅ [${todo.id}] ${firstLine}\n`;
      } else if (todo.id === currentTodo?.id) {
        block += `→ [${todo.id}] ${todo.text}\n`;
      } else {
        block += `☐ [${todo.id}] ${firstLine}\n`;
      }
    }

    // 提醒行
    if (currentTodo) {
      const firstLine = currentTodo.text.split('\n')[0]!;
      block += agentText('aiWorkflow.current', { text: firstLine });
    }

    if (allDone) {
      block += agentText('aiWorkflow.complete');
    } else {
      block += agentText('aiWorkflow.incomplete');
    }

    return block;
  }
}
