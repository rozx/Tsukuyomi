import { describe, expect, it } from 'vitest';
import type { Chapter, Novel, Volume } from 'src/models/novel';
import { listChapterRefs } from 'src/services/agent-base/chapters/chapter-progress';
import { listChaptersBefore } from 'src/services/agent-base/chunk/chunk-context';
import { findChapterInBook } from 'src/services/agent-base/library/book-access';
import { ChapterService } from 'src/services/chapter-service';
import {
  findChapterById,
  indexBookChapters,
  indexLoadedChapters,
  listBookChapters,
  walkBookChapters,
} from 'src/utils/book-chapters';

/**
 * 「按卷章顺序走一遍书里的章节」的各个写法在边界上的表现：没有卷、空卷、卷里没有章节数组、
 * 旧数据里空的卷或章节项、重复的章节 ID、找不到的 ID。
 */

const chapter = (id: string, content?: Chapter['content']): Chapter => ({
  id,
  title: { original: id, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
  ...(content === undefined ? {} : { content }),
  createdAt: new Date(0),
  lastEdited: new Date(0),
});

const volume = (id: string, chapters?: Chapter[]): Volume => ({
  id,
  title: { original: id, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
  ...(chapters ? { chapters } : {}),
});

const book = (volumes: Novel['volumes']): Novel => ({
  id: 'book',
  title: '书',
  createdAt: new Date(0),
  lastEdited: new Date(0),
  ...(volumes ? { volumes } : {}),
});

const ids = (chapters: readonly Chapter[]) => chapters.map((entry) => entry.id);

const a = chapter('a');
const b = chapter('b');
const c = chapter('c');
const d = chapter('d');
/** 三卷：两章、没有章节数组、空卷之后再两章 */
const plain = book([volume('v1', [a, b]), volume('v2'), volume('v3', []), volume('v4', [c, d])]);

/** 旧数据：卷数组里有空项，章节数组里有空项 */
const brokenVolumes = [
  volume('v1', [null as unknown as Chapter, a]),
  null as unknown as Volume,
  volume('v3', [b, undefined as unknown as Chapter, c]),
];
const broken = book(brokenVolumes);

/** 同一个 ID 出现两次（各在一卷） */
const first = chapter('dup', []);
const second = chapter('dup');
const duplicated = book([volume('v1', [a, first]), volume('v2', [second, b])]);

describe('walkBookChapters', () => {
  it('按卷章顺序逐章给出章节、所在的卷与两个下标', () => {
    expect([...walkBookChapters(plain)]).toEqual([
      { chapter: a, volume: plain.volumes![0], volumeIndex: 0, chapterIndex: 0 },
      { chapter: b, volume: plain.volumes![0], volumeIndex: 0, chapterIndex: 1 },
      { chapter: c, volume: plain.volumes![3], volumeIndex: 3, chapterIndex: 0 },
      { chapter: d, volume: plain.volumes![3], volumeIndex: 3, chapterIndex: 1 },
    ]);
  });

  it('没有书、没有卷、只有空卷时什么都不给', () => {
    expect([...walkBookChapters(null)]).toEqual([]);
    expect([...walkBookChapters(undefined)]).toEqual([]);
    expect([...walkBookChapters(book(undefined))]).toEqual([]);
    expect([...walkBookChapters({ volumes: [volume('v1'), volume('v2', [])] })]).toEqual([]);
  });

  it('空的卷与章节项跳过，下标仍是数组里原本的位置；重复的 ID 都给出', () => {
    expect(
      Array.from(walkBookChapters(broken), (position) => [
        position.chapter.id,
        position.volumeIndex,
        position.chapterIndex,
      ]),
    ).toEqual([
      ['a', 0, 1],
      ['b', 2, 0],
      ['c', 2, 2],
    ]);
    expect(Array.from(walkBookChapters(duplicated), (position) => position.chapter)).toEqual([
      a,
      first,
      second,
      b,
    ]);
  });

  it('可以中途停下：找到要的就不再往后走', () => {
    const visited: string[] = [];
    for (const { chapter } of walkBookChapters(plain)) {
      visited.push(chapter.id);
      if (chapter.id === 'b') break;
    }
    expect(visited).toEqual(['a', 'b']);
  });
});

describe('findChapterById（ChapterService.findChapterById 是同一个函数）', () => {
  it('找到时带回章节、所在的卷与两个下标', () => {
    expect(ChapterService.findChapterById).toBe(findChapterById);
    expect(findChapterById(plain, 'c')).toEqual({
      chapter: c,
      volume: plain.volumes![3],
      volumeIndex: 3,
      chapterIndex: 0,
    });
    expect(findChapterById(plain, 'b')?.chapterIndex).toBe(1);
  });

  it('没有书、没有卷、空 ID、找不到：null', () => {
    expect(findChapterById(null, 'a')).toBeNull();
    expect(findChapterById(undefined, 'a')).toBeNull();
    expect(findChapterById(book(undefined), 'a')).toBeNull();
    expect(findChapterById(book([]), 'a')).toBeNull();
    expect(findChapterById(plain, '')).toBeNull();
    expect(findChapterById(plain, 'missing')).toBeNull();
  });

  it('空的卷与章节项跳过，下标仍是数组里原本的位置', () => {
    expect(findChapterById(broken, 'a')).toMatchObject({ volumeIndex: 0, chapterIndex: 1 });
    expect(findChapterById(broken, 'c')).toMatchObject({ volumeIndex: 2, chapterIndex: 2 });
    expect(findChapterById(broken, 'missing')).toBeNull();
  });

  it('ID 重复时取按卷章顺序的第一个', () => {
    const found = findChapterById(duplicated, 'dup');
    expect(found?.chapter).toBe(first);
    expect(found).toMatchObject({ volumeIndex: 0, chapterIndex: 1 });
  });
});

describe('findChapterInBook', () => {
  it('跨卷按 ID 找章节；没有卷、空卷、找不到时为 null', () => {
    expect(findChapterInBook(plain, 'd')).toBe(d);
    expect(findChapterInBook(plain, 'missing')).toBeNull();
    expect(findChapterInBook(book(undefined), 'a')).toBeNull();
    expect(findChapterInBook(book([volume('v1'), volume('v2', [])]), 'a')).toBeNull();
  });

  it('ID 重复时取按卷章顺序的第一个', () => {
    expect(findChapterInBook(duplicated, 'dup')).toBe(first);
  });

  it('空的卷与章节项跳过', () => {
    expect(findChapterInBook(broken, 'c')).toBe(c);
    expect(findChapterInBook(broken, 'missing')).toBeNull();
  });
});

describe('listBookChapters', () => {
  it('按卷章顺序列出；没有卷、没有章节时为空', () => {
    expect(ids(listBookChapters(plain))).toEqual(['a', 'b', 'c', 'd']);
    expect(listBookChapters(book(undefined))).toEqual([]);
    expect(listBookChapters(book([volume('v1'), volume('v2', [])]))).toEqual([]);
  });

  it('空的卷与章节项跳过；重复的 ID 都列出', () => {
    expect(ids(listBookChapters(broken))).toEqual(['a', 'b', 'c']);
    expect(listBookChapters(duplicated)).toEqual([a, first, second, b]);
  });
});

describe('listChaptersBefore', () => {
  it('指定章节之前的全部章节，跨卷；第一章、找不到、没有卷时为空', () => {
    expect(ids(listChaptersBefore(plain, 'd'))).toEqual(['a', 'b', 'c']);
    expect(listChaptersBefore(plain, 'a')).toEqual([]);
    expect(listChaptersBefore(plain, 'missing')).toEqual([]);
    expect(listChaptersBefore(book(undefined), 'a')).toEqual([]);
  });

  it('ID 重复时截到第一次出现之前', () => {
    expect(ids(listChaptersBefore(duplicated, 'dup'))).toEqual(['a']);
    expect(ids(listChaptersBefore(duplicated, 'b'))).toEqual(['a', 'dup', 'dup']);
  });

  it('空的卷与章节项跳过', () => {
    expect(ids(listChaptersBefore(broken, 'c'))).toEqual(['a', 'b']);
  });
});

describe('listChapterRefs', () => {
  it('按卷章顺序列出章节与所在卷的 ID；没有卷、没有章节时为空', () => {
    expect(listChapterRefs(plain.volumes!)).toEqual([
      { chapter: a, volumeId: 'v1' },
      { chapter: b, volumeId: 'v1' },
      { chapter: c, volumeId: 'v4' },
      { chapter: d, volumeId: 'v4' },
    ]);
    expect(listChapterRefs([])).toEqual([]);
    expect(listChapterRefs([volume('v1'), volume('v2', [])])).toEqual([]);
  });

  it('重复的 ID 都列出，各带自己的卷', () => {
    expect(listChapterRefs(duplicated.volumes!).map((ref) => ref.volumeId)).toEqual([
      'v1',
      'v1',
      'v2',
      'v2',
    ]);
  });

  it('空的卷与章节项跳过', () => {
    expect(listChapterRefs(brokenVolumes)).toEqual([
      { chapter: a, volumeId: 'v1' },
      { chapter: b, volumeId: 'v3' },
      { chapter: c, volumeId: 'v3' },
    ]);
  });
});

describe('indexBookChapters / indexLoadedChapters', () => {
  it('按 ID 索引，顺序是卷章顺序；没有书、没有卷时为空', () => {
    expect([...indexBookChapters(plain).keys()]).toEqual(['a', 'b', 'c', 'd']);
    expect(indexBookChapters(undefined).size).toBe(0);
    expect(indexBookChapters(book(undefined)).size).toBe(0);
    expect(indexBookChapters(book([volume('v1'), volume('v2', [])])).size).toBe(0);
  });

  it('ID 重复时留下后面的那个（与按 ID 查找取第一个不同），位置仍是第一次出现处', () => {
    const index = indexBookChapters(duplicated);
    expect([...index.keys()]).toEqual(['a', 'dup', 'b']);
    expect(index.get('dup')).toBe(second);
  });

  it('正文已在内存里的章节：重复的 ID 先去重再看有没有正文', () => {
    const loaded = chapter('x', []);
    const lazy = chapter('y');
    expect([...indexLoadedChapters(book([volume('v1', [loaded, lazy])])).keys()]).toEqual(['x']);
    // 留下的是后面那个没有正文的，所以整个 ID 不算已载入
    expect(indexLoadedChapters(duplicated).has('dup')).toBe(false);
    expect(indexLoadedChapters(undefined).size).toBe(0);
  });

  it('空的卷与章节项跳过', () => {
    expect([...indexBookChapters(broken).keys()]).toEqual(['a', 'b', 'c']);
  });
});
