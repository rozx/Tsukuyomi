import { afterEach, describe, expect, it } from 'vitest';
import './setup';
import { deleteDB, openDB } from 'idb';
import { __resetDbPromiseForTesting, getDB, type SyncBookScan } from '../utils/indexed-db';
import {
  bookScanFingerprint,
  buildBookScans,
  invalidateBookScans,
  planBookScan,
  readBookScans,
  writeBookScans,
} from '../services/sync-book-scan';
import { SyncType, type SyncConfig } from '../models/sync';
import type { Novel } from '../models/novel';

const time = new Date('2026-01-01T00:00:00Z');
const novel = (id: string, title = id): Novel => ({
  id,
  title,
  createdAt: time,
  lastEdited: time,
  volumes: [
    {
      id: `${id}-v`,
      title: '卷',
      chapters: [{ id: `${id}-c`, title: '章', createdAt: time, lastEdited: time }],
    },
  ],
});
const config = (overrides: Partial<SyncConfig> = {}): SyncConfig => ({
  enabled: true,
  lastSyncTime: 0,
  syncInterval: 300000,
  syncType: SyncType.Gist,
  syncParams: { gistId: 'gist' },
  secret: '',
  apiEndpoint: '',
  ...overrides,
});
const state = (revisions: Record<string, number> = { a: 1, b: 1 }) => ({
  actorId: 'actor',
  bookRevisions: revisions,
  inlineChapterIds: new Set<string>(),
});
const scan = (
  bookId: string,
  fingerprint: string,
  hashes: Record<string, string>,
): SyncBookScan => ({
  bookId,
  version: 1,
  fingerprint,
  entries: Object.fromEntries(
    Object.entries(hashes).map(([key, hash]) => [key, { hash, lastEdited: time.toISOString() }]),
  ),
  recordedAt: 0,
});

afterEach(async () => {
  await __resetDbPromiseForTesting();
});

describe('扫描记录存储', () => {
  it('从 v16 升级时新建仓库，不动已有数据', async () => {
    await __resetDbPromiseForTesting();
    await deleteDB('tsukuyomi');
    const old = await openDB('tsukuyomi', 16, {
      upgrade(db) {
        db.createObjectStore('books', { keyPath: 'id' });
        db.createObjectStore('book-revisions', { keyPath: 'bookId' });
      },
    });
    await old.put('books', { id: 'old', title: '旧书' });
    await old.put('book-revisions', { bookId: 'old', revision: 7 });
    old.close();

    const db = await getDB();

    expect(db.version).toBeGreaterThanOrEqual(17);
    expect((await db.get('books', 'old')) as unknown).toEqual({ id: 'old', title: '旧书' });
    expect(await db.get('book-revisions', 'old')).toEqual({ bookId: 'old', revision: 7 });
    expect(await db.count('sync-book-scans')).toBe(0);
  });

  it('写入时覆盖同一本书的旧记录，并清掉书库里已经没有的书的记录', async () => {
    await writeBookScans(
      [scan('a', 'f1', { 'novel:a': 'h1' }), scan('gone', 'f', {})],
      ['a', 'gone'],
    );
    await writeBookScans([scan('a', 'f2', { 'novel:a': 'h2' })], ['a', 'b']);

    const scans = await readBookScans();
    expect([...scans.keys()]).toEqual(['a']);
    expect(scans.get('a')!.fingerprint).toBe('f2');
  });

  it('不在本轮扫描里的书保留原记录', async () => {
    await writeBookScans([scan('a', 'fa', {}), scan('b', 'fb', {})], ['a', 'b']);
    await writeBookScans([scan('a', 'fa2', {})], ['a', 'b']);

    const scans = await readBookScans();
    expect(scans.get('a')!.fingerprint).toBe('fa2');
    expect(scans.get('b')!.fingerprint).toBe('fb');
  });

  it('可以作废指定的书，也可以全部作废；作废不存在的记录不报错', async () => {
    await writeBookScans([scan('a', 'fa', {}), scan('b', 'fb', {})], ['a', 'b']);
    await invalidateBookScans(['a', 'a', 'missing']);
    expect([...(await readBookScans()).keys()]).toEqual(['b']);
    await invalidateBookScans([]);
    expect([...(await readBookScans()).keys()]).toEqual(['b']);
    await invalidateBookScans();
    expect((await readBookScans()).size).toBe(0);
  });
});

