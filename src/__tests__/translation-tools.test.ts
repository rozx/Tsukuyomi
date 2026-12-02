import './setup'; // 导入测试环境设置（IndexedDB polyfill等）
import { describe, test, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import type { Novel, Volume, Chapter, Paragraph, Translation } from '../models/novel';
import { generateShortId } from '../utils/id-generator';
import type { AIProcessingStore } from '../services/ai/tasks/utils/task-types';
import type { ChunkBoundaries } from '../services/ai/tools/types';
import { MAX_TRANSLATION_BATCH_SIZE } from '../services/ai/constants';
// 使用 spyOn 替代 mock.module，避免全局污染 BookService 模块缓存
import { BookService } from '../services/book-service';
import { ChapterContentService } from '../services/chapter-content-service';
import * as BooksStore from '../stores/books';

// 辅助函数：创建测试用小说
function createTestNovel(volumes: Volume[] = []): Novel {
  return {
    id: 'novel-1',
    title: 'Test Novel',
    lastEdited: new Date(),
    createdAt: new Date(),
    volumes: volumes,
  };
}

// 辅助函数：创建测试用段落
function createTestParagraph(id?: string, text?: string, translations?: Translation[]): Paragraph {
  const paraId = id || generateShortId();
  const transId = generateShortId();
  return {
    id: paraId,
    text: text || '测试段落文本',
    selectedTranslationId: translations?.[0]?.id || transId,
    translations: translations || [
      {
        id: transId,
        translation: '测试翻译',
        aiModelId: 'model-1',
      },
    ],
  };
}

// 辅助函数：创建测试用章节
function createTestChapter(id?: string, paragraphs?: Paragraph[], title?: string): Chapter {
  return {
    id: id || generateShortId(),
    title: {
      original: title || '测试章节',
      translation: {
        id: generateShortId(),
        translation: '',
        aiModelId: 'model-1',
      },
    },
    content: paragraphs,
    contentLoaded: paragraphs !== undefined,
    lastEdited: new Date(),
    createdAt: new Date(),
  };
}

// 辅助函数：创建测试用卷
function createTestVolume(id?: string, chapters?: Chapter[]): Volume {
  return {
    id: id || generateShortId(),
    title: {
      original: '测试卷',
      translation: {
        id: generateShortId(),
        translation: '',
        aiModelId: 'model-1',
      },
    },
    chapters: chapters || [],
  };
}

// 创建 mockUpdateBook
const mockUpdateBook = mock((_bookId: string, _updates: Partial<Novel>) => Promise.resolve());

// 创建一个 mock store 对象
const mockBooksStore: {
  books: Novel[];
  getBookById: (id: string) => Novel | undefined;
  updateBook: (
    id: string,
    updates: Partial<Novel>,
    options?: { persist?: boolean },
  ) => Promise<void>;
} = {
  books: [],
  getBookById: (id: string) => {
    return mockBooksStore.books.find((book) => book.id === id);
  },
  updateBook: mockUpdateBook,
  // Fix TS error since useBooksStore expects specific store interface, we cast later
};

const { createTranslationTools } = await import('../services/ai/tools/translation-tools');
const translationTools = createTranslationTools();
const { calculateAllowedBatchSize } = await import('../services/agent-base/tasks/task-state');

// 使用 spyOn 替代 mock.module 来 mock BookService（避免全局污染模块缓存）
let mockGetBookById: ReturnType<typeof spyOn<typeof BookService, 'getBookById'>>;
let mockSaveBook: ReturnType<typeof spyOn<typeof BookService, 'saveBook'>>;

describe('add_translation_batch', () => {
  const mockLoadChapterContentsBatch = mock((_chapterIds: string[]) =>
    Promise.resolve(new Map<string, Paragraph[]>()),
  );

  beforeEach(() => {
    mockLoadChapterContentsBatch.mockClear();
    mockUpdateBook.mockClear();

    spyOn(BooksStore, 'useBooksStore').mockReturnValue(mockBooksStore as any);

    // 使用 spyOn 拦截 BookService 静态方法（不污染模块缓存）
    mockGetBookById = spyOn(BookService, 'getBookById').mockImplementation(
      (_bookId: string) => Promise.resolve(undefined) as any,
    );
    mockSaveBook = spyOn(BookService, 'saveBook').mockImplementation(
      (_book: Novel) => Promise.resolve() as any,
    );

    spyOn(ChapterContentService, 'loadChapterContentsBatch').mockImplementation(
      mockLoadChapterContentsBatch,
    );
    // 重置 mock store
    mockBooksStore.books = [];
  });

  afterEach(() => {
    mock.restore();
  });

  // 辅助函数：获取工具
  const getTool = () => {
    const tool = translationTools.find(
      (t: { definition: { function?: { name: string } } }) =>
        t.definition.function?.name === 'add_translation_batch',
    );
    if (!tool?.handler) throw new Error('工具未找到');

    return {
      ...tool,
      handler: async (args: Record<string, unknown>, context: Record<string, unknown>) => {
        const normalizedArgs = { ...args };
        const paragraphs = normalizedArgs.paragraphs;
        if (Array.isArray(paragraphs)) {
          const prefixByParagraphId = new Map<string, string>();
          const contextBookId = typeof context.bookId === 'string' ? context.bookId : undefined;

          if (contextBookId) {
            const book = await BookService.getBookById(contextBookId);
            if (book?.volumes) {
              for (const volume of book.volumes) {
                for (const chapter of volume.chapters || []) {
                  for (const paragraph of chapter.content || []) {
                    if (paragraph?.id && typeof paragraph.text === 'string') {
                      const trimmed = paragraph.text.trim();
                      if (trimmed.length > 0) {
                        prefixByParagraphId.set(paragraph.id, trimmed.slice(0, 5));
                      }
                    }
                  }
                }
              }
            }
          }

          normalizedArgs.paragraphs = paragraphs.map((item) => {
            if (
              !item ||
              typeof item !== 'object' ||
              !('paragraph_id' in item) ||
              typeof (item as { paragraph_id?: unknown }).paragraph_id !== 'string'
            ) {
              return item;
            }

            // 兼容既有测试：未显式提供 original_text_prefix 时，默认注入可通过前缀校验的占位值。
            // 新增前缀相关行为的专用用例会显式传入该字段，不受此兼容层影响。
            if (!Object.prototype.hasOwnProperty.call(item, 'original_text_prefix')) {
              const paragraphId = (item as { paragraph_id: string }).paragraph_id;
              const autoPrefix = prefixByParagraphId.get(paragraphId);
              // 注意：fallback 值须满足 MIN_ORIGINAL_TEXT_PREFIX_LENGTH（≥3 字符），
              // 避免在段落 ID 找不到对应原文时触发 ORIGINAL_TEXT_PREFIX_TOO_SHORT 错误。
              return {
                ...item,
                original_text_prefix: autoPrefix || '原文前',
              };
            }

            return item;
          });
        }

        return tool.handler(normalizedArgs, context as any);
      },
    };
  };

  // 辅助函数：创建 AI Processing Store
  const createMockAIProcessingStore = (
    taskId: string,
    status: string,
    taskType: string,
    chapterId?: string,
  ): AIProcessingStore => ({
    activeTasks: [
      {
        id: taskId,
        workflowStatus: status as any,
        type: taskType,
        bookId: 'novel-1',
        targetId: 'chapter-1',
        targetType: 'chapter',
        chapterId,
        status: status as any,
      } as any,
    ],
    addTask: mock(() => Promise.resolve('task-id')),
    updateTask: mock(() => Promise.resolve()),
    appendThinkingMessage: mock(() => Promise.resolve()),
    appendOutputContent: mock(() => Promise.resolve()),
    removeTask: mock(() => Promise.resolve()),
  });

  // 辅助函数：创建块边界
  const createChunkBoundaries = (paragraphIds: string[]): ChunkBoundaries => ({
    allowedParagraphIds: new Set(paragraphIds),
    paragraphIds,
    firstParagraphId: paragraphIds[0] || '',
    lastParagraphId: paragraphIds[paragraphIds.length - 1] || '',
  });

  describe('任务状态验证', () => {
    test('当 AI Processing Store 未初始化时应返回错误', async () => {
      const tool = getTool();
      const result = await tool.handler(
        { paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译' }] },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('AI 处理 Store 未初始化');
    });

    test('当未提供任务 ID 时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        { paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译' }] },
        {
          bookId: 'novel-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('未提供任务 ID');
    });

    test('当任务不存在时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        { paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译' }] },
        {
          bookId: 'novel-1',
          taskId: 'non-existent-task',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('任务不存在');
    });

    test('当任务状态不是 working 或 review 时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'planning', 'translation');

      const result = await tool.handler(
        { paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译' }] },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain("只能在 'working' 或 'review' 状态下调用此工具");
    });

    test('当任务状态为 review 时应允许调用（翻译任务）', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'review', 'translation');

      const result = await tool.handler(
        { paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译文本' }] },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      // review 状态现在允许 add_translation_batch，应进入正常处理路径
      expect(resultObj.success).toBe(true);
      expect(resultObj).not.toHaveProperty('error');
    });

    test('当任务状态为 end 时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'end', 'translation');

      const result = await tool.handler(
        { paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译' }] },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain("只能在 'working' 或 'review' 状态下调用此工具");
    });

    test('当任务状态为 working 时应通过验证', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        { paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译文本' }] },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
    });
  });

  describe('批次参数验证', () => {
    test('当段落列表为空时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        { paragraphs: [] },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('段落列表不能为空');
    });

    test('当段落列表为 null 时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        { paragraphs: null as any },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('段落列表不能为空');
    });

    test('当段落列表超过容差范围时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const maxAllowed = Math.ceil(MAX_TRANSLATION_BATCH_SIZE * 1.1);
      // 创建超过容差范围的段落列表
      const paragraphs = Array(maxAllowed + 1)
        .fill(null)
        .map((_, i) => ({
          paragraph_id: `para${i}`,
          translated_text: `翻译${i}`,
        }));

      const result = await tool.handler(
        { paragraphs },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain(`单次批次最多支持 ${maxAllowed} 个段落`);
    });

    test('当段落列表在容差范围内时应通过并返回警告', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const maxAllowed = Math.ceil(MAX_TRANSLATION_BATCH_SIZE * 1.1);
      const paragraphs = Array(maxAllowed)
        .fill(null)
        .map((_, i) => ({
          paragraph_id: `para${i}`,
          translated_text: `翻译${i}`,
        }));

      const result = await tool.handler(
        { paragraphs },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('书籍不存在');
      expect(typeof resultObj.warning).toBe('string');
      expect(resultObj.warning).toContain('容差范围');
    });

    test('当段落项缺少翻译文本时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('缺少翻译文本');
    });

    test('当段落项翻译文本为空字符串时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('缺少翻译文本');
    });

    test('当段落项翻译文本只有空白时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: ' \n ' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error_code).toBe('MISSING_TRANSLATION');
      expect(resultObj.invalid_items).toEqual([
        { index: 0, reason: 'MISSING_TRANSLATION', paragraph_id: 'para1' },
      ]);
    });

    test('当段落项不是对象时应整批拒绝并指出是第几项', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译' }, 'para2'],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error_code).toBe('EMPTY_PARAGRAPH_ITEM');
      expect(resultObj.error).toContain('第 2 个段落项为空');
      expect(resultObj.invalid_items).toEqual([{ index: 1, reason: 'EMPTY_PARAGRAPH_ITEM' }]);
    });

    test('当段落项缺少 paragraph_id 时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ translated_text: '翻译' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('必须提供 paragraph_id');
      expect(resultObj.error_code).toBe('MISSING_PARAGRAPH_ID');
      expect(Array.isArray(resultObj.invalid_items)).toBe(true);
      expect(resultObj.invalid_items[0]).toMatchObject({
        index: 0,
        reason: 'MISSING_PARAGRAPH_ID',
      });
    });
  });

  describe('段落标识符解析', () => {
    test('应使用 paragraph_id 成功提交', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
    });

    test('当仅使用 index 提交时应被拒绝（BREAKING）', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ index: 0, translated_text: '翻译' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries(['para1', 'para2']),
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('已废弃的 index 字段');
    });

    test('当同时提供 index 和 paragraph_id 时，index 存在不影响 paragraph_id 的使用', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      // 当 paragraph_id 有效时，即使 index 也存在，应正常通过
      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', index: 999, translated_text: '翻译' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
    });

    test('当 paragraph_id 为空字符串时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: '', translated_text: '翻译' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('必须提供 paragraph_id');
    });

    test('当 paragraph_id 为空白字符串时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: '   ', translated_text: '翻译' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('paragraph_id 必须是非空字符串');
    });
  });

  describe('重复段落 ID 检测', () => {
    test('当批次中存在重复 paragraph_id 时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            { paragraph_id: 'para1', translated_text: '翻译1' },
            { paragraph_id: 'para1', translated_text: '翻译2' },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('存在重复的段落 ID');
      expect(resultObj.error).toContain('para1');
    });

    test('当批次中存在多个重复段落时应列出所有重复 ID', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            { paragraph_id: 'para1', translated_text: '翻译1' },
            { paragraph_id: 'para2', translated_text: '翻译2' },
            { paragraph_id: 'para1', translated_text: '翻译3' },
            { paragraph_id: 'para2', translated_text: '翻译4' },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('存在重复的段落 ID');
      expect(resultObj.error).toContain('para1');
      expect(resultObj.error).toContain('para2');
    });

    test('当纠错后命中同一段落 ID 时应按重复规则拒绝', async () => {
      const para1 = createTestParagraph('abc12345', '原文段落一');
      const para2 = createTestParagraph('def67890', '原文段落二');
      const chapter = createTestChapter('chapter1', [para1, para2]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: 'abc12x4y',
              original_text_prefix: '原文',
              translated_text: '翻译1',
            },
            {
              paragraph_id: 'abc12345',
              original_text_prefix: '原文',
              translated_text: '翻译2',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries(['abc12345', 'def67890']),
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error_code).toBe('DUPLICATE_PARAGRAPHS');
      expect(resultObj.invalid_paragraph_ids).toEqual(['abc12345']);
      expect(Array.isArray(resultObj.warnings)).toBe(true);
      expect(resultObj.warnings.join('\n')).toContain('自动纠正');
      expect(resultObj.warnings.join('\n')).toContain('abc12x4y');
      expect(resultObj.warnings.join('\n')).toContain('abc12345');
    });
  });

  describe('段落范围验证', () => {
    test('当段落不在允许的范围内时应返回错误', async () => {
      // 预加载需要有效的 book（chunkBoundaries 触发 getBookById 调用）
      const novel = createTestNovel();
      mockGetBookById.mockImplementation(() => Promise.resolve(novel));

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para-outside', translated_text: '翻译' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries(['para1', 'para2']),
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('不在当前任务范围内');
      expect(resultObj.error).toContain('para-outside');
      expect(resultObj.error_code).toBe('OUT_OF_RANGE_PARAGRAPHS');
      expect(resultObj.invalid_paragraph_ids).toEqual(['para-outside']);
    });

    test('当 paragraph_id 仅有 2 字符拼写偏差且唯一匹配时应自动纠正并成功', async () => {
      const realParagraphId = 'abc12345';
      const typoParagraphId = 'abc12x4y';
      const para1 = createTestParagraph(realParagraphId, '原文段落内容');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: typoParagraphId,
              original_text_prefix: '原文段',
              translated_text: '纠错后翻译文本',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries([realParagraphId]),
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.accepted_paragraphs).toEqual([
        {
          paragraph_id: realParagraphId,
          translated_text: '纠错后翻译文本',
        },
      ]);
      expect(Array.isArray(resultObj.quality_warnings)).toBe(true);
      expect(resultObj.quality_warnings.join('\n')).toContain('自动纠正');
      expect(resultObj.quality_warnings.join('\n')).toContain(typoParagraphId);
      expect(resultObj.quality_warnings.join('\n')).toContain(realParagraphId);
    });

    test('当提供 chapterId 时应通过 findChapterById 路径自动纠正拼写偏差', async () => {
      const realParagraphId = 'abc12345';
      const typoParagraphId = 'abc12x4y';
      const para1 = createTestParagraph(realParagraphId, '原文段落内容');
      const chId = 'chapter1';
      const chapter = createTestChapter(chId, [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation', chId);

      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: typoParagraphId,
              original_text_prefix: '原文段',
              translated_text: '通过 chapterId 路径纠错的翻译文本',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries([realParagraphId]),
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.accepted_paragraphs).toEqual([
        {
          paragraph_id: realParagraphId,
          translated_text: '通过 chapterId 路径纠错的翻译文本',
        },
      ]);
      expect(Array.isArray(resultObj.quality_warnings)).toBe(true);
      expect(resultObj.quality_warnings.join('\n')).toContain('自动纠正');
      expect(resultObj.quality_warnings.join('\n')).toContain(typoParagraphId);
      expect(resultObj.quality_warnings.join('\n')).toContain(realParagraphId);
    });

    test('当存在唯一候选但 original_text_prefix 不匹配时不应自动纠正', async () => {
      const realParagraphId = 'abc12345';
      const typoParagraphId = 'abc12x4y';
      const para1 = createTestParagraph(realParagraphId, '正确前缀原文内容');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: typoParagraphId,
              original_text_prefix: '错误前缀',
              translated_text: '不应被纠错的翻译文本',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries([realParagraphId]),
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error_code).toBe('OUT_OF_RANGE_PARAGRAPHS');
      expect(resultObj.invalid_paragraph_ids).toEqual([typoParagraphId]);
      expect(resultObj.note).toBeUndefined();
      expect(resultObj.warnings).toBeUndefined();
      expect(resultObj.quality_warnings).toBeUndefined();
    });

    describe('没有给 original_text_prefix 时的自动纠正（与外部 Agent 同一条规则）', () => {
      const realParagraphId = 'abc12345';
      const typoParagraphId = 'abc12x4y';
      const submitWithoutPrefix = async (enableOriginalTextValidation: boolean) => {
        const para1 = createTestParagraph(realParagraphId, '原文段落内容', []);
        const chapter = createTestChapter('chapter1', [para1]);
        const novel = createTestNovel([createTestVolume('volume1', [chapter])]);
        mockGetBookById.mockImplementation(() => Promise.resolve(novel));
        mockBooksStore.books = [novel];

        const result = await getTool().handler(
          {
            paragraphs: [
              {
                paragraph_id: typoParagraphId,
                original_text_prefix: '',
                translated_text: '没带前缀的翻译文本',
              },
            ],
          },
          {
            bookId: 'novel-1',
            taskId: 'task-1',
            aiProcessingStore: createMockAIProcessingStore('task-1', 'working', 'translation'),
            aiModelId: 'model-1',
            chunkBoundaries: createChunkBoundaries([realParagraphId]),
            enableOriginalTextValidation,
          },
        );
        return JSON.parse(result);
      };

      test('候选唯一即纠正：书籍没开原文前缀校验时照常收下', async () => {
        const resultObj = await submitWithoutPrefix(false);
        expect(resultObj.success).toBe(true);
        expect(resultObj.accepted_paragraphs).toEqual([
          { paragraph_id: realParagraphId, translated_text: '没带前缀的翻译文本' },
        ]);
        const warnings = (resultObj.quality_warnings as string[]).join('\n');
        expect(warnings).toContain('自动纠正');
        expect(warnings).toContain(typoParagraphId);
        expect(warnings).toContain(realParagraphId);
      });

      test('书籍开了原文前缀校验时，纠正之后仍因缺少前缀而拒收这一段', async () => {
        const resultObj = await submitWithoutPrefix(true);
        expect(resultObj.success).toBe(false);
        expect(JSON.stringify(resultObj)).toContain('MISSING_ORIGINAL_TEXT_PREFIX');
      });
    });

    test('没有 chunkBoundaries 但任务带 chapterId 时，在该章范围内按前缀佐证纠正拼写偏差', async () => {
      const realParagraphId = 'abc12345';
      const typoParagraphId = 'abc12x4y';
      const para1 = createTestParagraph(realParagraphId, '原文段落内容');
      const chapter = createTestChapter('chapter1', [para1]);
      const novel = createTestNovel([createTestVolume('volume1', [chapter])]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation', 'chapter1');

      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: typoParagraphId,
              original_text_prefix: '原文段',
              translated_text: '纠错后翻译文本',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.accepted_paragraphs).toEqual([
        { paragraph_id: realParagraphId, translated_text: '纠错后翻译文本' },
      ]);
      expect(resultObj.quality_warnings.join('\n')).toContain('自动纠正');
    });

    test('当 paragraph_id 存在多个并列最优候选时应拒绝并提示无法唯一匹配', async () => {
      // 预加载需要有效的 book（chunkBoundaries 触发 getBookById 调用）
      const novel = createTestNovel();
      mockGetBookById.mockImplementation(() => Promise.resolve(novel));

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: 'abcf1111',
              original_text_prefix: '原文段',
              translated_text: '翻译',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries(['abcd1111', 'abce1111']),
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error_code).toBe('OUT_OF_RANGE_PARAGRAPHS');
      expect(resultObj.invalid_paragraph_ids).toEqual(['abcf1111']);
      expect(resultObj.note).toContain('无法唯一匹配');
      expect(resultObj.note).toContain('abcf1111');
    });

    test('当 paragraph_id 偏差超过阈值时应按越界处理且不自动纠正', async () => {
      // 预加载需要有效的 book（chunkBoundaries 触发 getBookById 调用）
      const novel = createTestNovel();
      mockGetBookById.mockImplementation(() => Promise.resolve(novel));

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: 'zzzz9999',
              original_text_prefix: '原文段',
              translated_text: '翻译',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries(['abc12345']),
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error_code).toBe('OUT_OF_RANGE_PARAGRAPHS');
      expect(resultObj.invalid_paragraph_ids).toEqual(['zzzz9999']);
      expect(resultObj.note).toBeUndefined();
    });

    test('当没有 chunkBoundaries 时应允许所有段落', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          // 不提供 chunkBoundaries
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
    });
  });

  describe('提交后的机械校验（与外部 Agent 的 submit_translations 共用）', () => {
    const submit = async (novel: Novel, paragraphs: Array<Record<string, string>>) => {
      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];
      const result = await getTool().handler(
        { paragraphs },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: createMockAIProcessingStore(
            'task-1',
            'working',
            'translation',
            'chapter1',
          ),
          aiModelId: 'model-new',
        },
      );
      return JSON.parse(result);
    };
    const novelWith = (paragraphs: Paragraph[]): Novel => ({
      ...createTestNovel([
        createTestVolume('volume1', [createTestChapter('chapter1', paragraphs)]),
      ]),
      terminologies: [
        {
          id: 'term-stone',
          name: '月光石',
          translation: { id: 'tt', translation: '月光石', aiModelId: 'm' },
        },
      ],
    });

    test('通过校验的段落里命中的译名没用上、凭空多出破折号时写进 quality_warnings，不拦截', async () => {
      const novel = novelWith([
        createTestParagraph('para1', '月光石が輝いた。', []),
        createTestParagraph('para2', '彼は静かに頷いた。', []),
      ]);
      const resultObj = await submit(novel, [
        { paragraph_id: 'para1', translated_text: '宝石闪耀着。' },
        { paragraph_id: 'para2', translated_text: '他静静地——点了点头。' },
      ]);
      expect(resultObj.success).toBe(true);
      expect(resultObj.processed_count).toBe(2);
      const warnings = (resultObj.quality_warnings as string[]).join('\n');
      expect(warnings).toMatch(/Paragraph para1: .*月光石/);
      expect(warnings).toMatch(/Paragraph para2: .*adds a dash/);
    });

    test('译文没有机械问题时不产生提示', async () => {
      const novel = novelWith([createTestParagraph('para1', '月光石が輝いた。', [])]);
      const resultObj = await submit(novel, [
        { paragraph_id: 'para1', translated_text: '月光石闪耀着。' },
      ]);
      expect(resultObj.success).toBe(true);
      expect(resultObj.quality_warnings).toBeUndefined();
    });

    test('站内会把「」还原、不看多数写法：已有译文多用弯引号时也不提示引号写法', async () => {
      const curly = Array.from({ length: 25 }, (_, i) =>
        createTestParagraph(`old${i}`, `「台詞${i}」`, [
          { id: `tr${i}`, translation: `“台词${i}”`, aiModelId: 'm', language: 'zh-CN' },
        ]),
      );
      const novel = novelWith([...curly, createTestParagraph('para1', '「はい」', [])]);
      const resultObj = await submit(novel, [{ paragraph_id: 'para1', translated_text: '「是」' }]);
      expect(resultObj.success).toBe(true);
      expect(resultObj.quality_warnings).toBeUndefined();
    });

    test('没通过校验的段落不做机械校验：只报失败原因', async () => {
      const novel = novelWith([
        createTestParagraph('para1', '月光石が輝いた。', []),
        createTestParagraph('para2', '「彼は静かに頷いた」', []),
      ]);
      // 丢了对白引号：站内直接拒收这一段
      const resultObj = await submit(novel, [
        { paragraph_id: 'para1', translated_text: '月光石闪耀着。' },
        { paragraph_id: 'para2', translated_text: '他静静地——点了点头' },
      ]);
      expect(resultObj.failed_paragraphs).toHaveLength(1);
      expect(JSON.stringify(resultObj.quality_warnings ?? [])).not.toContain('adds a dash');
    });
  });

  describe('书籍 ID 验证', () => {
    test('当未提供书籍 ID 时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译' }],
        },
        {
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('未提供书籍 ID');
    });
  });

  describe('任务类型验证', () => {
    test('当任务类型不是 translation/polish/proofreading 时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'other' as any);

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('任务类型不支持批量提交');
    });

    test('当任务类型为 polish 时应通过验证', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'polish');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '润色文本' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.task_type).toBe('polish');
    });

    test('当任务类型为 proofreading 时应通过验证', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'proofreading');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '校对文本' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.task_type).toBe('proofreading');
    });
  });

  describe('AI 模型 ID 验证', () => {
    test('当未提供 AI 模型 ID 时应返回错误', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          // 不提供 aiModelId
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('未提供 AI 模型 ID');
    });
  });

  describe('翻译保存逻辑', () => {
    test('翻译任务应验证通过并返回成功（实际写入由回调层完成）', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      // 获取原始翻译数量
      const originalTransCount = para1.translations?.length || 0;

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '新翻译文本' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-new',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.processed_count).toBe(1);
      expect(resultObj.accepted_paragraphs).toEqual([
        {
          paragraph_id: 'para1',
          translated_text: '新翻译文本',
        },
      ]);

      // 工具层不再直接修改段落数据，翻译写入由 onParagraphsExtracted 回调统一完成
      expect(para1.translations?.length).toBe(originalTransCount);
    });

    test('纯符号段落提交与原文相同时应允许通过', async () => {
      const para1 = createTestParagraph('para1', '***');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '***' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-new',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.processed_count).toBe(1);
    });

    test('纯符号段落提交与原文相同的各种符号形式应允许通过', async () => {
      const testCases = [
        { text: '***', translated: '***' },
        { text: '---', translated: '---' },
        // '……' 共 2 个 Unicode 码点，属于短原文，兼容层会自动注入 '……' 作为前缀，
        // 因为原文长度 < MIN_ORIGINAL_TEXT_PREFIX_LENGTH，有效最小长度会降至原文长度。
        { text: '……', translated: '……' },
        { text: '※※※', translated: '※※※' },
        { text: '☆★☆', translated: '☆★☆' },
      ];

      for (const { text, translated } of testCases) {
        const para1 = createTestParagraph('para1', text);
        const chapter = createTestChapter('chapter1', [para1]);
        const volume = createTestVolume('volume1', [chapter]);
        const novel = createTestNovel([volume]);

        mockGetBookById.mockImplementation(() => Promise.resolve(novel));
        mockBooksStore.books = [novel];

        const tool = getTool();
        const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

        const result = await tool.handler(
          {
            paragraphs: [{ paragraph_id: 'para1', translated_text: translated }],
          },
          {
            bookId: 'novel-1',
            taskId: 'task-1',
            aiProcessingStore: mockStore,
            aiModelId: 'model-new',
          },
        );

        const resultObj = JSON.parse(result);
        expect(resultObj.success).toBe(true);
      }
    });

    test('非纯符号段落提交与原文相同时应允许（不再阻止）', async () => {
      const para1 = createTestParagraph('para1', '这是原文文本');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: 'para1',
              translated_text: '这是原文文本',
              original_text_prefix: '这是原文',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-new',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(Array.isArray(resultObj.quality_warnings)).toBe(true);
      expect(resultObj.quality_warnings.join('\n')).toContain('允许保持原文');
      expect(resultObj.quality_warnings.join('\n')).not.toContain('检查翻译完整性');
    });

    test('纯符号段落提交与原文相同时不应触发完整性警告', async () => {
      const para1 = createTestParagraph('para1', '***');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: 'para1',
              translated_text: '***',
              original_text_prefix: '***',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-new',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.quality_warnings).toBeUndefined();
    });

    test('与原文相同且命中当前选中版本时仍计为已处理', async () => {
      const para1 = createTestParagraph('para1', '这是原文文本', [
        { id: 'trans-selected', translation: '这是原文文本', aiModelId: 'model-old' },
      ]);
      para1.selectedTranslationId = 'trans-selected';

      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: 'para1',
              translated_text: '这是原文文本',
              original_text_prefix: '这是原文',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-new',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.processed_count).toBe(1);
      expect(resultObj.accepted_paragraphs[0].paragraph_id).toBe('para1');
    });

    test('重复译文命中当前选中版本时复用并计为已处理', async () => {
      const para1 = createTestParagraph('para1', '原文1', [
        { id: 'trans-old', translation: '重复译文', aiModelId: 'model-old' },
        { id: 'trans-current', translation: '重复译文', aiModelId: 'model-current' },
      ]);
      para1.selectedTranslationId = 'trans-current';
      const originalCount = para1.translations?.length || 0;

      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '重复译文' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-new',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.processed_count).toBe(1);
      expect(resultObj.accepted_paragraphs[0].paragraph_id).toBe('para1');
      expect(para1.selectedTranslationId).toBe('trans-current');
      expect(para1.translations?.length).toBe(originalCount);
    });

    test('重复译文未命中当前选中版本时应跳过并返回成功', async () => {
      const para1 = createTestParagraph('para1', '原文1', [
        { id: 'trans-old', translation: '重复译文', aiModelId: 'model-old' },
        { id: 'trans-selected', translation: '其他译文', aiModelId: 'model-selected' },
        { id: 'trans-latest', translation: '重复译文', aiModelId: 'model-latest' },
      ]);
      para1.selectedTranslationId = 'trans-selected';
      const originalCount = para1.translations?.length || 0;

      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '重复译文' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-new',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      // 工具层不再修改段落数据，选中状态由回调层管理
      expect(para1.translations?.length).toBe(originalCount);
    });

    test('当前选用重复不会把合法批次变成部分失败', async () => {
      const para1 = createTestParagraph('para1', '原文1', [
        { id: 'trans-selected', translation: '重复译文', aiModelId: 'model-selected' },
      ]);
      para1.selectedTranslationId = 'trans-selected';
      const para2 = createTestParagraph('para2', '原文2');

      const chapter = createTestChapter('chapter1', [para1, para2]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            { paragraph_id: 'para1', translated_text: '重复译文' },
            { paragraph_id: 'para2', translated_text: '原文2' },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-new',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.result_code).toBeUndefined();
      expect(resultObj.processed_count).toBe(2);
      expect(resultObj.failed_paragraphs ?? []).toEqual([]);
      expect(
        resultObj.accepted_paragraphs.map((item: { paragraph_id: string }) => item.paragraph_id),
      ).toEqual(['para1', 'para2']);
    });

    test('润色任务应验证通过并返回成功（实际写入由回调层完成）', async () => {
      const para1 = createTestParagraph('para1', '原文1', [
        { id: 'trans1', translation: '原始翻译', aiModelId: 'model-old' },
      ]);
      para1.selectedTranslationId = 'trans1';

      const originalTransCount = para1.translations?.length || 0;

      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'polish');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '润色后的翻译' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-new',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.task_type).toBe('polish');
      expect(resultObj.processed_count).toBe(1);

      // 工具层不再直接修改段落数据，翻译写入由 onParagraphsExtracted 回调统一完成
      expect(para1.translations?.length).toBe(originalTransCount);
    });

    test('校对任务应验证通过并返回成功（实际写入由回调层完成）', async () => {
      const para1 = createTestParagraph('para1', '原文1', [
        { id: 'trans1', translation: '原始翻译', aiModelId: 'model-old' },
      ]);
      para1.selectedTranslationId = 'trans1';

      const originalTransCount = para1.translations?.length || 0;

      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'proofreading');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '校对后的翻译' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-proofread',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.task_type).toBe('proofreading');
      expect(resultObj.processed_count).toBe(1);

      // 工具层不再直接修改段落数据，翻译写入由 onParagraphsExtracted 回调统一完成
      expect(para1.translations?.length).toBe(originalTransCount);
    });

    test('当译文遗漏原文引号时应返回错误', async () => {
      const para1 = createTestParagraph('para1', '他说：「今天会下雨吗？」');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');
      const originalTransCount = para1.translations?.length || 0;

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '他说今天会下雨吗？' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(Array.isArray(resultObj.errors)).toBe(true);
      expect(resultObj.errors.join('\n')).toContain('缺少原文引号符号');
      expect(resultObj.errors.join('\n')).toContain('开引号');
      expect(resultObj.errors.join('\n')).toContain('闭引号');
      expect(para1.translations?.length).toBe(originalTransCount);
    });

    test('当「」转换为“”时应允许保存', async () => {
      const para1 = createTestParagraph('para1', '她说：「欢迎回来。」');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '她说：“欢迎回来。”' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.processed_count).toBe(1);
    });

    test('当原文引号不平衡时应按最小可用数量校验并允许提交', async () => {
      const para1 = createTestParagraph(
        'para1',
        '「え？　えっと、応援してくれると嬉しいです。具体的には最下部↓の「え？　えっと、応援してくれると嬉しいです。具体的には最下部↓の【☆☆☆☆☆】を【★★★★★】に、まだの方はブックマーク登録……なにこれ、理央ちゃん」',
      );
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: 'para1',
              translated_text:
                '“诶？呃，如果你愿意支持我就太好了。具体是在页面最下方把【☆☆☆☆☆】点成【★★★★★】，还没做的话请收藏……这什么啊，理央酱。”',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.processed_count).toBe(1);
    });

    test('当原文引号不平衡且译文完全缺失引号时仍应拒绝', async () => {
      const para1 = createTestParagraph(
        'para1',
        '「え？　えっと、応援してくれると嬉しいです。具体的には最下部↓の「え？　えっと、応援してくれると嬉しいです。具体的には最下部↓の【☆☆☆☆☆】を【★★★★★】に、まだの方はブックマーク登録……なにこれ、理央ちゃん」',
      );
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: 'para1',
              translated_text:
                '诶？呃，如果你愿意支持我就太好了。具体是在页面最下方把【☆☆☆☆☆】点成【★★★★★】，还没做的话请收藏……这什么啊，理央酱。',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(Array.isArray(resultObj.errors)).toBe(true);
      expect(resultObj.errors.join('\n')).toContain('缺少原文引号符号');
    });

    test('当段落不存在时应返回错误', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'non-existent-para', translated_text: '翻译' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('未找到以下段落');
    });

    test('当段落是空段落时应整批拒绝并列出空段落', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const blank: Paragraph = {
        id: 'para2',
        text: '  ',
        selectedTranslationId: '',
        translations: [],
      };
      const chapter = createTestChapter('chapter1', [para1, blank]);
      const novel = createTestNovel([createTestVolume('volume1', [chapter])]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            { paragraph_id: 'para1', translated_text: '翻译1' },
            { paragraph_id: 'para2', translated_text: '翻译2' },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error_code).toBe('EMPTY_PARAGRAPH_CANNOT_TRANSLATE');
      expect(resultObj.error).toBe('无法翻译空段落: para2');
    });

    test('应处理多个段落的批量保存', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const para2 = createTestParagraph('para2', '原文2');
      const chapter = createTestChapter('chapter1', [para1, para2]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            { paragraph_id: 'para1', original_text_prefix: '原文1', translated_text: '翻译1' },
            { paragraph_id: 'para2', original_text_prefix: '原文2', translated_text: '翻译2' },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.processed_count).toBe(2);
    });

    test('当批次同时包含有效段落与前缀失败段落时应返回部分成功', async () => {
      const para1 = createTestParagraph('para1', '前缀校验原文一');
      const para2 = createTestParagraph('para2', '前缀校验原文二');
      const para3 = createTestParagraph('para3', '前缀校验原文三');
      const chapter = createTestChapter('chapter1', [para1, para2, para3]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: 'para1',
              original_text_prefix: '前缀校验',
              translated_text: '有效译文1',
            },
            {
              paragraph_id: 'para2',
              original_text_prefix: '',
              translated_text: '应失败译文2',
            },
            {
              paragraph_id: 'para3',
              original_text_prefix: '错误前缀',
              translated_text: '应失败译文3',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries(['para1', 'para2', 'para3']),
          enableOriginalTextValidation: true,
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.processed_count).toBe(1);
      expect(resultObj.result_code).toBe('PARTIAL_SUCCESS');
      expect(resultObj.accepted_paragraphs).toEqual([
        {
          paragraph_id: 'para1',
          translated_text: '有效译文1',
        },
      ]);
      expect(Array.isArray(resultObj.failed_paragraphs)).toBe(true);
      expect(resultObj.failed_paragraphs.length).toBe(2);
      expect(resultObj.failed_paragraphs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            paragraph_id: 'para2',
            error_code: 'MISSING_ORIGINAL_TEXT_PREFIX',
          }),
          expect.objectContaining({
            paragraph_id: 'para3',
            error_code: 'ORIGINAL_TEXT_PREFIX_MISMATCH',
          }),
        ]),
      );
    });

    test('当批次全部段落前缀校验失败时应返回整体失败并包含 failed_paragraphs', async () => {
      const para1 = createTestParagraph('para1', '全部失败原文一');
      const para2 = createTestParagraph('para2', '全部失败原文二');
      const chapter = createTestChapter('chapter1', [para1, para2]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: 'para1',
              original_text_prefix: '短',
              translated_text: '失败译文1',
            },
            {
              paragraph_id: 'para2',
              original_text_prefix: '错位前缀',
              translated_text: '失败译文2',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries(['para1', 'para2']),
          enableOriginalTextValidation: true,
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error_code).toBe('ALL_PARAGRAPHS_FAILED');
      expect(Array.isArray(resultObj.failed_paragraphs)).toBe(true);
      expect(resultObj.failed_paragraphs.length).toBe(2);
      expect(resultObj.failed_paragraphs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            paragraph_id: 'para1',
            error_code: 'ORIGINAL_TEXT_PREFIX_TOO_SHORT',
          }),
          expect.objectContaining({
            paragraph_id: 'para2',
            error_code: 'ORIGINAL_TEXT_PREFIX_MISMATCH',
          }),
        ]),
      );
    });

    test('原文为单字符时应接受等于原文长度的前缀', async () => {
      // 场景：'♪' 这类单字符场景分隔符，合法前缀只能是 '♪' 本身（1字符），
      // 不应因 MIN_ORIGINAL_TEXT_PREFIX_LENGTH=3 被拒绝。
      const testCases = [
        { text: '♪', prefix: '♪' },
        { text: '…', prefix: '…' },
        { text: '—', prefix: '—' },
      ];

      for (const { text, prefix } of testCases) {
        const para1 = createTestParagraph('para1', text);
        const chapter = createTestChapter('chapter1', [para1]);
        const volume = createTestVolume('volume1', [chapter]);
        const novel = createTestNovel([volume]);

        mockGetBookById.mockImplementation(() => Promise.resolve(novel));
        mockBooksStore.books = [novel];

        const tool = getTool();
        const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

        const result = await tool.handler(
          {
            paragraphs: [
              { paragraph_id: 'para1', original_text_prefix: prefix, translated_text: '♫' },
            ],
          },
          {
            bookId: 'novel-1',
            taskId: 'task-1',
            aiProcessingStore: mockStore,
            aiModelId: 'model-1',
            chunkBoundaries: createChunkBoundaries(['para1']),
          },
        );

        const resultObj = JSON.parse(result);
        expect(resultObj.success).toBe(true);
      }
    });

    test('纯符号原文为两字符时短前缀也应通过（跳过长度校验）', async () => {
      const para1 = createTestParagraph('para1', '……');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      // '……' 是纯符号段落，跳过长度校验，仅检查 startsWith
      // '…' 是 '……' 的前缀 → 应通过
      const result = await tool.handler(
        {
          paragraphs: [
            { paragraph_id: 'para1', original_text_prefix: '…', translated_text: '...' },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries(['para1']),
        },
      );
      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);

      // 提供完整原文 '……' 作为前缀 → 也应通过
      const passResult = await tool.handler(
        {
          paragraphs: [
            { paragraph_id: 'para1', original_text_prefix: '……', translated_text: '...' },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries(['para1']),
        },
      );
      const passObj = JSON.parse(passResult);
      expect(passObj.success).toBe(true);
    });

    test('短文本提交完整原文作为前缀时不应触发 TOO_LONG', async () => {
      // 短文本（如「ゆず」4字符），AI 提交完整原文作为前缀是最自然的行为
      // maxPrefixLength = min(20, 4) = 4，完整原文=4 ≤ 4 → 仅触发警告，不阻止提交
      const testCases = [
        { text: '「ゆず」', prefix: '「ゆず」', translation: '「柚子」' }, // 完整原文
        { text: '「ゆず」', prefix: '「ゆず', translation: '「柚子」' }, // 3 字符前缀也应通过
        { text: '「はい」', prefix: '「はい」', translation: '「是的」' },
        { text: 'abcde', prefix: 'abcde', translation: '翻译' }, // 5 字符文本，完整原文作为前缀
      ];

      for (const { text, prefix, translation } of testCases) {
        const para1 = createTestParagraph('para1', text);
        const chapter = createTestChapter('chapter1', [para1]);
        const volume = createTestVolume('volume1', [chapter]);
        const novel = createTestNovel([volume]);

        mockGetBookById.mockImplementation(() => Promise.resolve(novel));
        mockBooksStore.books = [novel];

        const tool = getTool();
        const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

        const result = await tool.handler(
          {
            paragraphs: [
              {
                paragraph_id: 'para1',
                original_text_prefix: prefix,
                translated_text: translation,
              },
            ],
          },
          {
            bookId: 'novel-1',
            taskId: 'task-1',
            aiProcessingStore: mockStore,
            aiModelId: 'model-1',
            chunkBoundaries: createChunkBoundaries(['para1']),
          },
        );

        const resultObj = JSON.parse(result);
        expect(resultObj.success).toBe(true);
      }
    });

    test('前缀超出固定上限时应仅警告（不阻止提交）', async () => {
      // 固定上限 = 20 字符，提交 25 字符前缀 → 应成功但包含警告
      const longText = '这是一段比较长的日本小说翻译的原文内容部分，需要更多字符来超出上限';
      const para1 = createTestParagraph('para1', longText);
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      // 提交超出固定上限的前缀（25 字符 > 20）
      const tooLongPrefix = longText.slice(0, 25);
      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: 'para1',
              original_text_prefix: tooLongPrefix,
              translated_text: '翻译文本',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries(['para1']),
          enableOriginalTextValidation: true,
        },
      );

      const resultObj = JSON.parse(result);
      // ORIGINAL_TEXT_PREFIX_TOO_LONG 改为仅警告，不阻止提交
      expect(resultObj.success).toBe(true);
      expect(resultObj.processed_count).toBe(1);
      // 警告应包含在 quality_warnings 中
      expect(Array.isArray(resultObj.quality_warnings)).toBe(true);
      expect(resultObj.quality_warnings.join('\n')).toContain('original_text_prefix 过长');
    });

    test('短文本完整原文不超过上限时应被接受', async () => {
      // 7 字符文本：max = min(20, 7) = 7，完整原文作为前缀 → 应通过
      const text7 = 'abcdefg';
      const para1 = createTestParagraph('para1', text7);
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: 'para1',
              original_text_prefix: text7, // 完整原文 7 字符 <= min(20, 7) = 7
              translated_text: '翻译文本',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries(['para1']),
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
    });

    test('纯符号段落应跳过前缀长度校验，仅检查 startsWith 匹配', async () => {
      // 纯符号段落（如装饰性分隔线、括号填充等）不应受 TOO_SHORT / TOO_LONG 限制
      const fullwidthSpace = '\u3000';
      const testCases = [
        // 含全角空格的装饰性文本：完整原文作为前缀
        {
          text: `【${fullwidthSpace}${fullwidthSpace}${fullwidthSpace}${fullwidthSpace}】`,
          prefix: `【${fullwidthSpace}${fullwidthSpace}${fullwidthSpace}${fullwidthSpace}】`,
        },
        // 含全角空格的装饰性文本：部分前缀
        {
          text: `【${fullwidthSpace}${fullwidthSpace}${fullwidthSpace}${fullwidthSpace}】`,
          prefix: `【${fullwidthSpace}`,
        },
        // 长符号分隔线：完整原文（超过 0.8 比例限制也应通过）
        { text: '◇◇◇◇◇◇◇◇', prefix: '◇◇◇◇◇◇◇◇' },
        // 长符号分隔线：单字符前缀（短于 MIN_ORIGINAL_TEXT_PREFIX_LENGTH 也应通过）
        { text: '◇◇◇◇◇◇◇◇', prefix: '◇' },
        // 短符号
        { text: '***', prefix: '**' },
        // 混合符号
        { text: '―――――――――', prefix: '―――' },
      ];

      for (const { text, prefix } of testCases) {
        const para1 = createTestParagraph('para1', text);
        const chapter = createTestChapter('chapter1', [para1]);
        const volume = createTestVolume('volume1', [chapter]);
        const novel = createTestNovel([volume]);

        mockGetBookById.mockImplementation(() => Promise.resolve(novel));
        mockBooksStore.books = [novel];

        const tool = getTool();
        const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

        const result = await tool.handler(
          {
            paragraphs: [
              {
                paragraph_id: 'para1',
                original_text_prefix: prefix,
                translated_text: '翻译',
              },
            ],
          },
          {
            bookId: 'novel-1',
            taskId: 'task-1',
            aiProcessingStore: mockStore,
            aiModelId: 'model-1',
            chunkBoundaries: createChunkBoundaries(['para1']),
          },
        );

        const resultObj = JSON.parse(result);
        expect(resultObj.success).toBe(true);
      }
    });

    test('纯符号段落前缀不匹配原文开头时仍应失败', async () => {
      const para1 = createTestParagraph('para1', '◇◇◇◇◇');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            {
              paragraph_id: 'para1',
              original_text_prefix: '★★',
              translated_text: '翻译',
            },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries(['para1']),
          enableOriginalTextValidation: true,
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(JSON.stringify(resultObj)).toContain('ORIGINAL_TEXT_PREFIX_MISMATCH');
    });

    describe('短台词 / 短词开头的前缀（issue #135）', () => {
      async function submitWithPrefix(text: string, prefix: string, translatedText: string) {
        const para1 = createTestParagraph('para1', text);
        const chapter = createTestChapter('chapter1', [para1]);
        const volume = createTestVolume('volume1', [chapter]);
        const novel = createTestNovel([volume]);

        mockGetBookById.mockImplementation(() => Promise.resolve(novel));
        mockBooksStore.books = [novel];

        const tool = getTool();
        const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

        const result = await tool.handler(
          {
            paragraphs: [
              {
                paragraph_id: 'para1',
                original_text_prefix: prefix,
                translated_text: translatedText,
              },
            ],
          },
          {
            bookId: 'novel-1',
            taskId: 'task-1',
            aiProcessingStore: mockStore,
            aiModelId: 'model-1',
            chunkBoundaries: createChunkBoundaries(['para1']),
            enableOriginalTextValidation: true,
          },
        );
        return JSON.parse(result);
      }

      test('整段只有短台词时，省略括号/标点的前缀应通过', async () => {
        // 模型常把「はい」的有效内容理解为 はい，只提交两字前缀；原文含括号共 4 字符，
        // 旧规则要求至少 3 字符，导致反复拒绝 → 翻译死循环。
        const testCases = [
          { text: '「はい」', prefix: 'はい', translated: '「是的」' },
          { text: '「ああ」', prefix: 'ああ', translated: '「嗯嗯」' },
          { text: '「うん」', prefix: 'うん', translated: '「嗯」' },
          { text: '「は？」', prefix: 'は？', translated: '「哈？」' },
          { text: '「は？」', prefix: 'は', translated: '「哈？」' },
          { text: 'はい。', prefix: 'はい', translated: '是的。' },
          { text: 'は？', prefix: 'は', translated: '哈？' },
          { text: '『うん……』', prefix: 'うん', translated: '『嗯……』' },
        ];

        for (const { text, prefix, translated } of testCases) {
          const resultObj = await submitWithPrefix(text, prefix, translated);
          expect({ text, prefix, success: resultObj.success }).toEqual({
            text,
            prefix,
            success: true,
          });
        }
      });

      test('段落以短词开头时，与原文开头一致的两字前缀应通过', async () => {
        const testCases = [
          { text: '「はい、わかりました」', prefix: 'はい', translated: '「好的，我明白了」' },
          { text: 'ああ、そういうことか。', prefix: 'ああ', translated: '啊，原来如此。' },
          { text: '「は？何言ってんの？」', prefix: 'は？', translated: '「哈？你在说什么？」' },
          { text: 'うん、そうだね。', prefix: 'うん', translated: '嗯，是啊。' },
        ];

        for (const { text, prefix, translated } of testCases) {
          const resultObj = await submitWithPrefix(text, prefix, translated);
          expect({ text, prefix, success: resultObj.success }).toEqual({
            text,
            prefix,
            success: true,
          });
        }
      });

      test('不足以作为锚点的短前缀仍应被拒绝', async () => {
        const testCases = [
          // 单个有效字符，且原文有效内容更长
          { text: '「はい、わかりました」', prefix: 'は', translated: '「好的，我明白了」' },
          // 两字但不在原文开头（仅 includes 命中）
          { text: '彼ははいと答えた。', prefix: 'はい', translated: '他回答说是。' },
          // 只有括号，没有有效字符
          { text: '「はい」', prefix: '「', translated: '「是的」' },
          // 拉丁字母两字前缀必须是完整单词，不能截断单词（He ≠ Hello）
          { text: 'Hello there.', prefix: 'He', translated: '你好。' },
          { text: 'yes', prefix: 'y', translated: '是的' },
        ];

        for (const { text, prefix, translated } of testCases) {
          const resultObj = await submitWithPrefix(text, prefix, translated);
          expect({ text, prefix, success: resultObj.success }).toEqual({
            text,
            prefix,
            success: false,
          });
          expect(JSON.stringify(resultObj)).toContain('ORIGINAL_TEXT_PREFIX_TOO_SHORT');
        }
      });

      async function expectAllAccepted(
        testCases: Array<{ text: string; prefix: string; translated: string }>,
      ) {
        // 收集全部未通过的用例后统一断言，失败时一次看到完整列表
        const rejected: string[] = [];
        for (const { text, prefix, translated } of testCases) {
          const resultObj = await submitWithPrefix(text, prefix, translated);
          if (resultObj.success !== true) {
            rejected.push(`${text} ← ${prefix}: ${JSON.stringify(resultObj.failed_paragraphs)}`);
          }
        }
        expect(rejected).toEqual([]);
      }

      test('纯符号段落（省略号 / 感叹问号）：全半角、省略号写法差异不应判为不匹配', async () => {
        await expectAllAccepted([
          { text: '…………', prefix: '…………', translated: '…………' },
          { text: '…………', prefix: '……', translated: '……' },
          // 模型常把 … 写成 ...
          { text: '…………', prefix: '...', translated: '……' },
          { text: '!?', prefix: '!?', translated: '！？' },
          // 全角 / 半角互换
          { text: '!?', prefix: '！？', translated: '！？' },
          { text: '！？', prefix: '!?', translated: '！？' },
          // 合字 ⁉ 与 !? 等价
          { text: '⁉', prefix: '!?', translated: '！？' },
          { text: '「!?」', prefix: '!?', translated: '「！？」' },
        ]);
      });

      test('英文短段落：大小写差异不应判为不匹配，完整短词可作为前缀', async () => {
        await expectAllAccepted([
          { text: 'yes', prefix: 'yes', translated: '是的' },
          { text: 'Yes.', prefix: 'Yes', translated: '是的。' },
          { text: 'Yes', prefix: 'yes', translated: '是的' },
          { text: 'OK', prefix: 'OK', translated: '好' },
          { text: '"No."', prefix: 'No', translated: '“不。”' },
          { text: "No, I don't think so.", prefix: 'No', translated: '不，我不这么认为。' },
        ]);
      });

      test('emoji / 颜文字 / ASCII art：变体选择符、全角空格差异不应判为不匹配', async () => {
        await expectAllAccepted([
          { text: '😊', prefix: '😊', translated: '😊' },
          { text: '👍👍👍', prefix: '👍', translated: '👍👍👍' },
          // ❤ 与 ❤️（带 U+FE0F）是同一字符的两种呈现
          { text: '❤', prefix: '❤️', translated: '❤' },
          { text: '❤️', prefix: '❤', translated: '❤️' },
          { text: '(´・ω・`)', prefix: '(´・ω・`)', translated: '(´・ω・`)' },
          { text: '(´・ω・`)', prefix: 'ω', translated: '(´・ω・`)' },
          // 全角空格被模型写成半角空格
          { text: '（　´∀｀）', prefix: '（ ´∀｀）', translated: '（　´∀｀）' },
          { text: '(^o^)', prefix: '^o^', translated: '(^o^)' },
          // emoji 开头、后接短词
          { text: '😊はい、わかった', prefix: 'はい', translated: '😊好，我知道了' },
        ]);
      });

      test('emoji 内容不同仍应判为不匹配', async () => {
        const resultObj = await submitWithPrefix('😊', '😢', '😊');
        expect(resultObj.success).toBe(false);
        expect(JSON.stringify(resultObj)).toContain('ORIGINAL_TEXT_PREFIX_MISMATCH');
      });
    });

    test('当书籍不存在时应返回错误', async () => {
      mockGetBookById.mockImplementation(() => Promise.resolve(undefined));

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译' }],
        },
        {
          bookId: 'non-existent-book',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('书籍不存在');
    });

    test('当书籍缺少章节数据时应返回错误', async () => {
      const novel = createTestNovel([]);
      novel.volumes = undefined as any;

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('缺少章节数据');
    });

    test('当任务包含 chapterId 时应仅加载指定章节（性能优化）', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const chapter1 = createTestChapter('chapter1', [para1]);
      const paraOther = createTestParagraph('para-other', '其他章节内容');
      const chapter2 = createTestChapter('chapter2', [paraOther]);
      const volume = createTestVolume('volume1', [chapter1, chapter2]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      // 传入 chapterId，触发优化路径
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation', 'chapter1');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译文本' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.processed_count).toBe(1);
    });

    test('当 chapterId 指向不存在的章节时应返回错误', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const chapter1 = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter1]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore(
        'task-1',
        'working',
        'translation',
        'non-existent-chapter',
      );

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译文本' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('章节不存在');
    });

    test('当缺少 chapterId 时应记录性能风险警告并走回退路径', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const chapter1 = createTestChapter('chapter1', [para1]);
      const chapter2 = createTestChapter('chapter2', []);
      const volume = createTestVolume('volume1', [chapter1, chapter2]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});

      const tool = getTool();
      // 不传 chapterId，触发回退路径
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译文本' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(
        '[translation-tools] ⚠️ 未提供 chapterId，触发惰性章节扫描。建议确保任务对象包含 chapterId 以提升性能',
        expect.objectContaining({
          bookId: 'novel-1',
          taskType: 'translation',
          batchSize: 1,
          totalChapterCount: 2,
        }),
      );
    });
  });

  describe('多段落索引边界情况', () => {
    test('当多个段落在数组边界时应正确处理', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      // 创建刚好达到最大批次大小的段落列表
      const paragraphs = Array(MAX_TRANSLATION_BATCH_SIZE)
        .fill(null)
        .map((_, i) => ({
          paragraph_id: `para${i}`,
          translated_text: `翻译${i}`,
        }));

      const result = await tool.handler(
        { paragraphs },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries(paragraphs.map((p) => p.paragraph_id)),
        },
      );

      // 不会返回批次大小错误，但会因为找不到段落而失败（没有mock书籍数据）
      const resultObj = JSON.parse(result);
      // 验证批次大小没有超过限制
      expect(resultObj.error).not.toContain('单次批次最多支持');
    });
  });

  describe('拒绝旧 index 提交（BREAKING）', () => {
    test('仅使用 index 提交应被明确拒绝', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [{ index: 0, translated_text: '翻译' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries(['para0', 'para1']),
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('已废弃的 index 字段');
    });

    test('批次中包含 index-only 条目时整批应失败', async () => {
      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');

      const result = await tool.handler(
        {
          paragraphs: [
            { paragraph_id: 'para0', translated_text: '翻译0' },
            { index: 1, translated_text: '翻译1' },
          ],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          chunkBoundaries: createChunkBoundaries(['para0', 'para1']),
        },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(false);
      expect(resultObj.error).toContain('已废弃的 index 字段');
    });
  });

  describe('onAction 回调', () => {
    test('成功保存后应调用 onAction 回调', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const chapter = createTestChapter('chapter1', [para1]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);

      mockGetBookById.mockImplementation(() => Promise.resolve(novel));
      mockBooksStore.books = [novel];

      const tool = getTool();
      const mockStore = createMockAIProcessingStore('task-1', 'working', 'translation');
      const onAction = mock(() => {});

      await tool.handler(
        {
          paragraphs: [{ paragraph_id: 'para1', translated_text: '翻译文本' }],
        },
        {
          bookId: 'novel-1',
          taskId: 'task-1',
          aiProcessingStore: mockStore,
          aiModelId: 'model-1',
          onAction,
        },
      );

      expect(onAction).toHaveBeenCalled();
      const actionArg = (onAction as any).mock.calls[0][0];
      expect(actionArg.type).toBe('update');
      expect(actionArg.entity).toBe('translation');
    });
  });
});

