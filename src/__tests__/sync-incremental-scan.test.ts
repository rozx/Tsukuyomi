import './setup';
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { vi } from 'vitest';
import { useSyncExecutor } from '../composables/useSyncExecutor';
import { useSettingsStore } from '../stores/settings';
import { useBooksStore } from '../stores/books';
import { BookService } from '../services/book-service';
import { ChapterContentService } from '../services/chapter-content-service';
import { MemoryService } from '../services/memory-service';
import { GistSyncService } from '../services/gist-sync-service';
import { SyncDataService } from '../services/sync-data-service';
import { EmbeddingQueue } from '../services/embedding-queue';
import * as ManifestBuilder from '../services/sync-manifest-builder';
import * as ChapterBaselines from '../services/sync-chapter-baselines';
import * as StructureHash from '../utils/chapter-structure-hash';
import { chapterGroupId } from '../services/sync-chapter-layout';
import {
  MANIFEST_SCHEMA_VERSION,
  chapterGroupEntryKey,
  type GistManifest,
} from '../models/manifest';
import type { Novel, Paragraph } from '../models/novel';
import type { UploadPayload } from '../services/gist-sync-incremental';
import { getDB } from '../utils/indexed-db';

/**
 * 按书增量扫描：本地没变的书沿用上次算好的哈希，不读正文、不读记忆；
 * 只有变了的书（或哈希与已知远端对不上的书）才重新读出来拆分、算哈希。
 * 结果必须与整库重新扫描完全一样。
 */

vi.mock('../composables/useToastHistory', () => ({
  useToastWithHistory: () => ({ add: vi.fn() }),
}));

const callbacks = { messagePrefix: '', isManualRetrieval: false, onError: vi.fn() };
const time = new Date('2026-01-01T00:00:00Z');
const paragraph = (id: string, text = '原文'): Paragraph => ({
  id,
  text,
  translations: [],
  selectedTranslationId: '',
});
/** 每本书三章；章节 ID 让它们落在不同的正文组里 */
const chapterIdsOf = (bookId: string) => [`${bookId}-c1`, `${bookId}-c2`, `${bookId}-c3`];
const novel = (id: string): Novel => ({
  id,
  title: `书 ${id}`,
  createdAt: time,
  lastEdited: time,
  volumes: [
    {
      id: `${id}-v`,
      title: '卷',
      chapters: chapterIdsOf(id).map((chapterId) => ({
        id: chapterId,
        title: chapterId,
        createdAt: time,
        lastEdited: time,
        content: [paragraph(`${chapterId}-p`)],
      })),
    },
  ],
});
const memory = (bookId: string, content = '记忆') => ({
  id: `m-${bookId}`,
  bookId,
  content,
  summary: '',
  createdAt: 100,
  updatedAt: 100,
  lastAccessedAt: 100,
});

type UploadCall = { payload: UploadPayload; manifest: GistManifest; json: string[] };
const uploads: UploadCall[] = [];
const sync = async () => (await useSyncExecutor().executeSync(callbacks)).success;
const loadedBookIds = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.flatMap((call) => (call[0] as Novel[]).map((book) => book.id)).sort();
const hashesOf = (manifest: GistManifest) =>
  Object.fromEntries(Object.entries(manifest.entries).map(([key, entry]) => [key, entry.hash]));

/** 不走缓存，把整个书库读出来重新算一遍 manifest（期望值） */
async function fullScanHashes(): Promise<Record<string, string>> {
  const books = await ChapterContentService.loadAllChapterContentsForNovels(useBooksStore().books);
  const memoriesByBook: Record<
    string,
    Awaited<ReturnType<typeof MemoryService.getAllMemories>>
  > = {};
  for (const book of books) {
    const memories = await MemoryService.getAllMemories(book.id);
    if (memories.length > 0) memoriesByBook[book.id] = memories;
  }
  const last = uploads.at(-1)!.payload;
  return hashesOf(
    await ManifestBuilder.buildLocalManifest({
      appSettings: last.appSettings,
      aiModels: last.aiModels,
      coverHistory: last.coverHistory,
      novels: books,
      memoriesByBook,
    }),
  );
}

beforeEach(async () => {
  callbacks.onError.mockClear();
  uploads.length = 0;
  spyOn(EmbeddingQueue, 'enqueue').mockImplementation(() => undefined);
  const settings = useSettingsStore();
  await settings.loadSettings();
  await settings.updateGistSync({
    enabled: true,
    secret: 'test-token',
    syncParams: { username: 'test', gistId: 'test-gist' },
    knownRemoteSchemaVersion: MANIFEST_SCHEMA_VERSION,
  });
  for (const id of ['a', 'b']) {
    await BookService.saveBook(novel(id));
    await MemoryService.upsertMemoryForSync(memory(id));
  }
  await useBooksStore().loadBooks();
  spyOn(GistSyncService.prototype, 'downloadFromGistWithManifest').mockResolvedValue({
    success: true,
    skipped: true,
    remoteETag: 'etag',
  });
  spyOn(GistSyncService.prototype, 'verifyRemoteUnchanged').mockResolvedValue({
    status: 'unchanged',
    etag: 'etag',
  });
  spyOn(GistSyncService.prototype, 'uploadToGistIncremental').mockImplementation(
    (_config, payload, _files, _progress, options) => {
      const manifest = options!.preparedManifest!;
      uploads.push({ payload, manifest, json: [...(options?.preparedJson?.keys() ?? [])].sort() });
      return Promise.resolve({
        success: true,
        gistId: 'test-gist',
        remoteETag: 'etag',
        remoteUpdatedAt: '',
        manifest,
        uploadedEntries: [],
        deletedEntries: [],
      });
    },
  );
});
afterEach(() => mock.restore());

