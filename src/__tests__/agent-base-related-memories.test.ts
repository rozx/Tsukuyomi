import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Memory } from 'src/models/memory';
import type { Chapter } from 'src/models/novel';
import {
  findBookRelatedMemories,
  findChapterRelatedMemories,
  findParagraphRelatedMemories,
  paragraphMemoryKeywords,
} from 'src/services/agent-base/worldbuilding/related-memories';
import { MemoryService } from 'src/services/memory-service';

/**
 * 读一本书、一章、一个段落时顺带给出的相关记忆：拿什么去找只在基底定义一次。
 * 站内工具（get_book_info、get_chapter_info、get_previous_chapter / get_next_chapter、
 * get_paragraph_info、get_translation_history、get_previous_paragraphs / get_next_paragraphs）
 * 只决定带不带、带几条。
 */

const BOOK_ID = 'book-related';
const now = new Date(0);

const memory = (id: string): Memory => ({
  id,
  bookId: BOOK_ID,
  content: `content-${id}`,
  summary: `summary-${id}`,
  createdAt: 1,
  lastAccessedAt: 1,
});

function chapter(title: Chapter['title']): Chapter {
  return { id: 'c1', title, createdAt: now, lastEdited: now };
}

describe('基底 · 读取时顺带给出的相关记忆', () => {
  let search: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    search = vi
      .spyOn(MemoryService, 'searchMemories')
      .mockResolvedValue([memory('m1'), memory('m2'), memory('m3')]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('段落的关键词', () => {
    it('取开头 20 个字，按空白与句读分开，最多三段', () => {
      expect(paragraphMemoryKeywords('勇者は剣を抜いた。魔王は笑った、そして')).toEqual([
        '勇者は剣を抜いた',
        '魔王は笑った',
        'そして',
      ]);
      expect(paragraphMemoryKeywords('一、二、三、四、五')).toEqual(['一', '二', '三']);
    });

    it('没有分隔时整段开头就是一个关键词；超过 20 个字的部分不要', () => {
      expect(paragraphMemoryKeywords('あ'.repeat(30))).toEqual(['あ'.repeat(20)]);
    });

    it('按字（码点与其组合符）截取，不切断代理对与组合符', () => {
      expect(paragraphMemoryKeywords(`${'a'.repeat(19)}𠀀 rest`)).toEqual([`${'a'.repeat(19)}𠀀`]);
      expect(paragraphMemoryKeywords(`${'a'.repeat(19)}é rest`)).toEqual([`${'a'.repeat(19)}é`]);
    });

    it('空段落、只有空白或句读的段落没有关键词', () => {
      expect(paragraphMemoryKeywords('')).toEqual([]);
      expect(paragraphMemoryKeywords('   ')).toEqual([]);
      expect(paragraphMemoryKeywords('。。、！')).toEqual([]);
    });
  });

  it('段落：用开头的关键词去找，只带回 ID 与摘要，不超过条数', async () => {
    const found = await findParagraphRelatedMemories(
      BOOK_ID,
      '勇者は剣を抜いた。魔王は',
      'zh-TW',
      2,
    );
    expect(found).toEqual([
      { id: 'm1', summary: 'summary-m1' },
      { id: 'm2', summary: 'summary-m2' },
    ]);
    expect(search).toHaveBeenCalledWith(BOOK_ID, '勇者は剣を抜いた 魔王は', 'zh-TW', {
      rerank: false,
    });
  });

  it('段落：没有关键词或没有段落文字时不搜索', async () => {
    expect(await findParagraphRelatedMemories(BOOK_ID, '。。。', 'zh-CN', 5)).toEqual([]);
    expect(await findParagraphRelatedMemories(BOOK_ID, undefined, 'zh-CN', 5)).toEqual([]);
    expect(search).not.toHaveBeenCalled();
  });

  it('章节：用标题的原文去找；旧数据里的字符串标题同样', async () => {
    await findChapterRelatedMemories(
      BOOK_ID,
      chapter({
        original: '第1話 旅立ち',
        translation: { id: 't', translation: '', aiModelId: '' },
      }),
      'zh-CN',
      5,
    );
    expect(search).toHaveBeenLastCalledWith(BOOK_ID, '第1話 旅立ち', 'zh-CN', { rerank: false });
    await findChapterRelatedMemories(BOOK_ID, chapter('序章'), 'zh-CN', 5);
    expect(search).toHaveBeenLastCalledWith(BOOK_ID, '序章', 'zh-CN', { rerank: false });
  });

  it('章节：标题为空时不搜索', async () => {
    expect(await findChapterRelatedMemories(BOOK_ID, chapter(''), 'zh-CN', 5)).toEqual([]);
    expect(search).not.toHaveBeenCalled();
  });

  it('书：用书名与作者去找；都没有时不搜索', async () => {
    const found = await findBookRelatedMemories(
      { id: BOOK_ID, title: '月光之城', author: '作者甲' },
      'zh-CN',
      1,
    );
    expect(found).toEqual([{ id: 'm1', summary: 'summary-m1' }]);
    expect(search).toHaveBeenLastCalledWith(BOOK_ID, '月光之城 作者甲', 'zh-CN', { rerank: false });

    await findBookRelatedMemories({ id: BOOK_ID, title: '月光之城' }, 'zh-CN', 5);
    expect(search).toHaveBeenLastCalledWith(BOOK_ID, '月光之城', 'zh-CN', { rerank: false });

    search.mockClear();
    expect(await findBookRelatedMemories({ id: BOOK_ID, title: '' }, 'zh-CN', 5)).toEqual([]);
    expect(search).not.toHaveBeenCalled();
  });
});