describe('calculateAllowedBatchSize', () => {
  const MAX_BATCH_SIZE = MAX_TRANSLATION_BATCH_SIZE;
  const MAX_WITH_TOLERANCE = Math.ceil(MAX_BATCH_SIZE * 1.1);
  const MAX_DOUBLE = MAX_BATCH_SIZE * 2;

  test('没有 chunk 信息时应返回容差上限', () => {
    const result = calculateAllowedBatchSize(undefined, undefined);
    expect(result.hardMax).toBe(MAX_WITH_TOLERANCE);
    expect(result.allowDoubleBatchSize).toBe(false);
    expect(result.remainingCount).toBe(0);
  });

  test('chunkTotal 为 0 时应返回容差上限', () => {
    const result = calculateAllowedBatchSize(0, 0);
    expect(result.hardMax).toBe(MAX_WITH_TOLERANCE);
    expect(result.allowDoubleBatchSize).toBe(false);
    expect(result.remainingCount).toBe(0);
  });

  test('剩余段落数超过 2x MAX_BATCH_SIZE 时应返回容差上限', () => {
    const chunkTotal = MAX_DOUBLE + 10;
    const result = calculateAllowedBatchSize(chunkTotal, 0);
    expect(result.hardMax).toBe(MAX_WITH_TOLERANCE);
    expect(result.allowDoubleBatchSize).toBe(false);
    expect(result.remainingCount).toBe(chunkTotal);
  });

  test('剩余段落数恰好等于 2x MAX_BATCH_SIZE 时应启用双倍模式', () => {
    const result = calculateAllowedBatchSize(MAX_DOUBLE, 0);
    expect(result.hardMax).toBe(MAX_DOUBLE);
    expect(result.allowDoubleBatchSize).toBe(true);
    expect(result.remainingCount).toBe(MAX_DOUBLE);
  });

  test('剩余段落数小于 2x MAX_BATCH_SIZE 时应启用双倍模式', () => {
    const chunkTotal = MAX_DOUBLE - 5;
    const result = calculateAllowedBatchSize(chunkTotal, 0);
    expect(result.hardMax).toBe(MAX_DOUBLE);
    expect(result.allowDoubleBatchSize).toBe(true);
    expect(result.remainingCount).toBe(chunkTotal);
  });

  test('已提交部分段落后，剩余数进入双倍范围时应启用双倍模式', () => {
    const chunkTotal = MAX_DOUBLE + 20;
    const submitted = chunkTotal - MAX_DOUBLE; // 剩余恰好 MAX_DOUBLE
    const result = calculateAllowedBatchSize(chunkTotal, submitted);
    expect(result.hardMax).toBe(MAX_DOUBLE);
    expect(result.allowDoubleBatchSize).toBe(true);
    expect(result.remainingCount).toBe(MAX_DOUBLE);
  });

  test('已提交部分段落后，剩余数仍超出双倍范围时应返回容差上限', () => {
    const chunkTotal = MAX_DOUBLE * 2;
    const submitted = 5; // 剩余远超 MAX_DOUBLE
    const result = calculateAllowedBatchSize(chunkTotal, submitted);
    expect(result.hardMax).toBe(MAX_WITH_TOLERANCE);
    expect(result.allowDoubleBatchSize).toBe(false);
    expect(result.remainingCount).toBe(chunkTotal - submitted);
  });

  test('submittedCount 为 undefined 时应视为 0', () => {
    const result = calculateAllowedBatchSize(MAX_BATCH_SIZE, undefined);
    expect(result.remainingCount).toBe(MAX_BATCH_SIZE);
    expect(result.allowDoubleBatchSize).toBe(true); // MAX_BATCH_SIZE <= MAX_DOUBLE
  });

  test('剩余数为 1 时应启用双倍模式', () => {
    const result = calculateAllowedBatchSize(10, 9);
    expect(result.hardMax).toBe(MAX_DOUBLE);
    expect(result.allowDoubleBatchSize).toBe(true);
    expect(result.remainingCount).toBe(1);
  });
});
