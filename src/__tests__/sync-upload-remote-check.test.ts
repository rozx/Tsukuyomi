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
import { MANIFEST_SCHEMA_VERSION } from '../models/manifest';
import type { Novel } from '../models/novel';

/**
 * 伪 CAS 刚用条件 GET 确认过远端未变；上传的首批 PATCH 不必再发同一个请求，
 * 所以执行器要把确认的时刻交给上传。没有做过检查时不能声称检查过。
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
  volumes: [],
});

function spyUpload() {
  return spyOn(GistSyncService.prototype, 'uploadToGistIncremental').mockImplementation(
    async (_config, payload, _files, _progress, options) => ({
      success: true,
      gistId: 'test-gist',
      remoteETag: 'etag-after-upload',
      remoteUpdatedAt: '',
      manifest: options?.preparedManifest ?? (await ManifestBuilder.buildLocalManifest(payload)),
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
    lastRemoteETag: 'etag',
  });
  await BookService.saveBook(novel());
  await useBooksStore().loadBooks();
  spyOn(GistSyncService.prototype, 'downloadFromGistWithManifest').mockResolvedValue({
    success: true,
    skipped: true,
    remoteETag: 'etag',
  });
});
afterEach(() => mock.restore());

describe('上传复用伪 CAS 的远端检查', () => {
  it('伪 CAS 确认远端未变后，把确认时刻与确认到的 ETag 交给上传', async () => {
    spyOn(GistSyncService.prototype, 'verifyRemoteUnchanged').mockResolvedValue({
      status: 'unchanged',
      etag: 'etag-verified',
    });
    const upload = spyUpload();
    const before = Date.now();

    expect((await useSyncExecutor().executeSync(callbacks)).success).toBe(true);

    const [config, , , , options] = upload.mock.calls[0]!;
    expect(config.lastRemoteETag).toBe('etag-verified');
    expect(options?.remoteVerifiedAt).toBeGreaterThanOrEqual(before);
    expect(options?.remoteVerifiedAt).toBeLessThanOrEqual(Date.now());
  });

  it('没有已知 ETag、伪 CAS 未做检查时，不声称检查过', async () => {
    await useSettingsStore().updateGistSync({ lastRemoteETag: '' });
    const verify = spyOn(GistSyncService.prototype, 'verifyRemoteUnchanged');
    const upload = spyUpload();

    expect((await useSyncExecutor().executeSync(callbacks)).success).toBe(true);

    expect(verify).not.toHaveBeenCalled();
    expect(upload.mock.calls[0]![4]?.remoteVerifiedAt).toBeUndefined();
  });
});
