import { APP_VERSION } from 'src/constants/version';
import {
  getUiLocale,
  readAppContext,
  type AppPage,
  type ParagraphInView,
} from 'src/services/agent-base/app/app-context';
import {
  appPagePath,
  openBookView,
  resolveNavigationTarget,
} from 'src/services/agent-base/app/navigation';
import { readTrimmedString } from 'src/services/agent-base/tooling/tool-args';
import { buildAgentQuickStartGuide } from '../agent-quick-start';
import { getWorkflowGuide, WORKFLOW_GUIDE_NAMES } from '../prompts';
import { agentMcpError, type AgentMcpToolSpec } from '../types';
import { BOOK_ID_PROPERTY, resolveBookFromArgs, sharedParameter } from './helpers';

/** 页面上划选的文字最多带回的长度 */
const MAX_SELECTED_TEXT_LENGTH = 2000;

/** 用户所在页面的外部输出格式；页面的识别在基底（agent-base/app/app-context） */
function formatPage(page: AppPage) {
  const base = { kind: page.kind, path: page.path };
  switch (page.kind) {
    case 'help':
      return { ...base, ...(page.helpDocId ? { help_doc_id: page.helpDocId } : {}) };
    case 'import':
      return { ...base, ...(page.importTaskId ? { import_task_id: page.importTaskId } : {}) };
    case 'book':
      return { ...base, book_id: page.bookId };
    case 'book_settings':
      return { ...base, book_id: page.bookId, section: page.section };
    default:
      return base;
  }
}

function formatParagraph(paragraph: ParagraphInView | null) {
  if (!paragraph) return null;
  return {
    id: paragraph.id,
    chapter_id: paragraph.chapterId,
    index: paragraph.index,
    text: paragraph.text,
    translation: paragraph.translation,
  };
}