describe('按书增量扫描', () => {
  it('只改了一本书的一章：只重读这本书，上传的也只有那一个正文组', async () => {
    expect(await sync()).toBe(true);
    const before = hashesOf(uploads[0]!.manifest);
    await ChapterContentService.saveChapterContent('a-c2', [paragraph('a-c2-p', '新原文')], {
      bookId: 'a',
    });
    const load = spyOn(ChapterContentService, 'loadAllChapterContentsForNovels');
    const memories = spyOn(MemoryService, 'getAllMemories');

    expect(await sync()).toBe(true);

    expect(loadedBookIds(load)).toEqual(['a']);
    expect(memories.mock.calls.map((call) => call[0])).toEqual(['a']);
    const upload = uploads[1]!;
    const changedGroup = chapterGroupEntryKey('a', chapterGroupId('a-c2'));
    expect(upload.json).toEqual([changedGroup]);
    expect(upload.payload.novels.map((book) => book.id)).toEqual(['a']);
    expect(upload.payload.unloadedBookIds).toEqual(['b']);
    const after = hashesOf(upload.manifest);
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    expect(Object.keys(after).filter((key) => after[key] !== before[key])).toEqual([changedGroup]);
    expect(after).toEqual(await fullScanHashes());
  });

  it('只改了设置：不重读任何书的正文与记忆，manifest 仍包含所有书', async () => {
    expect(await sync()).toBe(true);
    await useSettingsStore().updateSettings({ proxyEnabled: false, lastEdited: new Date(5) });
    const load = spyOn(ChapterContentService, 'loadAllChapterContentsForNovels');
    const memories = spyOn(MemoryService, 'getAllMemories');

    expect(await sync()).toBe(true);

    expect(loadedBookIds(load)).toEqual([]);
    expect(memories).not.toHaveBeenCalled();
    expect(uploads[1]!.json).toEqual(['settings']);
    expect(hashesOf(uploads[1]!.manifest)).toEqual(await fullScanHashes());
  });

  it('只改了一本书的记忆：只重读这本书', async () => {
    expect(await sync()).toBe(true);
    await MemoryService.updateMemory('b', 'm-b', '新记忆', '新摘要');
    const load = spyOn(ChapterContentService, 'loadAllChapterContentsForNovels');

    expect(await sync()).toBe(true);

    expect(loadedBookIds(load)).toEqual(['b']);
    expect(uploads[1]!.json).toEqual(['memories:b']);
    expect(hashesOf(uploads[1]!.manifest)).toEqual(await fullScanHashes());
  });

  it('新增一本书：只读新书', async () => {
    expect(await sync()).toBe(true);
    await useBooksStore().addBook(novel('c'));
    const load = spyOn(ChapterContentService, 'loadAllChapterContentsForNovels');

    expect(await sync()).toBe(true);

    expect(loadedBookIds(load)).toEqual(['c']);
    expect(hashesOf(uploads[1]!.manifest)).toEqual(await fullScanHashes());
  });

  it('删掉一本书：它的条目不再出现在 manifest 里，其余的书不重读', async () => {
    expect(await sync()).toBe(true);
    await useBooksStore().deleteBook('b');
    const load = spyOn(ChapterContentService, 'loadAllChapterContentsForNovels');

    expect(await sync()).toBe(true);

    expect(loadedBookIds(load)).toEqual([]);
    const keys = Object.keys(uploads[1]!.manifest.entries);
    expect(keys.filter((key) => key.includes(':b'))).toEqual([]);
    expect(keys).toContain('novel:a');
  });

  it('连续改不同的书：每一轮的结果都与整库重新扫描一致', async () => {
    expect(await sync()).toBe(true);
    await ChapterContentService.saveChapterContent('a-c1', [paragraph('a-c1-p', '一改')], {
      bookId: 'a',
    });
    expect(await sync()).toBe(true);
    expect(hashesOf(uploads.at(-1)!.manifest)).toEqual(await fullScanHashes());
    await ChapterContentService.saveChapterContent('b-c3', [paragraph('b-c3-p', '二改')], {
      bookId: 'b',
    });
    await MemoryService.updateMemory('a', 'm-a', '改过的记忆', '摘要');
    expect(await sync()).toBe(true);
    expect(hashesOf(uploads.at(-1)!.manifest)).toEqual(await fullScanHashes());
    expect(uploads).toHaveLength(3);
  });

  it('哈希与已知远端对不上的书必须重读（否则没有内容可上传）', async () => {
    expect(await sync()).toBe(true);
    const settings = useSettingsStore();
    const key = chapterGroupEntryKey('b', chapterGroupId('b-c1'));
    await settings.updateGistSync({
      knownRemoteHashes: { ...settings.gistSync.knownRemoteHashes, [key]: '另一台设备写的' },
    });
    const load = spyOn(ChapterContentService, 'loadAllChapterContentsForNovels');

    expect(await sync()).toBe(true);

    expect(loadedBookIds(load)).toEqual(['b']);
    expect(uploads[1]!.json).toEqual([key]);
  });

  it('远端这一轮改过的书不沿用旧结果，即使本地看起来没变', async () => {
    expect(await sync()).toBe(true);
    const manifest = uploads[0]!.manifest;
    spyOn(SyncDataService, 'applyPartialRemoteData').mockResolvedValue([]);
    spyOn(GistSyncService.prototype, 'downloadFromGistWithManifest').mockResolvedValue({
      success: true,
      skipped: false,
      remoteETag: 'etag-2',
      remoteUpdatedAt: '',
      manifest,
      changedEntries: { 'novel:b': { kind: 'novel', bookId: 'b', value: novel('b') } },
      deletedEntries: [],
      remoteTombstones: {},
      remoteEntryKeys: Object.keys(manifest.entries),
      remoteFilesSnapshot: {},
    });
    const load = spyOn(ChapterContentService, 'loadAllChapterContentsForNovels');

    expect(await sync()).toBe(true);

    expect(loadedBookIds(load)).toEqual(['b']);
  });

  it('协议需要升级时整库重新扫描', async () => {
    expect(await sync()).toBe(true);
    await useSettingsStore().recordRemoteSyncState({ schemaVersion: MANIFEST_SCHEMA_VERSION - 1 });
    const load = spyOn(ChapterContentService, 'loadAllChapterContentsForNovels');

    expect(await sync()).toBe(true);

    expect(loadedBookIds(load)).toEqual(['a', 'b']);
  });

  it('上传失败的那一轮不留下结果：下一轮仍重读变了的书', async () => {
    expect(await sync()).toBe(true);
    await ChapterContentService.saveChapterContent('a-c1', [paragraph('a-c1-p', '新原文')], {
      bookId: 'a',
    });
    const upload = vi
      .spyOn(GistSyncService.prototype, 'uploadToGistIncremental')
      .getMockImplementation()!;
    spyOn(GistSyncService.prototype, 'uploadToGistIncremental')
      .mockRejectedValueOnce(new Error('网络错误'))
      .mockImplementation(upload);
    expect(await sync()).toBe(false);
    const load = spyOn(ChapterContentService, 'loadAllChapterContentsForNovels');

    expect(await sync()).toBe(true);

    expect(loadedBookIds(load)).toEqual(['a']);
    expect(hashesOf(uploads.at(-1)!.manifest)).toEqual(await fullScanHashes());
  });
});

