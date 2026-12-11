import './setup';
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { vi } from 'vitest';
import { useSyncExecutor } from '../composables/useSyncExecutor';
import { useSettingsStore } from '../stores/settings';
import { useBooksStore } from '../stores/books';
import { BookService } from '../services/book-service';
import { GistSyncService } from '../services/gist-sync-service';
import { EmbeddingQueue } from '../services/embedding-queue';
import * as ManifestBuilder from '../services/sync-manifest-builder';
import { MANIFEST_SCHEMA_VERSION, type GistManifest } from '../models/manifest';
import type { Novel } from '../models/novel';
import type { SyncConfig } from '../models/sync';

/**
 * 远端同步状态（ETag / 哈希 / 条目 / 协议版本 / 墓碑 / 同步时间）必须一次写入：
 * 分多次写会让每次同步整份保存配置七八遍，中途失败还会留下 ETag 与哈希不一致的状态。
 */

vi.mock('../composables/useToastHistory', () => ({
  useToastWithHistory: () => ({ add: vi.fn() }),
}));

const callbacks = { messagePrefix: '', isManualRetrieval: false, onError: vi.fn() };

const novel = (): Novel => ({
  id: 'b',
  title: '测试书',
  createdAt: new Date(0),
  lastEdited: new Date(0),
  volumes: [
    {
      id: 'v',
      title: '卷',
      chapters: [
        {
          id: 'c',
          title: '章',
          createdAt: new Date(0),
          lastEdited: new Date(0),
          content: [{ id: 'p', text: '原文', translations: [], selectedTranslationId: '' }],
        },
      ],
    },
  ],
});

const REMOTE_STATE_KEYS: Array<keyof SyncConfig> = [
  'lastRemoteETag',
  'knownRemoteHashes',
  'knownRemoteEntries',
  'knownRemoteSchemaVersion',
  'knownRemoteTombstones',
];

/** 返回所有触及远端同步状态字段的写入 */
function remoteStateWrites(spy: { mock: { calls: unknown[][] } }): Array<Partial<SyncConfig>> {
  return spy.mock.calls
    .map((call) => call[0] as Partial<SyncConfig>)
    .filter((updates) => REMOTE_STATE_KEYS.some((key) => key in updates));
}

// 合并远端设置后也可能触发回传，两个场景都需要隔离真实 Gist 请求。
function mockUpload() {
  return spyOn(GistSyncService.prototype, 'uploadToGistIncremental').mockImplementation(
    async (_config, payload, _files, _progress, options) => ({
      success: true,
      gistId: 'test-gist',
      remoteETag: 'etag-after-upload',
      remoteUpdatedAt: '',
      manifest: {
        ...(options?.preparedManifest ?? (await ManifestBuilder.buildLocalManifest(payload))),
        tombstones: { 'novel:gone': { deletedAt: '2026-01-01T00:00:00.000Z' } },
      },
      uploadedEntries: ['novel:b'],
      deletedEntries: [],
    }),
  );
}

beforeEach(async () => {
  callbacks.onError.mockClear();
  spyOn(EmbeddingQueue, 'enqueue').mockImplementation(() => undefined);
  const settings = useSettingsStore();
  await settings.loadSettings();
  await settings.updateGistSync({
    enabled: true,
    secret: 'test-token',
    syncParams: { username: 'test', gistId: 'test-gist' },
    knownRemoteSchemaVersion: MANIFEST_SCHEMA_VERSION,
  });
  await BookService.saveBook(novel());
  await useBooksStore().loadBooks();
  spyOn(GistSyncService.prototype, 'verifyRemoteUnchanged').mockResolvedValue({
    status: 'unchanged',
    etag: 'etag',
  });
});
afterEach(() => mock.restore());

