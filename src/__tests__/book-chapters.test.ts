import { describe, expect, it } from 'vitest';
import type { Chapter, Novel } from 'src/models/novel';
import { indexBookChapters, indexLoadedChapters } from 'src/utils/book-chapters';

const chapter = (id: string, content?: Chapter['content']): Chapter => ({
  id,
  title: { original: id, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
  ...(content === undefined ? {} : { content }),
  createdAt: new Date(0),
  lastEdited: new Date(0),
});

const book = (volumes: Novel['volumes']): Novel => ({
  id: 'book',
  title: '书',
  createdAt: new Date(0),
  lastEdited: new Date(0),
  ...(volumes ? { volumes } : {}),
});

describe('按 ID 索引书里的章节', () => {
  const loaded = chapter('c1', [
    { id: 'p', text: '正文', selectedTranslationId: '', translations: [] },
  ]);
  const empty = chapter('c2', []);
  const lazy = chapter('c3');
  const novel = book([
    { id: 'v1', title: '一', chapters: [loaded, lazy] },
    { id: 'v2', title: '二', chapters: [empty] },
    { id: 'v3', title: '三' },
  ]);

  it('全部章节：跨卷按 ID 索引，没有卷或章节时为空', () => {
    expect([...indexBookChapters(novel).keys()]).toEqual(['c1', 'c3', 'c2']);
    expect(indexBookChapters(book(undefined)).size).toBe(0);
    expect(indexBookChapters(undefined).size).toBe(0);
  });

  it('只要正文已在内存里的章节：空正文也算已载入，没载入的不在其中', () => {
    const index = indexLoadedChapters(novel);
    expect([...index.keys()]).toEqual(['c1', 'c2']);
    expect(index.get('c1')).toBe(loaded);
    expect(indexLoadedChapters(undefined).size).toBe(0);
  });
});
