import type { AppLocale } from 'src/models/locale';
import {
  TodoListService,
  type TodoItem,
  type TodoParagraphInput,
} from 'src/services/todo-list-service';
import type { TaskStatus } from './guide/task-flow';

/**
 * 基底 · 任务各阶段的预定义待办：站内翻译 / 润色 / 校对任务进入一个阶段时生成的清单，
 * 按任务、阶段与第几块区分（模型自己用待办工具建的待办在 todos）。清单写什么由任务执行器决定，
 * 这里负责新建、找回、自动推进与换块时的清理。
 */

/** 一份预定义待办属于哪个任务、哪个阶段、第几块 */
export interface PhaseTodoScope {
  taskId: string;
  phase: TaskStatus;
  chunkIndex: number;
}

function belongsToPhase(todo: TodoItem, scope: PhaseTodoScope): boolean {
  return (
    todo.predefined === true &&
    todo.taskState === scope.phase &&
    todo.chunkIndex === scope.chunkIndex
  );
}

/** 这个任务在这个阶段、这一块的预定义待办，按新建的先后 */
export function listPhaseTodos(scope: PhaseTodoScope): TodoItem[] {
  return TodoListService.getTodosByTaskId(scope.taskId).filter((todo) =>
    belongsToPhase(todo, scope),
  );
}

/**
 * 自动推进：任务里没有进行中的待办时，把给出的待办里第一条未开始的推进为进行中。
 * 只在给出的（当前阶段的）待办里挑，早先阶段留下的未开始待办不会被推进。
 * @returns 给出的待办，被推进的那条换成推进之后的
 */
function promoteFirstPending(taskId: string, phaseTodos: TodoItem[]): TodoItem[] {
  if (phaseTodos.length === 0) return phaseTodos;
  if (TodoListService.getTodosByTaskId(taskId).some((todo) => todo.status === 'working')) {
    return phaseTodos;
  }
  // 以存储里现在的状态为准：给出的可能是新建时的快照，状态或已被别处改过
  const first = phaseTodos.find(
    (todo) => TodoListService.getTodoById(todo.id)?.status === 'pending',
  );
  if (!first) return phaseTodos;
  const updated = TodoListService.markTodoAsWorking(first.id);
  return phaseTodos.map((todo) => (todo.id === updated.id ? updated : todo));
}

/**
 * 这个阶段、这一块是否已经生成过预定义待办（恢复执行的情形）。
 * 生成过时顺带补一次自动推进：待办还在，但可能没有进行中的一条。
 */
export function resumePhaseTodos(scope: PhaseTodoScope): boolean {
  const existing = listPhaseTodos(scope);
  if (existing.length === 0) return false;
  promoteFirstPending(scope.taskId, existing);
  return true;
}

/** 要新建的一条预定义待办 */
export interface PhaseTodoDraft {
  text: string;
  /** 这一条要处理的段落（翻译阶段按批列出） */
  paragraphInputs?: TodoParagraphInput[];
}

/**
 * 新建一个阶段的预定义待办，并在任务里没有进行中的待办时把第一条推进为进行中。
 * @param locale 待办记录的界面语言
 * @returns 新建的待办，按给出的先后（被推进的那条是推进之后的）
 */
export function createPhaseTodos(
  scope: PhaseTodoScope,
  drafts: readonly PhaseTodoDraft[],
  locale: AppLocale,
): TodoItem[] {
  const created = drafts.map((draft) =>
    TodoListService.createTodo(draft.text, scope.taskId, undefined, {
      uiLocale: locale,
      ...(draft.paragraphInputs ? { paragraphInputs: draft.paragraphInputs } : {}),
      predefined: true,
      taskState: scope.phase,
      chunkIndex: scope.chunkIndex,
    }),
  );
  return promoteFirstPending(scope.taskId, created);
}

/**
 * 开始新的一块时清掉之前各块留下的待办（含模型自己建的：它们没有标块，按第 0 块算）。
 * 否则待办工具与界面会把前面各块的完成记录带进这一块。
 */
export function clearEarlierChunkTodos(taskId: string, chunkIndex: number): void {
  if (chunkIndex <= 0) return;
  for (const todo of TodoListService.getTodosByTaskId(taskId)) {
    if ((todo.chunkIndex ?? 0) < chunkIndex) TodoListService.deleteTodo(todo.id);
  }
}