describe('远端同步状态一次写入', () => {
  it('上传成功后，ETag、哈希、条目、协议版本、墓碑与同步时间在同一次写入里', async () => {
    spyOn(GistSyncService.prototype, 'downloadFromGistWithManifest').mockResolvedValue({
      success: true,
      skipped: true,
      remoteETag: 'etag',
    });
    mockUpload();
    const settings = useSettingsStore();
    const write = spyOn(settings, 'updateGistSync');

    expect((await useSyncExecutor().executeSync(callbacks)).success).toBe(true);

    const writes = remoteStateWrites(write);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      lastRemoteETag: 'etag-after-upload',
      knownRemoteSchemaVersion: MANIFEST_SCHEMA_VERSION,
      knownRemoteTombstones: { 'novel:gone': '2026-01-01T00:00:00.000Z' },
    });
    expect(Object.keys(writes[0]!.knownRemoteHashes!)).toContain('novel:b');
    expect(Object.keys(writes[0]!.knownRemoteEntries!)).toContain('novel:b');
    expect(writes[0]!.lastSyncTime).toBeGreaterThan(0);
    expect(settings.gistSync.lastRemoteETag).toBe('etag-after-upload');
    expect(settings.gistSync.knownRemoteHashes).toEqual(writes[0]!.knownRemoteHashes);
  });

  it('应用远端数据后，哈希、条目、协议版本、墓碑与 ETag 在同一次写入里', async () => {
    const local = await ManifestBuilder.buildLocalManifest({
      appSettings: useSettingsStore().getAllSettings(),
      aiModels: [],
      coverHistory: [],
      novels: [novel()],
      memoriesByBook: {},
    });
    const manifest: GistManifest = {
      ...local,
      tombstones: { 'novel:gone': { deletedAt: '2026-01-01T00:00:00.000Z' } },
    };
    spyOn(GistSyncService.prototype, 'downloadFromGistWithManifest').mockResolvedValue({
      success: true,
      skipped: false,
      remoteETag: 'etag-downloaded',
      remoteUpdatedAt: '',
      manifest,
      changedEntries: {},
      deletedEntries: [],
      remoteTombstones: { 'novel:gone': '2026-01-01T00:00:00.000Z' },
      remoteEntryKeys: Object.keys(manifest.entries),
      remoteFilesSnapshot: {},
    });
    const upload = mockUpload();
    const settings = useSettingsStore();
    const write = spyOn(settings, 'updateGistSync');

    expect((await useSyncExecutor().executeSync(callbacks)).success).toBe(true);

    const writes = remoteStateWrites(write);
    const applied = writes[0]!;
    expect(applied).toMatchObject({
      lastRemoteETag: 'etag-downloaded',
      knownRemoteSchemaVersion: MANIFEST_SCHEMA_VERSION,
      knownRemoteTombstones: { 'novel:gone': '2026-01-01T00:00:00.000Z' },
    });
    expect(Object.keys(applied.knownRemoteHashes!)).toContain('novel:b');
    expect(Object.keys(applied.knownRemoteEntries!)).toContain('novel:b');
    // 应用下载只写一次，若有回传则上传成功后再写一次。
    expect(writes).toHaveLength(upload.mock.calls.length ? 2 : 1);
    if (upload.mock.calls.length) expect(writes[1]?.lastRemoteETag).toBe('etag-after-upload');
  });

  it('协议版本无效时整次写入被拒绝，不留下只更新了一部分的状态', async () => {
    const settings = useSettingsStore();
    const before = settings.gistSync.lastRemoteETag;
    const error = await settings
      .recordRemoteSyncState({ etag: 'new-etag', hashes: { a: 'h' }, schemaVersion: 0 })
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );
    expect((error as Error | undefined)?.message).toBe('INVALID_MANIFEST_VERSION');
    expect(settings.gistSync.lastRemoteETag).toBe(before);
    expect(settings.gistSync.knownRemoteHashes?.a).toBeUndefined();
  });

  it('只写入给出的字段，其余同步配置保持不变', async () => {
    const settings = useSettingsStore();
    await settings.updateGistSync({ knownRemoteHashes: { keep: 'h' } });
    await settings.recordRemoteSyncState({ etag: 'only-etag' });
    expect(settings.gistSync.lastRemoteETag).toBe('only-etag');
    expect(settings.gistSync.knownRemoteHashes).toEqual({ keep: 'h' });
    expect(settings.gistSync.syncParams.gistId).toBe('test-gist');
  });
});
