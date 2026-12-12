import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import { bookTools } from 'src/services/ai/tools/book-tools';
import type { ToolContext } from 'src/services/ai/tools/types';
import { createAgentMcpKernel } from 'src/services/agent-mcp/kernel';
import { agentMcpLibraryTools } from 'src/services/agent-mcp/tools/library';
import { ChapterEmbeddingService } from 'src/services/chapter-embedding-service';
import { EmbeddingService } from 'src/services/embedding-service';
import { useBooksStore } from 'src/stores/books';
import { useSettingsStore } from 'src/stores/settings';

/**
 * 站内的书籍 / 章节工具与外部 Agent 的同名工具共用基底（agent-base/library/book-info、
 * chapter-progress、chapter-search）之后，两边对同一本书给出同样的进度、同样规范化的
 * 书籍信息，按语义找章节时条数上限也一致。
 */

const now = new Date(0);
const BOOK_ID = 'shared-base-book';

function paragraph(id: string, text: string, translation?: string): Paragraph {
  return translation === undefined
    ? { id, text, selectedTranslationId: '', translations: [] }
    : {
        id,
        text,
        selectedTranslationId: `tr-${id}`,
        translations: [{ id: `tr-${id}`, translation, aiModelId: 'm', language: 'zh-CN' }],
      };
}