describe('结构基准只核对这一轮变化的正文组', () => {
  it('改了一章：只为那一章所在的正文组重算结构指纹', async () => {
    expect(await sync()).toBe(true);
    const changed = [paragraph('a-c2-p', '新原文'), paragraph('a-c2-p2', '新增段落')];
    await ChapterContentService.saveChapterContent('a-c2', changed, { bookId: 'a' });
    const hash = spyOn(StructureHash, 'chapterStructureHash');

    expect(await sync()).toBe(true);

    const group = chapterGroupId('a-c2');
    const expected = chapterIdsOf('a').filter((id) => chapterGroupId(id) === group).length;
    expect(hash).toHaveBeenCalledTimes(expected);
    expect((await ChapterBaselines.getChapterBaselines(['a-c2'])).get('a-c2')).toBe(
      await StructureHash.chapterStructureHash(changed),
    );
  });

  it('没变的正文组里有章节丢了基准（例如删除后又恢复）：下一轮扫描这本书时补上', async () => {
    expect(await sync()).toBe(true);
    await (await getDB()).delete('sync-chapter-baselines', 'a-c1');
    await ChapterContentService.saveChapterContent('a-c2', [paragraph('a-c2-p', '新原文')], {
      bookId: 'a',
    });

    expect(await sync()).toBe(true);

    expect((await ChapterBaselines.getChapterBaselines(['a-c1'])).get('a-c1')).toBe(
      await StructureHash.chapterStructureHash([paragraph('a-c1-p')]),
    );
  });

  it('基准没写成的那一轮不留下结果：下一轮整本重读并补写基准', async () => {
    const record = spyOn(ChapterBaselines, 'recordStructureBaselines').mockResolvedValue(false);
    expect(await sync()).toBe(true);
    record.mockRestore();
    const load = spyOn(ChapterContentService, 'loadAllChapterContentsForNovels');

    expect(await sync()).toBe(true);

    expect(loadedBookIds(load)).toEqual(['a', 'b']);
    expect((await ChapterBaselines.getChapterBaselines(['b-c3'])).get('b-c3')).toBe(
      await StructureHash.chapterStructureHash([paragraph('b-c3-p')]),
    );
  });
});
