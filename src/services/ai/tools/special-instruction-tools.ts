import { agentText } from 'src/i18n/translate';
import { BookService } from 'src/services/book-service';
import { ChapterService } from 'src/services/chapter-service';
import type { Chapter, Novel } from 'src/models/novel';
import { caughtToolErrorJson, toolErrorJson } from './tool-feedback';
import { describeTool, toolDefinition } from 'src/services/agent-base/tool-descriptions';
import {
  INSTRUCTION_TASKS,
  planInstructionsUpdate,
  readInstructions,
  saveInstructions,
  type InstructionTask,
} from 'src/services/agent-base/special-instructions';
import { parseToolArgs, type ToolDefinition } from './types';

/**
 * 书籍级 / 章节级特殊指令（翻译 / 润色 / 校对）的查看与修改工具。
 * 仅提供给聊天助手：用户发现译法问题时，助手把纠正规则写进指令，影响后续任务。
 */

async function loadBook(bookId: string | undefined) {
  if (!bookId) return { error: toolErrorJson('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired') };
  const book = await BookService.getBookById(bookId);
  if (!book) {
    return {
      error: toolErrorJson('BOOK_NOT_FOUND', 'aiEntityFeedback.bookMissing', { id: bookId }),
    };
  }
  return { book };
}

function findChapter(book: Novel, chapterId: string) {
  const found = ChapterService.findChapterById(book, chapterId);
  if (found) return { chapter: found.chapter };
  return {
    error: toolErrorJson('CHAPTER_NOT_FOUND', 'aiEntityFeedback.chapterMissing', {
      id: chapterId,
    }),
  };
}

type UpdateArgs = {
  scope?: unknown;
  chapter_id?: unknown;
  task?: unknown;
  mode?: unknown;
  instructions?: unknown;
};

/** 校验 update_special_instructions 参数，返回错误 JSON 或规范化后的参数 */
function validateUpdateArgs(args: UpdateArgs):
  | { error: string }
  | {
      scope: 'book' | 'chapter';
      chapterId: string | undefined;
      task: InstructionTask;
      mode: 'append' | 'replace';
      instructions: string;
    } {
  const { scope, chapter_id, task, mode = 'append', instructions } = args;
  if (scope !== 'book' && scope !== 'chapter') {
    return { error: toolErrorJson('INVALID_SCOPE', 'aiBookFeedback.instructionScopeInvalid') };
  }
  if (!INSTRUCTION_TASKS.includes(task as InstructionTask)) {
    return { error: toolErrorJson('INVALID_TASK', 'aiBookFeedback.instructionTaskInvalid') };
  }
  if (mode !== 'append' && mode !== 'replace') {
    return { error: toolErrorJson('INVALID_MODE', 'aiBookFeedback.instructionModeInvalid') };
  }
  // append 必须有内容；replace 允许空串以清除指令
  if (typeof instructions !== 'string' || (mode === 'append' && !instructions.trim())) {
    return { error: toolErrorJson('INSTRUCTIONS_REQUIRED', 'aiBookFeedback.instructionsRequired') };
  }
  if (scope === 'chapter' && (typeof chapter_id !== 'string' || !chapter_id)) {
    return { error: toolErrorJson('CHAPTER_ID_REQUIRED', 'aiEntityFeedback.chapterRequired') };
  }
  return {
    scope,
    chapterId: typeof chapter_id === 'string' ? chapter_id : undefined,
    task: task as InstructionTask,
    mode,
    instructions,
  };
}

export const specialInstructionTools: ToolDefinition[] = [
  {
    definition: toolDefinition('get_special_instructions', {
      type: 'object',
      properties: {
        chapter_id: {
          type: 'string',
          description: describeTool('get_special_instructions.parameters.properties.chapter_id'),
        },
      },
      required: [],
    }),
    handler: async (args, { bookId, onAction }) => {
      const { chapter_id } = parseToolArgs<{ chapter_id?: string }>(args);
      const loaded = await loadBook(bookId);
      if ('error' in loaded) return loaded.error;
      const { book } = loaded;
      try {
        let chapterInstructions: Record<string, string> | undefined;
        if (chapter_id) {
          const found = findChapter(book, chapter_id);
          if ('error' in found) return found.error;
          chapterInstructions = { chapter_id, ...readInstructions(found.chapter) };
        }
        onAction?.({
          type: 'read',
          entity: 'book',
          data: { book_id: book.id, tool_name: 'get_special_instructions' },
        });
        return JSON.stringify({
          success: true,
          book_instructions: readInstructions(book),
          ...(chapterInstructions ? { chapter_instructions: chapterInstructions } : {}),
        });
      } catch (error) {
        return caughtToolErrorJson(
          error,
          'INSTRUCTIONS_GET_FAILED',
          'aiBookFeedback.instructionsGetFailed',
        );
      }
    },
  },
  {
    definition: toolDefinition('update_special_instructions', {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['book', 'chapter'],
          description: describeTool('update_special_instructions.parameters.properties.scope'),
        },
        chapter_id: {
          type: 'string',
          description: describeTool('update_special_instructions.parameters.properties.chapter_id'),
        },
        task: {
          type: 'string',
          enum: [...INSTRUCTION_TASKS],
          description: describeTool('update_special_instructions.parameters.properties.task'),
        },
        mode: {
          type: 'string',
          enum: ['append', 'replace'],
          description: describeTool('update_special_instructions.parameters.properties.mode'),
        },
        instructions: {
          type: 'string',
          description: describeTool(
            'update_special_instructions.parameters.properties.instructions',
          ),
        },
      },
      required: ['scope', 'task', 'instructions'],
    }),
    handler: async (args, { bookId, onAction }) => {
      const params = validateUpdateArgs(parseToolArgs<UpdateArgs>(args));
      if ('error' in params) return params.error;
      const loaded = await loadBook(bookId);
      if ('error' in loaded) return loaded.error;
      const { book } = loaded;
      try {
        // 合并与写入都在基底（agent-base/special-instructions），与外部 Agent 的同名工具共用
        let chapter: Chapter | undefined;
        if (params.scope === 'chapter') {
          const found = findChapter(book, params.chapterId!);
          if ('error' in found) return found.error;
          chapter = found.chapter;
        }
        const plan = planInstructionsUpdate(
          chapter ?? book,
          { [params.task]: params.instructions },
          params.mode,
        );
        if (!plan.ok) {
          return toolErrorJson('INSTRUCTIONS_REQUIRED', 'aiBookFeedback.instructionsRequired');
        }
        await saveInstructions(book, chapter, plan.next, book.targetLanguage ?? 'zh-CN');
        const previous = plan.previous[params.task] ?? '';
        const next = plan.next[params.task] ?? '';
        onAction?.({
          type: 'update',
          entity: params.scope,
          data: {
            book_id: book.id,
            ...(params.chapterId ? { chapter_id: params.chapterId } : {}),
            tool_name: 'update_special_instructions',
          },
        });
        return JSON.stringify({
          success: true,
          message: agentText('aiBookFeedback.instructionsUpdated'),
          scope: params.scope,
          ...(params.chapterId ? { chapter_id: params.chapterId } : {}),
          task: params.task,
          old_instructions: previous,
          new_instructions: next,
        });
      } catch (error) {
        return caughtToolErrorJson(
          error,
          'INSTRUCTIONS_UPDATE_FAILED',
          'aiBookFeedback.instructionsUpdateFailed',
        );
      }
    },
  },
];
