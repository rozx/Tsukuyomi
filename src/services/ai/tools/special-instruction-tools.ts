import { agentText } from 'src/i18n/translate';
import type { Chapter, Novel } from 'src/models/novel';
import { findChapterById } from 'src/utils/book-chapters';
import { loadStoredBook } from 'src/services/agent-base/library/book-access';
import { caughtToolErrorJson, toolErrorJson } from './tool-feedback';
import { catalogTool } from 'src/services/agent-base/tooling/tool-catalog';
import {
  instructionsByArgument,
  planInstructionsUpdate,
  readInstructions,
  readInstructionsRequest,
  saveInstructions,
} from 'src/services/agent-base/worldbuilding/special-instructions';
import { parseToolArgs, type ToolDefinition } from './types';

/**
 * 书籍级 / 章节级特殊指令（翻译 / 润色 / 校对）的查看与修改工具。
 * 仅提供给聊天助手：用户发现译法问题时，助手把纠正规则写进指令，影响后续任务。
 */

async function loadBook(bookId: string | undefined) {
  if (!bookId) return { error: toolErrorJson('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired') };
  const book = await loadStoredBook(bookId);
  if (!book) {
    return {
      error: toolErrorJson('BOOK_NOT_FOUND', 'aiEntityFeedback.bookMissing', { id: bookId }),
    };
  }
  return { book };
}

function findChapter(book: Novel, chapterId: string) {
  const found = findChapterById(book, chapterId);
  if (found) return { chapter: found.chapter };
  return {
    error: toolErrorJson('CHAPTER_NOT_FOUND', 'aiEntityFeedback.chapterMissing', {
      id: chapterId,
    }),
  };
}

export const specialInstructionTools: ToolDefinition[] = [
  {
    definition: catalogTool('get_special_instructions'),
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
    definition: catalogTool('update_special_instructions'),
    handler: async (args, { bookId, onAction }) => {
      // 参数的读法、合并与写入都在基底（agent-base/worldbuilding/special-instructions），与外部 Agent 的同名工具共用
      const parsed = parseToolArgs<Record<string, unknown>>(args);
      const { fields, mode } = readInstructionsRequest(parsed);
      if (!mode) return toolErrorJson('INVALID_MODE', 'aiBookFeedback.instructionModeInvalid');
      const chapterId = typeof parsed.chapter_id === 'string' ? parsed.chapter_id.trim() : '';
      const loaded = await loadBook(bookId);
      if ('error' in loaded) return loaded.error;
      const { book } = loaded;
      try {
        let chapter: Chapter | undefined;
        if (chapterId) {
          const found = findChapter(book, chapterId);
          if ('error' in found) return found.error;
          chapter = found.chapter;
        }
        const plan = planInstructionsUpdate(chapter ?? book, fields, mode);
        if (!plan.ok) {
          return toolErrorJson('INSTRUCTIONS_REQUIRED', 'aiBookFeedback.instructionsRequired');
        }
        await saveInstructions(book, chapter, plan.next, book.targetLanguage ?? 'zh-CN');
        const scope = chapter ? 'chapter' : 'book';
        onAction?.({
          type: 'update',
          entity: scope,
          data: {
            book_id: book.id,
            ...(chapter ? { chapter_id: chapter.id } : {}),
            tool_name: 'update_special_instructions',
          },
        });
        return JSON.stringify({
          success: true,
          message: agentText('aiBookFeedback.instructionsUpdated'),
          scope,
          ...(chapter ? { chapter_id: chapter.id } : {}),
          mode,
          old_instructions: instructionsByArgument(plan.previous),
          new_instructions: instructionsByArgument(plan.next),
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