export const agentMcpContextTools: AgentMcpToolSpec[] = [
  {
    name: 'get_app_context',
    description:
      'Get what the user is currently looking at in Tsukuyomi: which page they are on, the open book and chapter (with progress), the selected paragraph with its text and translation, any text they highlighted on the page, plus UI locale, runtime environment and capability flags. Call this first when the user says "this paragraph", "this chapter", "here" or "the current book".',
    category: 'context',
    permission: 'read_only',
    readOnlyHint: true,
    requiresBookStore: false,
    inputSchema: {
      type: 'object',
      properties: {},
    },
    execute: async (_args, ctx) => {
      // 快照由基底读取（agent-base/app/app-context），这里只换成外部的字段名并补上通道信息
      const snapshot = await readAppContext({
        path: ctx.getCurrentPath?.() ?? null,
        maxSelectedTextLength: MAX_SELECTED_TEXT_LENGTH,
      });
      const chapter = snapshot.currentChapter;

      return {
        page: formatPage(snapshot.page),
        current_book_id: snapshot.currentBookId,
        current_book_title: snapshot.currentBookTitle,
        current_chapter_id: snapshot.currentChapterId,
        current_chapter: chapter
          ? {
              id: chapter.id,
              title_original: chapter.titleOriginal,
              title_translation: chapter.titleTranslation,
              paragraph_count: chapter.paragraphCount,
              translated_count: chapter.translatedCount,
            }
          : null,
        selected_paragraph: formatParagraph(snapshot.selectedParagraph),
        hovered_paragraph: formatParagraph(snapshot.hoveredParagraph),
        selected_paragraph_id: snapshot.selectedParagraphId,
        selected_text: snapshot.selectedText,
        ui_locale: snapshot.uiLocale,
        // 与快速上手指南开头的版本对比，可以发现保存的指南已经过期
        app_version: snapshot.appVersion,
        target_language: snapshot.targetLanguage,
        is_electron: snapshot.isElectron,
        books_loaded: snapshot.booksLoaded,
        book_count: snapshot.bookCount,
        local_embedding_enabled: snapshot.localEmbeddingEnabled,
        permission_mode: ctx.permissionMode,
        default_write_mode: ctx.defaultWriteMode,
        channel: ctx.channel,
      };
    },
  },
  {
    name: 'navigate_to',
    description:
      'Navigate the Tsukuyomi UI to home, books library, a specific book, chapter, or paragraph so the user can follow agent progress live.',
    category: 'context',
    permission: 'translate_and_edit',
    readOnlyHint: false,
    requiresBookStore: true,
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['home', 'books', 'book', 'chapter', 'paragraph'],
          description: 'Destination view type.',
        },
        book_id: BOOK_ID_PROPERTY,
        // 站内分成 navigate_to_chapter / navigate_to_paragraph 两个工具，参数是同一个
        chapter_id: sharedParameter('navigate_to_chapter.chapter_id', {
          note: 'Required when target is chapter or paragraph.',
        }),
        paragraph_id: sharedParameter('navigate_to_paragraph.paragraph_id', {
          note: 'Required when target is paragraph.',
        }),
      },
      required: ['target'],
    },
    execute: async (args, ctx) => {
      const target = readTrimmedString(args.target);

      if (target === 'home' || target === 'books') {
        const path = appPagePath(target);
        await ctx.navigate?.(path);
        return { navigated: true, path };
      }

      if (target !== 'book' && target !== 'chapter' && target !== 'paragraph') {
        return agentMcpError('INVALID_TARGET', `Unsupported navigation target: ${target}`);
      }

      const bookRes = resolveBookFromArgs(args, ctx);
      if (!bookRes.ok) return bookRes.error;
      const { book } = bookRes;

      const chapterId = readTrimmedString(args.chapter_id);
      const paragraphId = readTrimmedString(args.paragraph_id);

      if ((target === 'chapter' || target === 'paragraph') && !chapterId) {
        return agentMcpError(
          'CHAPTER_ID_REQUIRED',
          'chapter_id is required when target is "chapter" or "paragraph".',
        );
      }
      if (target === 'paragraph' && !paragraphId) {
        return agentMcpError(
          'PARAGRAPH_ID_REQUIRED',
          'paragraph_id is required when target is "paragraph".',
        );
      }

      // 目标的确认与界面状态的修改在基底（agent-base/app/navigation）；段落只在定位到段落时才用
      const destination = {
        ...(chapterId ? { chapterId } : {}),
        ...(target === 'paragraph' ? { paragraphId } : {}),
      };
      const resolved = await resolveNavigationTarget(book, destination);
      if (!resolved.ok) {
        return resolved.reason === 'CHAPTER_NOT_FOUND'
          ? agentMcpError('CHAPTER_NOT_FOUND', `Chapter not found: ${chapterId}`)
          : agentMcpError('PARAGRAPH_NOT_FOUND', `Paragraph not found: ${paragraphId}`);
      }

      const path = openBookView({ bookId: book.id, ...destination });
      await ctx.navigate?.(path);
      return {
        navigated: true,
        path,
        book_id: book.id,
        ...(chapterId ? { chapter_id: chapterId } : {}),
        ...(paragraphId ? { paragraph_id: paragraphId } : {}),
      };
    },
  },
  {
    name: 'get_quick_start_guide',
    description:
      'Return the quick start guide for the running Tsukuyomi version, together with app_version. Call it when app_version from get_app_context differs from the version written at the top of your saved guide (AGENTS.md), then replace the saved copy with the returned guide as is. It is the guide the user copies from the app without the first-time setup section, so keep the MCP configuration you already have.',
    category: 'context',
    permission: 'read_only',
    readOnlyHint: true,
    requiresBookStore: false,
    inputSchema: { type: 'object', properties: {} },
    execute: (_args, ctx) => {
      const locale = getUiLocale();
      return {
        app_version: APP_VERSION,
        locale,
        // Agent 已经在用现有的配置连接：返回保存用的版本，不带「首次设置」（连接命令与令牌）
        guide: buildAgentQuickStartGuide({
          locale,
          channel: ctx.channel,
          tools: ctx.tools,
        }),
      };
    },
  },
  {
    name: 'get_workflow_guide',
    description:
      'Retrieve the steps of a Tsukuyomi agent workflow. The saved quick start guide spells out only the everyday workflows and lists the rarely used ones (polish-chapter, import-book, rename-everywhere) by name: read those here when the task comes up. translate-chapter, polish-chapter and import-and-translate are task templates that also carry the translation rules and take the optional arguments below; the other names return the steps and general rules.',
    category: 'context',
    permission: 'read_only',
    readOnlyHint: true,
    requiresBookStore: false,
    inputSchema: {
      type: 'object',
      properties: {
        workflow: {
          type: 'string',
          enum: [...WORKFLOW_GUIDE_NAMES],
          description: 'Workflow name to retrieve.',
        },
        book_id: { type: 'string', description: 'Optional target book ID.' },
        chapter_id: { type: 'string', description: 'Optional target chapter ID.' },
        model_label: { type: 'string', description: 'Optional model label.' },
        write_mode: { type: 'string', enum: ['append', 'overwrite'] },
        source: { type: 'string', description: 'Optional import source.' },
        target_language: { type: 'string', enum: ['zh-CN', 'zh-TW', 'en-US'] },
      },
      required: ['workflow'],
    },
    execute: (args) => {
      const workflow = readTrimmedString(args.workflow);
      const prompt = getWorkflowGuide(workflow, {
        book_id: typeof args.book_id === 'string' ? args.book_id : undefined,
        chapter_id: typeof args.chapter_id === 'string' ? args.chapter_id : undefined,
        model_label: typeof args.model_label === 'string' ? args.model_label : undefined,
        write_mode: typeof args.write_mode === 'string' ? args.write_mode : undefined,
        source: typeof args.source === 'string' ? args.source : undefined,
        target_language:
          typeof args.target_language === 'string' ? args.target_language : undefined,
      });
      if (!prompt) {
        return agentMcpError('UNKNOWN_WORKFLOW', `Unknown workflow: ${workflow}`, {
          available_workflows: [...WORKFLOW_GUIDE_NAMES],
        });
      }
      return {
        workflow,
        description: prompt.description,
        guide: prompt.messages.map((m) => m.content.text).join('\n\n'),
      };
    },
  },
];