describe('一本书的本地状态指纹', () => {
  it('同样的状态得到同样的指纹', async () => {
    expect(await bookScanFingerprint(novel('a'), config(), state())).toBe(
      await bookScanFingerprint(novel('a'), config(), state()),
    );
  });

  for (const [label, other] of [
    ['修改序号', () => bookScanFingerprint(novel('a'), config(), state({ a: 2 }))],
    ['元数据', () => bookScanFingerprint(novel('a', '新标题'), config(), state())],
    [
      '内联正文',
      () => {
        const book = novel('a');
        book.volumes![0]!.chapters![0]!.content = [
          { id: 'p', text: '正文', translations: [], selectedTranslationId: '' },
        ];
        return bookScanFingerprint(book, config(), {
          ...state(),
          inlineChapterIds: new Set(['a-c']),
        });
      },
    ],
    [
      '这本书的记忆删除记录',
      () =>
        bookScanFingerprint(
          novel('a'),
          config({ deletedMemoryIds: [{ id: 'm', bookId: 'a', deletedAt: 5 }] }),
          state(),
        ),
    ],
    [
      '同步目标',
      () => bookScanFingerprint(novel('a'), config({ syncParams: { gistId: 'x' } }), state()),
    ],
    [
      '本机身份',
      () => bookScanFingerprint(novel('a'), config(), { ...state(), actorId: '另一个' }),
    ],
  ] as const) {
    it(`${label}变了，指纹就变`, async () => {
      expect(await other()).not.toBe(await bookScanFingerprint(novel('a'), config(), state()));
    });
  }

  it('别的书的记忆删除记录、未加载章节的懒加载标记不影响指纹', async () => {
    const base = await bookScanFingerprint(novel('a'), config(), state());
    const lazy = novel('a');
    lazy.volumes![0]!.chapters![0]!.contentLoaded = false;
    expect(
      await bookScanFingerprint(
        lazy,
        config({ deletedMemoryIds: [{ id: 'm', bookId: 'b', deletedAt: 5 }] }),
        state(),
      ),
    ).toBe(base);
  });

  it('记忆删除记录的先后顺序不影响指纹', async () => {
    const first = { id: 'm1', bookId: 'a', deletedAt: 5 };
    const second = { id: 'm2', bookId: 'a', deletedAt: 6 };
    expect(
      await bookScanFingerprint(novel('a'), config({ deletedMemoryIds: [first, second] }), state()),
    ).toBe(
      await bookScanFingerprint(novel('a'), config({ deletedMemoryIds: [second, first] }), state()),
    );
  });

  it('读不到修改序号的书没有指纹', async () => {
    expect(await bookScanFingerprint(novel('new'), config(), state())).toBeUndefined();
  });
});

describe('决定哪些书沿用上次的扫描结果', () => {
  const hashes = { 'novel:a': 'h1', 'chapters:a:3': 'h2', 'memories:a': 'h3' };
  const plan = (overrides: Partial<Parameters<typeof planBookScan>[0]> = {}) =>
    planBookScan({
      novels: [novel('a')],
      fingerprints: new Map([['a', 'f']]),
      scans: new Map([['a', scan('a', 'f', hashes)]]),
      knownHashes: { ...hashes, settings: 's' },
      ...overrides,
    });

  it('指纹相同、条目与已知远端一一对应时沿用', () => {
    const result = plan();
    expect(result.reusedBookIds).toEqual(['a']);
    expect(Object.keys(result.reused).sort()).toEqual(Object.keys(hashes).sort());
    expect(result.reused['novel:a']).toEqual({ hash: 'h1', lastEdited: time.toISOString() });
  });

  for (const [label, overrides] of [
    ['没有记录', { scans: new Map() }],
    ['没有指纹', { fingerprints: new Map() }],
    ['指纹不同', { fingerprints: new Map([['a', '变了']]) }],
    ['记录是别的版本写的', { scans: new Map([['a', { ...scan('a', 'f', hashes), version: 2 }]]) }],
    ['记录里没有条目', { scans: new Map([['a', scan('a', 'f', {})]]) }],
    ['某个条目的哈希与已知远端不同', { knownHashes: { ...hashes, 'chapters:a:3': '远端的' } }],
    ['已知远端缺少某个条目（要上传）', { knownHashes: { 'novel:a': 'h1', 'memories:a': 'h3' } }],
    ['已知远端多出一个条目（要删除）', { knownHashes: { ...hashes, 'chapters:a:9': 'h9' } }],
    ['还没有已知远端', { knownHashes: {} }],
  ] as const) {
    it(`${label}时不沿用`, () => {
      const result = plan(overrides as Partial<Parameters<typeof planBookScan>[0]>);
      expect(result.reusedBookIds).toEqual([]);
      expect(result.reused).toEqual({});
    });
  }

  it('逐本判断：一本沿用不影响另一本重新扫描', () => {
    const result = planBookScan({
      novels: [novel('a'), novel('b')],
      fingerprints: new Map([
        ['a', 'f'],
        ['b', '变了'],
      ]),
      scans: new Map([
        ['a', scan('a', 'f', { 'novel:a': 'h1' })],
        ['b', scan('b', 'f', { 'novel:b': 'h2' })],
      ]),
      knownHashes: { 'novel:a': 'h1', 'novel:b': 'h2' },
    });
    expect(result.reusedBookIds).toEqual(['a']);
    expect(Object.keys(result.reused)).toEqual(['novel:a']);
  });

  it('书库里已经没有的书，记录不会被带回 manifest', () => {
    expect(plan({ novels: [] }).reused).toEqual({});
  });
});

describe('整理待写入的扫描记录', () => {
  it('一本书的全部条目（元数据、正文组、记忆）归到它名下，不属于任何书的条目不记', async () => {
    const entry = (hash: string) => ({ hash, lastEdited: time.toISOString() });
    const scans = await buildBookScans({
      scanned: [novel('a')],
      entries: {
        settings: entry('s'),
        'novel:a': entry('h1'),
        'chapters:a:3': entry('h2'),
        'memories:a': entry('h3'),
        'novel:b': entry('h4'),
      },
      config: config(),
      state: state(),
    });

    expect(scans).toHaveLength(1);
    expect(scans[0]!.bookId).toBe('a');
    expect(Object.keys(scans[0]!.entries).sort()).toEqual([
      'chapters:a:3',
      'memories:a',
      'novel:a',
    ]);
    expect(scans[0]!.fingerprint).toBe(await bookScanFingerprint(novel('a'), config(), state()));
  });

  it('读不到修改序号的书不记', async () => {
    const scans = await buildBookScans({
      scanned: [novel('new')],
      entries: { 'novel:new': { hash: 'h', lastEdited: time.toISOString() } },
      config: config(),
      state: state(),
    });
    expect(scans).toEqual([]);
  });
});
