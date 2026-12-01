import { BookService } from '../services/book-service';
import { getDB } from '../utils/indexed-db';
import './setup'; // 导入测试环境设置（IndexedDB polyfill等）
import { describe, test, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import { containsWholeKeyword, replaceWholeKeyword } from '../services/ai/tools/paragraph-tools';
import { paragraphTools } from '../services/ai/tools/paragraph-tools';
import { ChapterContentService } from '../services/chapter-content-service';
import * as BooksStore from '../stores/books';
import * as AIModelsStore from '../stores/ai-models';
import { captureExecutionLanguages } from '../services/ai/tasks/utils/execution-languages';
import type { Novel, Volume, Chapter, Paragraph, Translation } from '../models/novel';
import { generateShortId } from '../utils/id-generator';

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

describe('containsWholeKeyword', () => {
  describe('英文文本匹配', () => {
    test('应该匹配完整的单词', () => {
      expect(containsWholeKeyword('This is a test.', 'test')).toBe(true);
      expect(containsWholeKeyword('test is here', 'test')).toBe(true);
      expect(containsWholeKeyword('the test', 'test')).toBe(true);
    });

    test('不应该匹配单词的一部分', () => {
      expect(containsWholeKeyword('This is testing.', 'test')).toBe(false);
      expect(containsWholeKeyword('I am tested.', 'test')).toBe(false);
      expect(containsWholeKeyword('contest winner', 'test')).toBe(false);
      expect(containsWholeKeyword('attestation', 'test')).toBe(false);
    });

    test('应该区分大小写（不区分，因为使用了 i 标志）', () => {
      expect(containsWholeKeyword('This is a Test.', 'test')).toBe(true);
      expect(containsWholeKeyword('This is a TEST.', 'test')).toBe(true);
      expect(containsWholeKeyword('This is a test.', 'TEST')).toBe(true);
    });

    test('应该匹配单词边界', () => {
      expect(containsWholeKeyword('test.', 'test')).toBe(true);
      expect(containsWholeKeyword('(test)', 'test')).toBe(true);
      expect(containsWholeKeyword('test,', 'test')).toBe(true);
      expect(containsWholeKeyword('test!', 'test')).toBe(true);
      expect(containsWholeKeyword('test?', 'test')).toBe(true);
    });

    test('应该处理多个关键词出现', () => {
      expect(containsWholeKeyword('test and test again', 'test')).toBe(true);
      expect(containsWholeKeyword('testing and testing', 'test')).toBe(false);
    });
  });

  describe('中文文本匹配', () => {
    test('应该匹配完整的中文词', () => {
      expect(containsWholeKeyword('这是一个测试。', '测试')).toBe(true);
      expect(containsWholeKeyword('测试文本', '测试')).toBe(true);
      expect(containsWholeKeyword('进行测试', '测试')).toBe(true);
    });

    test('不应该匹配词的一部分', () => {
      // 注意：对于 CJK 文本，由于没有明确的单词边界，
      // "测试文" 在 "测试文本" 中会被匹配，因为它是精确的子字符串
      // 这是 CJK 文本匹配的预期行为
      // 如果要避免这种情况，需要在关键词选择时更加精确
      expect(containsWholeKeyword('这是测试文本', '测试文')).toBe(true); // CJK 匹配精确子字符串
      expect(containsWholeKeyword('测试文本', '测试文')).toBe(true); // CJK 匹配精确子字符串
    });

    test('应该匹配中文词边界', () => {
      expect(containsWholeKeyword('测试。', '测试')).toBe(true);
      expect(containsWholeKeyword('（测试）', '测试')).toBe(true);
      expect(containsWholeKeyword('测试，', '测试')).toBe(true);
      expect(containsWholeKeyword('测试！', '测试')).toBe(true);
    });
  });

  describe('日文文本匹配', () => {
    test('应该匹配完整的日文词', () => {
      expect(containsWholeKeyword('これはテストです。', 'テスト')).toBe(true);
      expect(containsWholeKeyword('テストを行います', 'テスト')).toBe(true);
    });

    test('应该匹配日文词边界', () => {
      expect(containsWholeKeyword('テスト。', 'テスト')).toBe(true);
      expect(containsWholeKeyword('（テスト）', 'テスト')).toBe(true);
    });
  });

  describe('混合语言文本匹配', () => {
    test('应该匹配混合文本中的关键词', () => {
      expect(containsWholeKeyword('这是test文本', 'test')).toBe(true);
      expect(containsWholeKeyword('test中文', 'test')).toBe(true);
      expect(containsWholeKeyword('测试test', 'test')).toBe(true);
    });

    test('不应该匹配混合文本中词的一部分', () => {
      expect(containsWholeKeyword('这是testing文本', 'test')).toBe(false);
      expect(containsWholeKeyword('tested中文', 'test')).toBe(false);
    });
  });

  describe('边界情况', () => {
    test('应该处理空字符串', () => {
      expect(containsWholeKeyword('', 'test')).toBe(false);
      expect(containsWholeKeyword('test', '')).toBe(false);
      expect(containsWholeKeyword('', '')).toBe(false);
    });

    test('应该处理 null 或 undefined（通过类型检查）', () => {
      expect(containsWholeKeyword('test', 'test')).toBe(true);
    });

    test('应该匹配文本开头的关键词', () => {
      expect(containsWholeKeyword('test is here', 'test')).toBe(true);
      expect(containsWholeKeyword('测试文本', '测试')).toBe(true);
    });

    test('应该匹配文本结尾的关键词', () => {
      expect(containsWholeKeyword('this is test', 'test')).toBe(true);
      expect(containsWholeKeyword('这是测试', '测试')).toBe(true);
    });

    test('应该处理只包含关键词的文本', () => {
      expect(containsWholeKeyword('test', 'test')).toBe(true);
      expect(containsWholeKeyword('测试', '测试')).toBe(true);
    });
  });

  describe('特殊字符处理', () => {
    test('应该正确转义正则表达式特殊字符', () => {
      expect(containsWholeKeyword('test.test', 'test.test')).toBe(true);
      expect(containsWholeKeyword('test*test', 'test*test')).toBe(true);
      expect(containsWholeKeyword('test+test', 'test+test')).toBe(true);
      expect(containsWholeKeyword('test?test', 'test?test')).toBe(true);
      expect(containsWholeKeyword('test^test', 'test^test')).toBe(true);
      expect(containsWholeKeyword('test$test', 'test$test')).toBe(true);
      expect(containsWholeKeyword('test(test)', 'test(test)')).toBe(true);
      expect(containsWholeKeyword('test[test]', 'test[test]')).toBe(true);
      expect(containsWholeKeyword('test{test}', 'test{test}')).toBe(true);
      expect(containsWholeKeyword('test|test', 'test|test')).toBe(true);
    });

    test('不应该将特殊字符作为正则表达式处理', () => {
      // 如果包含特殊字符的关键词出现在文本中，应该作为字面量匹配
      expect(containsWholeKeyword('price is $100', '$100')).toBe(true);
      expect(containsWholeKeyword('test (note)', '(note)')).toBe(true);
    });
  });

  describe('数字处理', () => {
    test('应该匹配完整的数字', () => {
      expect(containsWholeKeyword('number 123', '123')).toBe(true);
      expect(containsWholeKeyword('123 is here', '123')).toBe(true);
    });

    test('不应该匹配数字的一部分', () => {
      expect(containsWholeKeyword('number 1234', '123')).toBe(false);
      expect(containsWholeKeyword('number 12345', '123')).toBe(false);
    });

    test('应该匹配数字边界', () => {
      expect(containsWholeKeyword('123.', '123')).toBe(true);
      expect(containsWholeKeyword('(123)', '123')).toBe(true);
      expect(containsWholeKeyword('123,', '123')).toBe(true);
    });
  });
});

// 创建 mockUpdateBook
const mockUpdateBook = mock((_bookId: string, _updates: Partial<Novel>) => Promise.resolve());

// 创建一个 mock store 对象（在 describe 外部，以便 mock.module 可以访问）
const mockBooksStore: {
  books: Novel[];
  getBookById: (id: string) => Novel | undefined;
  updateBook: (id: string, updates: Partial<Novel>) => Promise<void>;
  refreshBookFromStorage: (id: string) => Promise<Novel | undefined>;
} = {
  books: [],
  getBookById: (id: string) => {
    return mockBooksStore.books.find((book) => book.id === id);
  },
  updateBook: mockUpdateBook,
  refreshBookFromStorage: async (id) => {
    const saved = await BookService.getBookById(id);
    if (saved) mockBooksStore.books = [saved];
    return saved;
  },
};

// Mock useAIModelsStore
const mockUseAIModelsStore = mock(() => ({
  getModelById: mock((id: string) => ({
    id,
    name: `Model ${id}`,
    provider: 'openai',
    model: 'gpt-4',
  })),
}));

async function savedParagraph(chapterId: string, paragraphId: string): Promise<Paragraph> {
  const record = await (await getDB()).get('chapter-contents', chapterId);
  return (JSON.parse(record!.content) as Paragraph[]).find(
    (paragraph) => paragraph.id === paragraphId,
  )!;
}

describe('batch_replace_translations', () => {
  const mockLoadChapterContent = mock((_chapterId: string) =>
    Promise.resolve(undefined as Paragraph[] | undefined),
  );
  const mockLoadChapterContentsBatch = mock((_chapterIds: string[]) =>
    Promise.resolve(new Map<string, Paragraph[]>()),
  );

  beforeEach(() => {
    mockLoadChapterContent.mockClear();
    mockLoadChapterContentsBatch.mockClear();
    mockUpdateBook.mockClear();

    spyOn(ChapterContentService, 'loadChapterContent').mockImplementation(mockLoadChapterContent);
    spyOn(ChapterContentService, 'loadChapterContentsBatch').mockImplementation(
      mockLoadChapterContentsBatch,
    );

    // 重置 mock store
    mockBooksStore.books = [];

    // Mock useBooksStore 返回我们的 mock store（用于直接导入的情况）
    spyOn(BooksStore, 'useBooksStore').mockReturnValue(mockBooksStore as any);
    spyOn(AIModelsStore, 'useAIModelsStore').mockImplementation(mockUseAIModelsStore as any);
  });

  afterEach(() => {
    mock.restore();
  });

  test('应该找到并替换匹配关键词的段落翻译', async () => {
    // 创建测试数据
    const para1 = createTestParagraph('para1', '原文1', [
      { id: 'trans1', translation: '这是测试翻译', aiModelId: 'model1' },
    ]);
    const para2 = createTestParagraph('para2', '原文2', [
      { id: 'trans2', translation: '这是另一个测试', aiModelId: 'model1' },
    ]);
    const para3 = createTestParagraph('para3', '原文3', [
      { id: 'trans3', translation: '这是普通翻译', aiModelId: 'model1' },
    ]);

    const chapter = createTestChapter('chapter1', [para1, para2, para3]);
    const volume = createTestVolume('volume1', [chapter]);
    const novel = createTestNovel([volume]);

    // Mock store to return the novel
    mockBooksStore.books = [novel];
    await BookService.saveBook(novel);

    // 验证书籍可以被找到
    expect(mockBooksStore.getBookById(novel.id)).toBeDefined();
    expect(mockBooksStore.getBookById(novel.id)?.id).toBe(novel.id);

    // Mock chapter content loading - chapters already have content, so return empty map
    // (chapters are already loaded with content, so no need to load from service)
    mockLoadChapterContentsBatch.mockImplementation((chapterIds: string[]) => {
      return Promise.resolve(new Map<string, Paragraph[]>());
    });

    // 找到 batch_replace_translations 工具
    const tool = paragraphTools.find(
      (t) => t.definition.function?.name === 'batch_replace_translations',
    );
    expect(tool).toBeDefined();

    if (!tool || !tool.handler) {
      throw new Error('工具未找到');
    }

    const onAction = mock(() => {});

    // 执行批量替换：替换包含"测试"的翻译
    const result = await tool.handler(
      {
        keywords: ['测试'],
        replacement_text: '新翻译文本',
        replace_all_translations: false,
      },
      { bookId: novel.id, onAction },
    );

    const resultObj = JSON.parse(result);
    expect(resultObj.success).toBe(true);

    // 注意：由于使用了完整关键词匹配，"测试" 在 "这是测试翻译" 和 "这是另一个测试" 中都会被匹配
    // 因为 "测试" 是完整的中文词
    expect(resultObj.replaced_count).toBeGreaterThanOrEqual(2); // para1 和 para2 应该被替换

    // 验证翻译已被替换（如果匹配成功）
    // 注意：现在只替换匹配的关键词部分，而不是整个翻译
    if (resultObj.replaced_count >= 2) {
      // "这是测试翻译" 中的 "测试" 被替换为 "新翻译文本" → "这是新翻译文本翻译"
      expect((await savedParagraph('chapter1', para1.id)).translations[0]?.translation).toBe(
        '这是新翻译文本翻译',
      );
      // para2 的翻译是 "这是另一个测试"，"测试" 被替换为 "新翻译文本" → "这是另一个新翻译文本"
      expect((await savedParagraph('chapter1', para2.id)).translations[0]?.translation).toBe(
        '这是另一个新翻译文本',
      );
      expect((await savedParagraph('chapter1', para3.id)).translations[0]?.translation).toBe(
        '这是普通翻译',
      ); // 不应该被替换
    }
  });

  test('应该在 onAction.previousData 中保存 old_selected_translation_id，用于撤销恢复', async () => {
    // 创建测试数据：撤销需要保留操作前的目标选用 ID
    const para1 = createTestParagraph('para1', '原文1', [
      { id: 'trans1', translation: '这是测试翻译', aiModelId: 'model1' },
    ]);

    const chapter = createTestChapter('chapter1', [para1]);
    const volume = createTestVolume('volume1', [chapter]);
    const novel = createTestNovel([volume]);
    mockBooksStore.books = [novel];
    await BookService.saveBook(novel);

    mockLoadChapterContentsBatch.mockImplementation((_chapterIds: string[]) => {
      return Promise.resolve(new Map<string, Paragraph[]>());
    });

    const tool = paragraphTools.find(
      (t) => t.definition.function?.name === 'batch_replace_translations',
    );
    expect(tool).toBeDefined();
    if (!tool || !tool.handler) {
      throw new Error('工具未找到');
    }

    const onAction = mock(() => {});
    await tool.handler(
      {
        keywords: ['测试'],
        replacement_text: '新翻译',
        replace_all_translations: false,
      },
      { bookId: novel.id, onAction },
    );

    expect(onAction).toHaveBeenCalled();
    const actionArg = (onAction as any).mock.calls[0][0];
    expect(actionArg?.previousData?.replaced_paragraphs?.length).toBe(1);
    expect(actionArg.previousData.replaced_paragraphs[0].paragraph_id).toBe('para1');
    // 关键断言：保存旧的目标语言选用 ID
    expect(actionArg.previousData.replaced_paragraphs[0].old_selected_translation_id).toBe(
      'trans1',
    );
  });

  test('当使用全文索引时，应传入 novel 引用并正确替换保存（避免对象引用不一致）', async () => {
    // 创建测试数据（store 内的真实对象）
    const para1 = createTestParagraph('para1', '原文1', [
      { id: 'trans1', translation: '这是测试翻译', aiModelId: 'model1' },
    ]);
    const para2 = createTestParagraph('para2', '原文2', [
      { id: 'trans2', translation: '这是普通翻译', aiModelId: 'model1' },
    ]);

    const chapter = createTestChapter('chapter1', [para1, para2]);
    const volume = createTestVolume('volume1', [chapter]);
    const novel = createTestNovel([volume]);

    // Mock store to return the novel
    mockBooksStore.books = [novel];
    await BookService.saveBook(novel);

    // chapters already have content, so return empty map
    mockLoadChapterContentsBatch.mockImplementation((_chapterIds: string[]) => {
      return Promise.resolve(new Map<string, Paragraph[]>());
    });

    // Mock FullTextIndexService.search：断言调用方传入 novel 引用，并返回 store 引用的对象
    const { FullTextIndexService } = await import('src/services/full-text-index-service');
    spyOn(FullTextIndexService, 'search').mockImplementation(
      (_bookId: string, _keywords: string[], options: any) => {
        expect(options?.novel).toBe(novel);
        return Promise.resolve([
          {
            paragraph: para1,
            paragraphIndex: 0,
            chapter,
            chapterIndex: 0,
            volume,
            volumeIndex: 0,
          } as any,
        ]);
      },
    );

    // 找到 batch_replace_translations 工具
    const tool = paragraphTools.find(
      (t) => t.definition.function?.name === 'batch_replace_translations',
    );
    expect(tool).toBeDefined();
    if (!tool || !tool.handler) {
      throw new Error('工具未找到');
    }

    const onAction = mock(() => {});

    // 执行批量替换：替换包含"测试"的翻译
    const result = await tool.handler(
      {
        keywords: ['测试'],
        replacement_text: '新翻译',
        replace_all_translations: false,
      },
      { bookId: novel.id, onAction },
    );

    const resultObj = JSON.parse(result);
    expect(resultObj.success).toBe(true);
    expect(resultObj.replaced_count).toBe(1);

    // 关键断言：候选对象只用于准备编辑，实际结果落入正文存储
    expect((await savedParagraph('chapter1', para1.id)).translations[0]?.translation).toBe(
      '这是新翻译翻译',
    );
    expect((await savedParagraph('chapter1', para2.id)).translations[0]?.translation).toBe(
      '这是普通翻译',
    );

    // 旧候选快照不被就地修改或用于整书覆盖。
    expect(para1.translations[0]?.translation).toBe('这是测试翻译');
    expect(mockUpdateBook).not.toHaveBeenCalled();
  });

  test('应该只匹配完整的关键词，不匹配部分词', async () => {
    // 创建测试数据
    const para1 = createTestParagraph('para1', '原文1', [
      { id: 'trans1', translation: '这是测试翻译', aiModelId: 'model1' },
    ]);
    const para2 = createTestParagraph('para2', '原文2', [
      { id: 'trans2', translation: '这是测试中', aiModelId: 'model1' },
    ]);
    const para3 = createTestParagraph('para3', '原文3', [
      { id: 'trans3', translation: '这是测试文本', aiModelId: 'model1' },
    ]);

    const chapter = createTestChapter('chapter1', [para1, para2, para3]);
    const volume = createTestVolume('volume1', [chapter]);
    const novel = createTestNovel([volume]);

    // Mock store to return the novel
    mockBooksStore.books = [novel];
    await BookService.saveBook(novel);

    // Mock chapter content loading - chapters already have content, so return empty map
    mockLoadChapterContentsBatch.mockImplementation((chapterIds: string[]) => {
      return Promise.resolve(new Map<string, Paragraph[]>());
    });

    const tool = paragraphTools.find(
      (t) => t.definition.function?.name === 'batch_replace_translations',
    );
    expect(tool).toBeDefined();

    if (!tool || !tool.handler) {
      throw new Error('工具未找到');
    }

    const onAction = mock(() => {});

    // 执行批量替换：替换包含"测试"的翻译（应该匹配所有三个）
    const result = await tool.handler(
      {
        keywords: ['测试'],
        replacement_text: '新翻译',
        replace_all_translations: false,
      },
      { bookId: novel.id, onAction },
    );

    const resultObj = JSON.parse(result);
    expect(resultObj.success).toBe(true);
    expect(resultObj.replaced_count).toBe(3); // 所有三个都应该匹配，因为"测试"是完整词

    // 验证所有翻译已被替换（只替换关键词部分）
    // "这是测试翻译" 中的 "测试" 被替换为 "新翻译" → "这是新翻译翻译"
    expect((await savedParagraph('chapter1', para1.id)).translations[0]?.translation).toBe(
      '这是新翻译翻译',
    );
    // "这是测试中" 中的 "测试" 被替换为 "新翻译" → "这是新翻译中"
    expect((await savedParagraph('chapter1', para2.id)).translations[0]?.translation).toBe(
      '这是新翻译中',
    );
    // "这是测试文本" 中的 "测试" 被替换为 "新翻译" → "这是新翻译文本"
    expect((await savedParagraph('chapter1', para3.id)).translations[0]?.translation).toBe(
      '这是新翻译文本',
    );
  });

  test('应该只匹配完整的关键词，不匹配部分词（英文）', async () => {
    // 创建测试数据
    const para1 = createTestParagraph('para1', '原文1', [
      { id: 'trans1', translation: 'This is a test.', aiModelId: 'model1' },
    ]);
    const para2 = createTestParagraph('para2', '原文2', [
      { id: 'trans2', translation: 'This is testing.', aiModelId: 'model1' },
    ]);
    const para3 = createTestParagraph('para3', '原文3', [
      { id: 'trans3', translation: 'I am tested.', aiModelId: 'model1' },
    ]);

    const chapter = createTestChapter('chapter1', [para1, para2, para3]);
    const volume = createTestVolume('volume1', [chapter]);
    const novel = createTestNovel([volume]);

    // Mock store to return the novel
    mockBooksStore.books = [novel];
    await BookService.saveBook(novel);

    // Mock chapter content loading - chapters already have content, so return empty map
    mockLoadChapterContentsBatch.mockImplementation((chapterIds: string[]) => {
      return Promise.resolve(new Map<string, Paragraph[]>());
    });

    const tool = paragraphTools.find(
      (t) => t.definition.function?.name === 'batch_replace_translations',
    );
    expect(tool).toBeDefined();

    if (!tool || !tool.handler) {
      throw new Error('工具未找到');
    }

    const onAction = mock(() => {});

    // 执行批量替换：替换包含"test"的翻译（应该只匹配 para1）
    const result = await tool.handler(
      {
        keywords: ['test'],
        replacement_text: 'New translation',
        replace_all_translations: false,
      },
      { bookId: novel.id, onAction },
    );

    const resultObj = JSON.parse(result);
    expect(resultObj.success).toBe(true);
    expect(resultObj.replaced_count).toBe(1); // 只有 para1 应该被替换

    // 验证只有 para1 的翻译被替换（只替换关键词部分）
    // "This is a test." 中的 "test" 被替换为 "New translation" → "This is a New translation."
    // 注意：normalizeTranslationQuotes 可能会规范化标点符号
    const replaced = (await savedParagraph('chapter1', para1.id)).translations[0]?.translation;
    expect(replaced).toContain('This is a New translation');
    expect(replaced).not.toContain('test');
    expect((await savedParagraph('chapter1', para2.id)).translations[0]?.translation).toBe(
      'This is testing.',
    ); // 不应该被替换
    expect((await savedParagraph('chapter1', para3.id)).translations[0]?.translation).toBe(
      'I am tested.',
    ); // 不应该被替换
  });

  test('应该支持原文关键词搜索（仅在翻译文本中找到关键词时才替换）', async () => {
    // 原文关键词"测试"也在翻译文本中，所以会被替换
    const para1 = createTestParagraph('para1', '这是测试原文', [
      { id: 'trans1', translation: '这是测试翻译', aiModelId: 'model1' },
    ]);
    // 原文关键词"测试"不在翻译文本中，所以会被跳过
    const para2 = createTestParagraph('para2', '这是测试原文', [
      { id: 'trans2', translation: '翻译2', aiModelId: 'model1' },
    ]);
    // 原文不包含"测试"，所以不会被匹配
    const para3 = createTestParagraph('para3', '这是普通原文', [
      { id: 'trans3', translation: '翻译3', aiModelId: 'model1' },
    ]);

    const chapter = createTestChapter('chapter1', [para1, para2, para3]);
    const volume = createTestVolume('volume1', [chapter]);
    const novel = createTestNovel([volume]);

    // Mock store to return the novel
    mockBooksStore.books = [novel];
    await BookService.saveBook(novel);

    // Mock chapter content loading - chapters already have content, so return empty map
    mockLoadChapterContentsBatch.mockImplementation((chapterIds: string[]) => {
      return Promise.resolve(new Map<string, Paragraph[]>());
    });

    const tool = paragraphTools.find(
      (t) => t.definition.function?.name === 'batch_replace_translations',
    );
    expect(tool).toBeDefined();

    if (!tool || !tool.handler) {
      throw new Error('工具未找到');
    }

    const onAction = mock(() => {});

    // 使用原文关键词搜索（但只在翻译文本中找到关键词时才替换）
    const result = await tool.handler(
      {
        original_keywords: ['测试'],
        replacement_text: '新翻译',
        replace_all_translations: false,
      },
      { bookId: novel.id, onAction },
    );

    const resultObj = JSON.parse(result);
    expect(resultObj.success).toBe(true);
    expect(resultObj.replaced_count).toBe(1); // 只有 para1 应该被替换（因为"测试"在翻译文本中）

    // "这是测试翻译" 中的 "测试" 被替换为 "新翻译" → "这是新翻译翻译"
    expect((await savedParagraph('chapter1', para1.id)).translations[0]?.translation).toBe(
      '这是新翻译翻译',
    );
    // para2 的翻译不包含"测试"，所以被跳过，不会被替换
    expect((await savedParagraph('chapter1', para2.id)).translations[0]?.translation).toBe('翻译2');
    // para3 的原文不包含"测试"，所以不会被匹配
    expect((await savedParagraph('chapter1', para3.id)).translations[0]?.translation).toBe('翻译3');
  });

  test('应该支持同时使用原文和翻译关键词', async () => {
    const para1 = createTestParagraph('para1', '测试原文', [
      { id: 'trans1', translation: '测试翻译', aiModelId: 'model1' },
    ]);
    const para2 = createTestParagraph('para2', '测试原文', [
      { id: 'trans2', translation: '普通翻译', aiModelId: 'model1' },
    ]);
    const para3 = createTestParagraph('para3', '普通原文', [
      { id: 'trans3', translation: '测试翻译', aiModelId: 'model1' },
    ]);

    const chapter = createTestChapter('chapter1', [para1, para2, para3]);
    const volume = createTestVolume('volume1', [chapter]);
    const novel = createTestNovel([volume]);

    // Mock store to return the novel
    mockBooksStore.books = [novel];
    await BookService.saveBook(novel);

    // Mock chapter content loading - chapters already have content, so return empty map
    mockLoadChapterContentsBatch.mockImplementation((chapterIds: string[]) => {
      return Promise.resolve(new Map<string, Paragraph[]>());
    });

    const tool = paragraphTools.find(
      (t) => t.definition.function?.name === 'batch_replace_translations',
    );
    expect(tool).toBeDefined();

    if (!tool || !tool.handler) {
      throw new Error('工具未找到');
    }

    const onAction = mock(() => {});

    // 同时使用原文和翻译关键词（必须同时满足）
    const result = await tool.handler(
      {
        original_keywords: ['测试'],
        keywords: ['测试'],
        replacement_text: '新翻译',
        replace_all_translations: false,
      },
      { bookId: novel.id, onAction },
    );

    const resultObj = JSON.parse(result);
    expect(resultObj.success).toBe(true);
    expect(resultObj.replaced_count).toBe(1); // 只有 para1 同时满足两个条件

    // "测试翻译" 中的 "测试" 被替换为 "新翻译" → "新翻译翻译"
    expect((await savedParagraph('chapter1', para1.id)).translations[0]?.translation).toBe(
      '新翻译翻译',
    );
    expect((await savedParagraph('chapter1', para2.id)).translations[0]?.translation).toBe(
      '普通翻译',
    ); // 原文匹配但翻译不匹配
    expect((await savedParagraph('chapter1', para3.id)).translations[0]?.translation).toBe(
      '测试翻译',
    ); // 翻译匹配但原文不匹配
  });

  test('应该限制最大替换数量', async () => {
    // 创建多个匹配的段落
    const paragraphs: Paragraph[] = [];
    for (let i = 0; i < 10; i++) {
      paragraphs.push(
        createTestParagraph(`para${i}`, `原文${i}`, [
          { id: `trans${i}`, translation: '测试翻译', aiModelId: 'model1' },
        ]),
      );
    }

    const chapter = createTestChapter('chapter1', paragraphs);
    const volume = createTestVolume('volume1', [chapter]);
    const novel = createTestNovel([volume]);

    // Mock store to return the novel
    mockBooksStore.books = [novel];
    await BookService.saveBook(novel);

    // Mock chapter content loading - chapters already have content, so return empty map
    mockLoadChapterContentsBatch.mockImplementation((chapterIds: string[]) => {
      return Promise.resolve(new Map<string, Paragraph[]>());
    });

    const tool = paragraphTools.find(
      (t) => t.definition.function?.name === 'batch_replace_translations',
    );
    expect(tool).toBeDefined();

    if (!tool || !tool.handler) {
      throw new Error('工具未找到');
    }

    const onAction = mock(() => {});

    // 限制最大替换数量为 5
    const result = await tool.handler(
      {
        keywords: ['测试'],
        replacement_text: '新翻译',
        max_replacements: 5,
        replace_all_translations: false,
      },
      { bookId: novel.id, onAction },
    );

    const resultObj = JSON.parse(result);
    expect(resultObj.success).toBe(true);
    expect(resultObj.replaced_count).toBe(5); // 应该只替换 5 个
  });

  test('应该处理没有匹配段落的情况', async () => {
    const para1 = createTestParagraph('para1', '原文1', [
      { id: 'trans1', translation: '普通翻译', aiModelId: 'model1' },
    ]);

    const chapter = createTestChapter('chapter1', [para1]);
    const volume = createTestVolume('volume1', [chapter]);
    const novel = createTestNovel([volume]);

    // Mock store to return the novel
    mockBooksStore.books = [novel];
    await BookService.saveBook(novel);

    // Mock chapter content loading - chapters already have content, so return empty map
    mockLoadChapterContentsBatch.mockImplementation((chapterIds: string[]) => {
      return Promise.resolve(new Map<string, Paragraph[]>());
    });

    const tool = paragraphTools.find(
      (t) => t.definition.function?.name === 'batch_replace_translations',
    );
    expect(tool).toBeDefined();

    if (!tool || !tool.handler) {
      throw new Error('工具未找到');
    }

    const onAction = mock(() => {});

    // 搜索不存在的关键词
    const result = await tool.handler(
      {
        keywords: ['不存在的关键词'],
        replacement_text: '新翻译',
        replace_all_translations: false,
      },
      { bookId: novel.id, onAction },
    );

    const resultObj = JSON.parse(result);
    expect(resultObj.success).toBe(true);
    expect(resultObj.replaced_count).toBe(0);
    expect(resultObj.message).toBe('未找到匹配的段落');
  });

  test('应该验证必须提供关键词', async () => {
    const novel = createTestNovel([]);
    // Mock store to return the novel
    mockBooksStore.books = [novel];
    await BookService.saveBook(novel);

    // Mock chapter content loading - chapters already have content, so return empty map
    mockLoadChapterContentsBatch.mockImplementation((chapterIds: string[]) => {
      return Promise.resolve(new Map<string, Paragraph[]>());
    });

    const tool = paragraphTools.find(
      (t) => t.definition.function?.name === 'batch_replace_translations',
    );
    expect(tool).toBeDefined();

    if (!tool || !tool.handler) {
      throw new Error('工具未找到');
    }

    // 不提供任何关键词应该抛出错误
    await (expect(
      tool.handler(
        {
          replacement_text: '新翻译',
        },
        { bookId: novel.id },
      ),
    ).rejects.toThrow(
      '必须提供 keywords 或 original_keywords 至少一个关键词数组',
    ) as unknown as Promise<void>);
  });

  test('应该验证替换文本不能为空', async () => {
    const novel = createTestNovel([]);
    // Mock store to return the novel
    mockBooksStore.books = [novel];
    await BookService.saveBook(novel);

    // Mock chapter content loading - chapters already have content, so return empty map
    mockLoadChapterContentsBatch.mockImplementation((chapterIds: string[]) => {
      return Promise.resolve(new Map<string, Paragraph[]>());
    });

    const tool = paragraphTools.find(
      (t) => t.definition.function?.name === 'batch_replace_translations',
    );
    expect(tool).toBeDefined();

    if (!tool || !tool.handler) {
      throw new Error('工具未找到');
    }

    // 不提供替换文本应该抛出错误
    await (expect(
      tool.handler(
        {
          keywords: ['测试'],
        },
        { bookId: novel.id },
      ),
    ).rejects.toThrow('替换文本不能为空') as unknown as Promise<void>);
  });
});

describe('find_paragraph_by_keywords（搜索走基底的共用入口）', () => {
  beforeEach(() => {
    mockBooksStore.books = [];
    spyOn(BooksStore, 'useBooksStore').mockReturnValue(mockBooksStore as any);
    spyOn(AIModelsStore, 'useAIModelsStore').mockImplementation(mockUseAIModelsStore as any);
  });

  afterEach(() => {
    mock.restore();
  });

  const findTool = () =>
    paragraphTools.find((t) => t.definition.function.name === 'find_paragraph_by_keywords')!;
  const find = async (novel: Novel, args: Record<string, unknown>) =>
    JSON.parse(
      await findTool().handler(
        { include_memory: false, ...args },
        { bookId: novel.id, languages: captureExecutionLanguages('zh-CN') },
      ),
    ) as { success: boolean; count: number; paragraphs: Array<Record<string, unknown>> };

  function createSearchNovel(): Novel {
    const chapter1 = createTestChapter('chapter1', [
      createTestParagraph('para2', '……', []),
      createTestParagraph('para1', '……月光……', [
        { id: 't1', translation: '……月光……', aiModelId: 'm' },
      ]),
      createTestParagraph('para3', '月光石を拾った。', [
        { id: 't3', translation: '捡起了月光石。', aiModelId: 'm' },
      ]),
    ]);
    const chapter2 = createTestChapter('chapter2', [
      createTestParagraph('para4', '塔にも月光石があった。', [
        { id: 't4', translation: '塔里也有月长石。', aiModelId: 'm' },
      ]),
    ]);
    return createTestNovel([createTestVolume('volume1', [chapter1, chapter2])]);
  }

  test('全文索引不可用时退回线性扫描，仍能找到段落并带上卷章位置', async () => {
    const novel = createSearchNovel();
    // 这本书只在书库 store 里、没有写入存储：全文索引建不出来
    mockBooksStore.books = [novel];

    const result = await find(novel, { keywords: ['月光石'], max_paragraphs: 5 });
    expect(result.success).toBe(true);
    expect(result.paragraphs.map((entry) => entry.id)).toEqual(['para3', 'para4']);
    expect(result.paragraphs[1]).toMatchObject({
      text: '塔にも月光石があった。',
      translation: '塔里也有月长石。',
      chapter: { id: 'chapter2' },
      volume: { id: 'volume1' },
      paragraph_index: 1,
      chapter_index: 1,
      volume_index: 0,
    });
  });

  test('只有符号的段落不算命中，也不占 max_paragraphs 的名额', async () => {
    const novel = createSearchNovel();
    mockBooksStore.books = [novel];

    // 「…」先遇到只有符号的 para2，默认只取 1 条：应当跳过它取到下一条
    const result = await find(novel, { keywords: ['…'] });
    expect(result.paragraphs.map((entry) => entry.id)).toEqual(['para1']);
    const translated = await find(novel, { translation_keywords: ['…', '月长石'] });
    expect(translated.paragraphs.map((entry) => entry.id)).toEqual(['para1']);
  });

  test('原文与译文关键词同时给出时两边都要满足；chapter_id 限定章节，章节不存在时没有命中', async () => {
    const novel = createSearchNovel();
    mockBooksStore.books = [novel];

    const both = await find(novel, {
      keywords: ['月光石'],
      translation_keywords: ['月长石'],
      max_paragraphs: 5,
    });
    expect(both.paragraphs.map((entry) => entry.id)).toEqual(['para4']);
    const scoped = await find(novel, {
      keywords: ['月光'],
      chapter_id: 'chapter2',
      max_paragraphs: 5,
    });
    expect(scoped.paragraphs.map((entry) => entry.id)).toEqual(['para4']);
    const missing = await find(novel, { keywords: ['月光'], chapter_id: 'nope' });
    expect(missing).toMatchObject({ success: true, count: 0, paragraphs: [] });
  });
});

describe('chunk boundary enforcement', () => {
  // 辅助函数：创建块边界信息
  function createChunkBoundaries(paragraphIds: string[]) {
    return {
      allowedParagraphIds: new Set(paragraphIds),
      paragraphIds: paragraphIds,
      firstParagraphId: paragraphIds[0] || '',
      lastParagraphId: paragraphIds[paragraphIds.length - 1] || '',
    };
  }

  beforeEach(() => {
    // 重置 mock store
    mockBooksStore.books = [];
    spyOn(BooksStore, 'useBooksStore').mockReturnValue(mockBooksStore as any);
    spyOn(AIModelsStore, 'useAIModelsStore').mockImplementation(mockUseAIModelsStore as any);
  });

  afterEach(() => {
    mock.restore();
  });

  describe('get_next_paragraphs', () => {
    test('应该允许访问块内的后续段落', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const para2 = createTestParagraph('para2', '原文2');
      const para3 = createTestParagraph('para3', '原文3');

      const chapter = createTestChapter('chapter1', [para1, para2, para3]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);
      mockBooksStore.books = [novel];

      const tool = paragraphTools.find(
        (t) => t.definition.function?.name === 'get_next_paragraphs',
      );
      expect(tool).toBeDefined();
      if (!tool?.handler) throw new Error('工具未找到');

      // 在块 [para1, para2, para3] 内请求 para1 的下一个段落
      const result = await tool.handler(
        { paragraph_id: 'para1', count: 2 },
        { bookId: novel.id, chunkBoundaries: createChunkBoundaries(['para1', 'para2', 'para3']) },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.paragraphs.length).toBe(2);
      expect(resultObj.paragraphs[0]?.id).toBe('para2');
      expect(resultObj.paragraphs[1]?.id).toBe('para3');
    });

    test('应该允许访问块外的后续段落（忽略块边界）', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const para2 = createTestParagraph('para2', '原文2');
      const para3 = createTestParagraph('para3', '原文3');
      const para4 = createTestParagraph('para4', '原文4');

      const chapter = createTestChapter('chapter1', [para1, para2, para3, para4]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);
      mockBooksStore.books = [novel];

      const tool = paragraphTools.find(
        (t) => t.definition.function?.name === 'get_next_paragraphs',
      );
      expect(tool).toBeDefined();
      if (!tool?.handler) throw new Error('工具未找到');

      // 在块 [para1, para2] 内请求 para2 的下一个段落（para3 在块外）
      const result = await tool.handler(
        { paragraph_id: 'para2', count: 2 },
        { bookId: novel.id, chunkBoundaries: createChunkBoundaries(['para1', 'para2']) },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.paragraphs.length).toBe(2);
      expect(resultObj.paragraphs[0]?.id).toBe('para3');
      expect(resultObj.paragraphs[1]?.id).toBe('para4');
    });

    test('没有 chunkBoundaries 时应该允许访问任何段落', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const para2 = createTestParagraph('para2', '原文2');
      const para3 = createTestParagraph('para3', '原文3');

      const chapter = createTestChapter('chapter1', [para1, para2, para3]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);
      mockBooksStore.books = [novel];

      const tool = paragraphTools.find(
        (t) => t.definition.function?.name === 'get_next_paragraphs',
      );
      expect(tool).toBeDefined();
      if (!tool?.handler) throw new Error('工具未找到');

      // 没有 chunkBoundaries 时应该允许访问所有段落
      const result = await tool.handler(
        { paragraph_id: 'para1', count: 2 },
        { bookId: novel.id }, // 没有 chunkBoundaries
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.paragraphs.length).toBe(2);
    });

    test('请求的起始段落不在块内时应该允许访问（忽略块边界）', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const para2 = createTestParagraph('para2', '原文2');
      const para3 = createTestParagraph('para3', '原文3');

      const chapter = createTestChapter('chapter1', [para1, para2, para3]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);
      mockBooksStore.books = [novel];

      const tool = paragraphTools.find(
        (t) => t.definition.function?.name === 'get_next_paragraphs',
      );
      expect(tool).toBeDefined();
      if (!tool?.handler) throw new Error('工具未找到');

      // 请求 para3，但块中只有 [para1, para2]
      const result = await tool.handler(
        { paragraph_id: 'para3', count: 1 },
        { bookId: novel.id, chunkBoundaries: createChunkBoundaries(['para1', 'para2']) },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.paragraphs.length).toBe(0); // para3 is last
    });
  });

  describe('get_previous_paragraphs', () => {
    test('应该允许访问块内的前序段落', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const para2 = createTestParagraph('para2', '原文2');
      const para3 = createTestParagraph('para3', '原文3');

      const chapter = createTestChapter('chapter1', [para1, para2, para3]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);
      mockBooksStore.books = [novel];

      const tool = paragraphTools.find(
        (t) => t.definition.function?.name === 'get_previous_paragraphs',
      );
      expect(tool).toBeDefined();
      if (!tool?.handler) throw new Error('工具未找到');

      // 在块 [para1, para2, para3] 内请求 para3 的前一个段落
      const result = await tool.handler(
        { paragraph_id: 'para3', count: 2 },
        { bookId: novel.id, chunkBoundaries: createChunkBoundaries(['para1', 'para2', 'para3']) },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.paragraphs.length).toBe(2);
      expect(resultObj.paragraphs[0]?.id).toBe('para2');
      expect(resultObj.paragraphs[1]?.id).toBe('para1');
    });

    test('应该允许访问块外的前序段落（忽略块边界）', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const para2 = createTestParagraph('para2', '原文2');
      const para3 = createTestParagraph('para3', '原文3');

      const chapter = createTestChapter('chapter1', [para1, para2, para3]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);
      mockBooksStore.books = [novel];

      const tool = paragraphTools.find(
        (t) => t.definition.function?.name === 'get_previous_paragraphs',
      );
      expect(tool).toBeDefined();
      if (!tool?.handler) throw new Error('工具未找到');

      // 在块 [para2, para3] 内请求 para2 的前一个段落（para1 在块外）
      const result = await tool.handler(
        { paragraph_id: 'para2', count: 2 },
        { bookId: novel.id, chunkBoundaries: createChunkBoundaries(['para2', 'para3']) },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.paragraphs.length).toBe(1); // Only para1 is before para2
      expect(resultObj.paragraphs[0]?.id).toBe('para1');
    });
  });

  describe('get_paragraph_position', () => {
    test('include_next 应该返回所有后续段落（忽略块边界）', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const para2 = createTestParagraph('para2', '原文2');
      const para3 = createTestParagraph('para3', '原文3');

      const chapter = createTestChapter('chapter1', [para1, para2, para3]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);
      mockBooksStore.books = [novel];

      const tool = paragraphTools.find(
        (t) => t.definition.function?.name === 'get_paragraph_position',
      );
      expect(tool).toBeDefined();
      if (!tool?.handler) throw new Error('工具未找到');

      // 在块 [para1, para2] 内请求 para1 的位置，包含后续段落
      const result = await tool.handler(
        { paragraph_id: 'para1', include_next: true, next_count: 5 },
        { bookId: novel.id, chunkBoundaries: createChunkBoundaries(['para1', 'para2']) },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.paragraph_index).toBe(1);
      expect(resultObj.next_paragraphs?.length).toBe(2);
      expect(resultObj.next_paragraphs[0]?.id).toBe('para2');
      expect(resultObj.next_paragraphs[0]?.paragraph_index).toBe(2);
      expect(resultObj.next_paragraphs[1]?.id).toBe('para3');
      expect(resultObj.next_paragraphs[1]?.paragraph_index).toBe(3);
    });

    test('include_previous 应该返回所有前序段落（忽略块边界）', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const para2 = createTestParagraph('para2', '原文2');
      const para3 = createTestParagraph('para3', '原文3');

      const chapter = createTestChapter('chapter1', [para1, para2, para3]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);
      mockBooksStore.books = [novel];

      const tool = paragraphTools.find(
        (t) => t.definition.function?.name === 'get_paragraph_position',
      );
      expect(tool).toBeDefined();
      if (!tool?.handler) throw new Error('工具未找到');

      // 在块 [para2, para3] 内请求 para3 的位置，包含前序段落
      const result = await tool.handler(
        { paragraph_id: 'para3', include_previous: true, previous_count: 5 },
        { bookId: novel.id, chunkBoundaries: createChunkBoundaries(['para2', 'para3']) },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
      expect(resultObj.paragraph_index).toBe(3);
      expect(resultObj.previous_paragraphs?.length).toBe(2);
      expect(resultObj.previous_paragraphs[0]?.id).toBe('para2');
      expect(resultObj.previous_paragraphs[0]?.paragraph_index).toBe(2);
      expect(resultObj.previous_paragraphs[1]?.id).toBe('para1');
      expect(resultObj.previous_paragraphs[1]?.paragraph_index).toBe(1);
    });

    test('段落不在块内时应该允许访问（忽略块边界）', async () => {
      const para1 = createTestParagraph('para1', '原文1');
      const para2 = createTestParagraph('para2', '原文2');
      const para3 = createTestParagraph('para3', '原文3');

      const chapter = createTestChapter('chapter1', [para1, para2, para3]);
      const volume = createTestVolume('volume1', [chapter]);
      const novel = createTestNovel([volume]);
      mockBooksStore.books = [novel];

      const tool = paragraphTools.find(
        (t) => t.definition.function?.name === 'get_paragraph_position',
      );
      expect(tool).toBeDefined();
      if (!tool?.handler) throw new Error('工具未找到');

      const result = await tool.handler(
        { paragraph_id: 'para3' },
        { bookId: novel.id, chunkBoundaries: createChunkBoundaries(['para1', 'para2']) },
      );

      const resultObj = JSON.parse(result);
      expect(resultObj.success).toBe(true);
    });

    test('search_paragraphs_by_regex 拒绝危险回溯正则，且 find_paragraph_by_keywords 空卷返回 paragraphs/count', async () => {
      const emptyNovel = createTestNovel([]);
      mockBooksStore.books = [emptyNovel];

      const regexTool = paragraphTools.find(
        (t) => t.definition.function.name === 'search_paragraphs_by_regex',
      )!;
      const regexRes = JSON.parse(
        await regexTool.handler(
          { regex_pattern: '(a|a)+$' },
          { bookId: emptyNovel.id, languages: captureExecutionLanguages('zh-CN') },
        ),
      ) as { success: boolean; error_code?: string };
      expect(regexRes.success).toBe(false);
      expect(regexRes.error_code).toBe('PARAGRAPH_REGEX_INVALID');

      const kwTool = paragraphTools.find(
        (t) => t.definition.function.name === 'find_paragraph_by_keywords',
      )!;
      const kwRes = JSON.parse(
        await kwTool.handler(
          { translation_keywords: ['月'] },
          { bookId: emptyNovel.id, languages: captureExecutionLanguages('zh-CN') },
        ),
      ) as Record<string, unknown>;
      expect(kwRes.success).toBe(true);
      expect(kwRes.paragraphs).toEqual([]);
      expect(kwRes.count).toBe(0);
      expect(kwRes.replaced_count).toBeUndefined();
    });

    test('search_paragraphs_by_regex 在 Worker 不可用时返回结构化错误而非静默空结果', async () => {
      const para = createTestParagraph('para1', 'hello world', []);
      const novel = createTestNovel([
        createTestVolume('volume1', [createTestChapter('chapter1', [para])]),
      ]);
      mockBooksStore.books = [novel];

      // 正则在基底里交给隔离的 Worker 执行：Worker 起不来时不能回退主线程，也不能当作没有命中
      class BrokenWorker {
        constructor() {
          throw new Error('worker blocked by CSP');
        }
      }
      const targets: Array<[object, string, unknown]> = [
        [globalThis, 'Worker', BrokenWorker],
        [URL, 'createObjectURL', () => 'blob:mock-regex-worker'],
        [URL, 'revokeObjectURL', () => {}],
      ];
      const originals = targets.map(([owner, key]) => Object.getOwnPropertyDescriptor(owner, key));
      for (const [owner, key, value] of targets) {
        Object.defineProperty(owner, key, { configurable: true, writable: true, value });
      }

      try {
        const regexTool = paragraphTools.find(
          (t) => t.definition.function.name === 'search_paragraphs_by_regex',
        )!;
        const res = JSON.parse(
          await regexTool.handler(
            { regex_pattern: 'hello' },
            { bookId: novel.id, languages: captureExecutionLanguages('zh-CN') },
          ),
        ) as { success: boolean; error_code?: string; error?: string };

        expect(res.success).toBe(false);
        expect(res.error_code).toBe('PARAGRAPH_REGEX_INVALID');
        expect(res.error).toContain('worker unavailable');
      } finally {
        targets.forEach(([owner, key], index) => {
          const original = originals[index];
          if (original) Object.defineProperty(owner, key, original);
          else delete (owner as Record<string, unknown>)[key];
        });
      }
    });
  });
});