function chapter(id: string, content: Paragraph[]): Chapter {
  return {
    id,
    title: { original: id, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
    content,
    contentLoaded: true,
    createdAt: now,
    lastEdited: now,
  };
}

function testBook(): Novel {
  return {
    id: BOOK_ID,
    title: '星之旅人',
    author: '旧作者',
    tags: ['旧标签'],
    targetLanguage: 'zh-CN',
    createdAt: now,
    lastEdited: now,
    volumes: [
      {
        id: 'v1',
        title: { original: '第一卷', translation: { id: 't-v1', translation: '', aiModelId: '' } },
        chapters: [
          chapter('c1', [
            paragraph('p0', '第一段', '译一'),
            paragraph('p1', ''),
            // 空段落带着译文：不算已译
            paragraph('p2', '   ', '多余的译文'),
            paragraph('p3', '第二段'),
            paragraph('p4', '第三段', '译三'),
          ]),
          chapter('c2', [paragraph('q0', '下一章', '译')]),
        ],
      },
    ],
  };
}

const tool = (name: string) => bookTools.find((t) => t.definition.function.name === name)!;
const context = { bookId: BOOK_ID } as ToolContext;

describe('站内书籍工具 · 与外部 Agent 共用基底', () => {
  beforeEach(async () => {
    await useSettingsStore().loadSettings();
    await useBooksStore().loadBooks();
    await useBooksStore().addBook(testBook());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('get_chapter_info 的进度与外部 Agent 的 get_book 一致：空段落不计', async () => {
    const info = JSON.parse(
      await tool('get_chapter_info').handler({ chapter_id: 'c1', include_memory: false }, context),
    );
    // paragraphCount 仍是全部段落数（分页按它算）；进度看 translatableCount / translatedCount
    expect(info.chapter).toMatchObject({
      paragraphCount: 5,
      translatableCount: 3,
      translatedCount: 2,
    });
    expect(info.chapter.pagination).toMatchObject({ returned: 5, hasMore: false });

    const kernel = createAgentMcpKernel({ tools: agentMcpLibraryTools });
    const book = (
      await kernel.callTool('get_book', { book_id: BOOK_ID }, { channel: 'desktop-mcp' })
    ).data as { volumes: Array<{ chapters: Array<Record<string, unknown>> }> };
    expect(book.volumes[0]!.chapters[0]).toMatchObject({
      id: 'c1',
      paragraph_count: info.chapter.translatableCount,
      translated_count: info.chapter.translatedCount,
    });
  });

  it('get_previous_chapter 用同一个进度定义', async () => {
    const previous = JSON.parse(
      await tool('get_previous_chapter').handler(
        { chapter_id: 'c2', include_memory: false },
        context,
      ),
    );
    expect(previous.chapter).toMatchObject({
      id: 'c1',
      paragraphCount: 5,
      translatableCount: 3,
      translatedCount: 2,
    });
  });

  it('update_book_info 与外部 Agent 的 update_book 一样规范化：去首尾空白、空项与重复项', async () => {
    const actions: Array<{ data: unknown; previousData?: unknown }> = [];
    const result = JSON.parse(
      await tool('update_book_info').handler(
        {
          author: ' 新作者 ',
          tags: ['奇幻', ' 冒险 ', '', '奇幻'],
          alternate_titles: ['Star Traveler', 'Star Traveler '],
        },
        { ...context, onAction: (action) => actions.push(action) } as ToolContext,
      ),
    );
    expect(result.success).toBe(true);
    expect(result.updated_fields).toEqual({
      tags: { old: ['旧标签'], new: ['奇幻', '冒险'] },
      author: { old: '旧作者', new: '新作者' },
      alternate_titles: { old: [], new: ['Star Traveler'] },
    });
    expect(useBooksStore().getBookById(BOOK_ID)).toMatchObject({
      author: '新作者',
      tags: ['奇幻', '冒险'],
      alternateTitles: ['Star Traveler'],
    });
    // 操作记录带规范化后的值与改之前的快照（供撤销）
    expect(actions).toHaveLength(1);
    expect(actions[0]!.data).toMatchObject({
      tool_name: 'update_book_info',
      author: '新作者',
      tags: ['奇幻', '冒险'],
      alternate_titles: ['Star Traveler'],
    });
    expect(actions[0]!.previousData).toEqual({ author: '旧作者', tags: ['旧标签'] });
  });

  it('update_book_info：类型不对的字段不写入，等同没有给出', async () => {
    const result = JSON.parse(
      await tool('update_book_info').handler({ tags: '奇幻' } as never, context),
    );
    expect(result.success).toBe(false);
    expect(useBooksStore().getBookById(BOOK_ID)?.tags).toEqual(['旧标签']);
  });

  it('query_chapter 的条数与外部 Agent 的 search_chapters 一样限制在 1 到 20', async () => {
    useSettingsStore().settings.enableLocalEmbedding = true;
    vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
    const query = vi.spyOn(ChapterEmbeddingService, 'queryChapters').mockResolvedValue([]);

    const response = JSON.parse(
      await tool('query_chapter').handler(
        { query: '月光石', limit: 500, subqueries: ['piedra lunar'], rerank: false },
        context,
      ),
    );
    expect(response.diagnostics).toMatchObject({ fallbackReason: 'empty', rerankerApplied: false });
    expect(query).toHaveBeenLastCalledWith(
      BOOK_ID,
      '月光石',
      20,
      'zh-CN',
      expect.objectContaining({
        report: expect.any(Function),
        subqueries: ['piedra lunar'],
        rerank: false,
      }),
    );
    await tool('query_chapter').handler(
      { query: '月光石', limit: 0, contrast: '反向事件' },
      context,
    );
    expect(query).toHaveBeenLastCalledWith(
      BOOK_ID,
      '月光石',
      1,
      'zh-CN',
      expect.objectContaining({ report: expect.any(Function), contrast: '反向事件' }),
    );
  });

  it('外部 Agent 的 create_book 也去掉重复的标签', async () => {
    const kernel = createAgentMcpKernel({ tools: agentMcpLibraryTools });
    const created = await kernel.callTool(
      'create_book',
      { title: '新书', tags: ['奇幻', ' 奇幻 ', '', '冒险'] },
      { channel: 'desktop-mcp' },
    );
    const bookId = (created.data as { book_id: string }).book_id;
    expect(useBooksStore().getBookById(bookId)?.tags).toEqual(['奇幻', '冒险']);
  });
});
