import { toolErrorJson, caughtToolErrorJson, checkedToolBookContext } from './tool-feedback';
import { toolDefinition } from 'src/services/agent-base/tool-descriptions';
import { AGENT_LOCALE, translateText } from 'src/i18n/translate';
import { describeTool } from 'src/services/agent-base/tool-descriptions';
import { loadStoredBook } from 'src/services/agent-base/book-access';
import { resolveNavigationTarget } from 'src/services/agent-base/navigation';
import { getChapterDisplayTitle } from 'src/utils/novel-utils';
import type { ToolDefinition, ToolContext } from './types';

export const navigationTools: ToolDefinition[] = [
  {
    definition: toolDefinition('navigate_to_chapter', {
      type: 'object',
      properties: {
        chapter_id: {
          type: 'string',
          description: describeTool('navigate_to_chapter.parameters.properties.chapter_id'),
        },
      },
      required: ['chapter_id'],
    }),
    handler: async (args, context: ToolContext) => {
      const checked = checkedToolBookContext(context);
      if ('error' in checked) return checked.error;
      const { bookId, onAction, language } = checked;

      const { chapter_id } = args as {
        chapter_id: string;
      };
      if (!chapter_id) {
        return toolErrorJson('CHAPTER_ID_REQUIRED', 'aiEntityFeedback.chapterRequired');
      }

      try {
        const book = await loadStoredBook(bookId);
        if (!book) {
          return toolErrorJson('BOOK_NOT_FOUND', 'aiEntityFeedback.bookMissing', {
            id: bookId,
          });
        }

        // 查找章节（目标的确认在基底，与外部 Agent 的 navigate_to 共用）
        const target = await resolveNavigationTarget(book, { chapterId: chapter_id });
        if (!target.ok || !target.chapter) {
          return toolErrorJson('CHAPTER_NOT_FOUND', 'aiEntityFeedback.chapterMissing', {
            id: chapter_id,
          });
        }
        // 展示标题按本次执行的目标语言
        const chapterTitle = getChapterDisplayTitle(target.chapter, book, language);

        // 触发导航操作
        if (onAction) {
          onAction({
            type: 'navigate',
            entity: 'chapter',
            data: {
              book_id: bookId,
              chapter_id,
              chapter_title: chapterTitle,
            },
          });
        }

        return JSON.stringify({
          success: true,
          message: translateText(AGENT_LOCALE, 'aiEntityFeedback.navigatedChapter', {
            title: chapterTitle,
          }),
          book_id: bookId,
          chapter_id,
          chapter_title: chapterTitle,
        });
      } catch (error) {
        return caughtToolErrorJson(error, 'NAVIGATION_FAILED', 'aiEntityFeedback.navigationFailed');
      }
    },
  },
  {
    definition: toolDefinition('navigate_to_paragraph', {
      type: 'object',
      properties: {
        paragraph_id: {
          type: 'string',
          description: describeTool('navigate_to_paragraph.parameters.properties.paragraph_id'),
        },
      },
      required: ['paragraph_id'],
    }),
    handler: async (args, context: ToolContext) => {
      const checked = checkedToolBookContext(context);
      if ('error' in checked) return checked.error;
      const { bookId, onAction, language } = checked;

      const { paragraph_id } = args as {
        paragraph_id: string;
      };
      if (!paragraph_id) {
        return toolErrorJson('PARAGRAPH_ID_REQUIRED', 'aiEntityFeedback.paragraphRequired');
      }

      try {
        const book = await loadStoredBook(bookId);
        if (!book) {
          return toolErrorJson('BOOK_NOT_FOUND', 'aiEntityFeedback.bookMissing', {
            id: bookId,
          });
        }

        // 查找段落所在的章节（目标的确认在基底，与外部 Agent 的 navigate_to 共用）
        const target = await resolveNavigationTarget(book, { paragraphId: paragraph_id });
        if (!target.ok || !target.chapter) {
          return toolErrorJson('PARAGRAPH_NOT_FOUND', 'aiEntityFeedback.paragraphMissing', {
            id: paragraph_id,
          });
        }

        const { chapter } = target;
        const chapterTitle = getChapterDisplayTitle(chapter, book, language);

        // 触发导航操作
        if (onAction) {
          onAction({
            type: 'navigate',
            entity: 'paragraph',
            data: {
              book_id: bookId,
              chapter_id: chapter.id,
              chapter_title: chapterTitle,
              paragraph_id,
            },
          });
        }

        return JSON.stringify({
          success: true,
          message: translateText(AGENT_LOCALE, 'aiEntityFeedback.navigatedParagraph', {
            title: chapterTitle,
          }),
          book_id: bookId,
          chapter_id: chapter.id,
          chapter_title: chapterTitle,
          paragraph_id,
        });
      } catch (error) {
        return caughtToolErrorJson(error, 'NAVIGATION_FAILED', 'aiEntityFeedback.navigationFailed');
      }
    },
  },
];
