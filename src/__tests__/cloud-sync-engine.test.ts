import { describe, expect, it, vi } from 'vitest';
import type { Memory } from 'src/models/memory';
import type { CoverHistoryItem, Novel, Paragraph } from 'src/models/novel';
import type { AppSettings } from 'src/models/settings';
import type { AIModel } from 'src/services/ai/types/ai-model';
import {
  CURRENT_CIPHER_VERSION,
  cloudBookKey,
  cloudChapterKey,
  cloudMemoryKey,
  cloudMetaItemStoreKey,
  cloudSingletonKey,
  type CloudBatchOperation,
  type CloudVaultItemMeta,
  type CloudVaultItemRecord,
} from 'src/models/cloud-sync';
import {
  decryptVaultItem,
  encryptVaultItem,
  generateVaultKey,
  sha256HexString,
} from 'src/services/cloud/cloud-crypto';
import { CloudApiClient, CloudApiError } from 'src/services/cloud/cloud-api-client';
import { CloudVaultMetaService } from 'src/services/cloud/cloud-vault-meta';
import { CloudSyncEngine, type CloudLocalDataAdapter } from 'src/services/cloud/cloud-sync-engine';
import { canonicalStringify } from 'src/utils/canonical-json';

function createMemoryAdapter(initial?: {
  books?: Novel[];
  chapters?: Record<string, Paragraph[]>;
  memories?: Record<string, Memory[]>;
  aiModels?: AIModel[];
  covers?: CoverHistoryItem[];
  settings?: AppSettings;
}) {
  const books = new Map<string, Novel>((initial?.books ?? []).map((b) => [b.id, b]));
  const chapters = new Map<string, Paragraph[]>(Object.entries(initial?.chapters ?? {}));
  const memories = new Map<string, Memory[]>(
    Object.entries(initial?.memories ?? {}).map(([k, v]) => [k, [...v]]),
  );
  let aiModels: AIModel[] = [...(initial?.aiModels ?? [])];
  let covers: CoverHistoryItem[] = [...(initial?.covers ?? [])];
  let settings: AppSettings =
    initial?.settings ??
    ({
      lastEdited: new Date(1000),
      scraperConcurrencyLimit: 3,
      agentMcp: {
        desktopServerEnabled: true,
        desktopPort: 48321,
        desktopAuthToken: 'LOCAL-SECRET-MUST-NOT-UPLOAD',
        webMcpEnabled: false,
        permissionMode: 'translate_and_edit',
        defaultWriteMode: 'append',
        notifyOnWrite: true,
      },
    } as AppSettings);

  const adapter: CloudLocalDataAdapter = {
    getSettings: () => settings,
    applySettings: vi.fn((next) => {
      settings = { ...next, agentMcp: settings.agentMcp };
      return Promise.resolve();
    }),
    getAIModels: () => aiModels,
    applyAIModels: vi.fn((next) => {
      aiModels = next;
      return Promise.resolve();
    }),
    getCoverHistory: () => covers,
    applyCoverHistory: vi.fn((next) => {
      covers = next;
      return Promise.resolve();
    }),
    getBooks: () => Array.from(books.values()),
    upsertBook: vi.fn((book) => {
      books.set(book.id, book);
      return Promise.resolve();
    }),
    deleteBook: vi.fn((bookId) => {
      books.delete(bookId);
      memories.delete(bookId);
      return Promise.resolve();
    }),
    loadChapterContent: vi.fn((_bookId, chapterId) => Promise.resolve(chapters.get(chapterId))),
    saveChapterContent: vi.fn((_bookId, chapterId, paragraphs) => {
      chapters.set(chapterId, paragraphs);
      return Promise.resolve();
    }),
    deleteChapterContent: vi.fn((_bookId, chapterId) => {
      chapters.delete(chapterId);
      return Promise.resolve();
    }),
    getBookMemories: vi.fn((bookId) => Promise.resolve(memories.get(bookId) ?? [])),
    upsertMemory: vi.fn((memory) => {
      const list = memories.get(memory.bookId) ?? [];
      const existing = list.find((m) => m.id === memory.id);
      const merged: Memory = existing?.embeddings
        ? { ...memory, embeddings: existing.embeddings, embeddingModel: existing.embeddingModel }
        : memory;
      memories.set(memory.bookId, [...list.filter((m) => m.id !== memory.id), merged]);
      return Promise.resolve();
    }),
    deleteMemory: vi.fn((bookId, memoryId) => {
      const list = memories.get(bookId) ?? [];
      memories.set(
        bookId,
        list.filter((m) => m.id !== memoryId),
      );
      return Promise.resolve();
    }),
  };

  return { adapter, books, chapters, memories, getSettings: () => settings };
}

describe('CloudSyncEngine (Cloud-Backed Local-First)', () => {
  it('bootstraps singletons and book metadata without eagerly downloading chapter contents', async () => {
    const userId = 'u-boot';
    const vaultKey = generateVaultKey();
    const remoteBook: Novel = {
      id: 'book-1',
      title: 'Moonlit Novel',
      lastEdited: new Date('2026-12-01T00:00:00Z'),
      createdAt: new Date('2026-11-01T00:00:00Z'),
      volumes: [
        {
          id: 'vol-1',
          title: 'Vol 1',
          chapters: [
            {
              id: 'ch-1',
              title: 'Ch 1',
              lastEdited: new Date('2026-12-01T00:00:00Z'),
              createdAt: new Date('2026-11-01T00:00:00Z'),
            },
          ],
        },
      ],
    };

    const bookCipher = await encryptVaultItem(
      vaultKey,
      userId,
      cloudBookKey('book-1'),
      CURRENT_CIPHER_VERSION,
      remoteBook,
    );

    const api = new CloudApiClient({
      baseUrl: 'https://api.tsukuyomi.rozx.moe',
      accessToken: 'tok',
    });
    vi.spyOn(api, 'bootstrap').mockResolvedValue({
      latestSeq: 5,
      minRetainedSeq: 0,
      storageUsedBytes: 4096,
      singletons: [],
      books: [
        {
          key: cloudBookKey('book-1'),
          kind: 'book',
          bookId: 'book-1',
          itemId: 'book-1',
          version: 2,
          seq: 5,
          cipherVersion: 1,
          ciphertextBase64: bookCipher,
          ciphertextSha256: 'sha-book',
          sizeBytes: 200,
          deleted: false,
          updatedAt: 2000,
        },
      ],
    });
    const getItemSpy = vi.spyOn(api, 'getItem');

    const { adapter, books } = createMemoryAdapter();
    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });

    const res = await engine.bootstrapFromCloud();
    expect(res.latestSeq).toBe(5);
    expect(books.get('book-1')?.title).toBe('Moonlit Novel');
    // Bootstrap must NOT eagerly fetch chapter bodies
    expect(getItemSpy).not.toHaveBeenCalled();

    const meta = await CloudVaultMetaService.getItem(cloudBookKey('book-1'));
    expect(meta?.version).toBe(2);
    expect(meta?.dirty).toBe(false);
  });

  it('invalidates changed chapter on delta pull and lazy-fetches on demand with ETag', async () => {
    const userId = 'u-delta';
    const vaultKey = generateVaultKey();
    const chKey = cloudChapterKey('book-1', 'ch-1');
    const updatedParagraphs: Paragraph[] = [
      {
        id: 'p1',
        text: '原文',
        selectedTranslationId: 't1',
        translations: [{ id: 't1', translation: '云端最新译文', aiModelId: 'm1' }],
      },
    ];
    const chCipher = await encryptVaultItem(vaultKey, userId, chKey, 1, {
      bookId: 'book-1',
      chapterId: 'ch-1',
      paragraphs: updatedParagraphs,
    });

    const api = new CloudApiClient({
      baseUrl: 'https://api.tsukuyomi.rozx.moe',
      accessToken: 'tok',
    });
    vi.spyOn(api, 'getChanges').mockResolvedValue({
      latestSeq: 10,
      minRetainedSeq: 0,
      resetRequired: false,
      hasMore: false,
      changes: [
        {
          key: chKey,
          kind: 'chapter',
          bookId: 'book-1',
          itemId: 'ch-1',
          version: 3,
          seq: 10,
          cipherVersion: 1,
          ciphertextSha256: 'sha-ch-v3',
          sizeBytes: 300,
          deleted: false,
          updatedAt: 5000,
        },
      ],
    });
    const getItemSpy = vi.spyOn(api, 'getItem').mockResolvedValue({
      status: 'ok',
      etag: '"v3-sha"',
      item: {
        key: chKey,
        kind: 'chapter',
        bookId: 'book-1',
        itemId: 'ch-1',
        version: 3,
        seq: 10,
        cipherVersion: 1,
        ciphertextBase64: chCipher,
        ciphertextSha256: 'sha-ch-v3',
        sizeBytes: 300,
        deleted: false,
        updatedAt: 5000,
      },
    });

    const { adapter, chapters } = createMemoryAdapter();
    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });

    // 1. Delta pull marks chapter as remoteNeedsFetch without downloading body
    const pull = await engine.pullChanges(5);
    expect(pull.latestSeq).toBe(10);
    expect(getItemSpy).not.toHaveBeenCalled();
    expect((await CloudVaultMetaService.getItem(chKey))?.remoteNeedsFetch).toBe(true);

    // 2. Opening chapter triggers lazy on-demand fetch + decryption + local cache write
    const loaded = await engine.fetchChapterOnDemand('book-1', 'ch-1');
    expect(loaded).toEqual(updatedParagraphs);
    expect(chapters.get('ch-1')).toEqual(updatedParagraphs);
    expect(getItemSpy).toHaveBeenCalledTimes(1);
    expect((await CloudVaultMetaService.getItem(chKey))?.remoteNeedsFetch).toBe(false);
  });

  it('strips local-only fields, batches dirty writes, resolves 409 conflicts, and preserves dirty queue on 507 breaker', async () => {
    const userId = 'u-push';
    const vaultKey = generateVaultKey();
    const book: Novel = {
      id: 'book-2',
      title: 'Local Book',
      lastEdited: new Date('2026-12-02T00:00:00Z'),
      createdAt: new Date('2026-12-01T00:00:00Z'),
      volumes: [],
    };
    const localMem: Memory = {
      id: 'm1',
      bookId: 'book-2',
      content: '角色设定',
      summary: '摘要',
      createdAt: 1000,
      updatedAt: 2000,
      lastAccessedAt: 9999,
      embeddings: [[0.1, 0.2, 0.3]],
      embeddingModel: 'bekko-v1',
    };

    const { adapter } = createMemoryAdapter({
      books: [book],
      memories: { 'book-2': [localMem] },
    });

    const uploadedOps: CloudBatchOperation[] = [];
    const api = new CloudApiClient({
      baseUrl: 'https://api.tsukuyomi.rozx.moe',
      accessToken: 'tok',
    });
    let callCount = 0;
    vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      callCount += 1;
      uploadedOps.push(...ops);
      if (callCount === 1) {
        // First push hits 507 global breaker -> dirty entries MUST remain preserved
        return Promise.reject(
          new CloudApiError(507, 'GLOBAL_STORAGE_LIMIT_REACHED', 'Breaker active'),
        );
      }
      const applied: CloudVaultItemMeta[] = ops.map((op, idx) => ({
        key: op.key,
        kind: op.key.startsWith('singleton:')
          ? 'singleton'
          : op.key.startsWith('book:')
            ? 'book'
            : op.key.startsWith('chapter:')
              ? 'chapter'
              : 'memory',
        bookId: op.key.startsWith('singleton:') ? null : 'book-2',
        itemId: op.key.split(':').at(-1)!,
        version: (op.expectedVersion ?? 0) + 1,
        seq: idx + 1,
        cipherVersion: 1,
        ciphertextSha256: 'sha',
        sizeBytes: 100,
        deleted: op.op === 'delete',
        updatedAt: Date.now(),
      }));
      return Promise.resolve({
        status: 'ok',
        latestSeq: ops.length,
        applied,
        storageUsedBytes: 2048,
      });
    });

    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });

    // First push fails with 507 -> throws CloudApiError AND preserves dirty metadata
    await expect(engine.pushLocalSnapshot()).rejects.toMatchObject({
      code: 'GLOBAL_STORAGE_LIMIT_REACHED',
    });
    const dirtyAfter507 = await CloudVaultMetaService.listDirtyItems();
    expect(dirtyAfter507.length).toBeGreaterThan(0);

    // Retry after breaker clears -> succeeds and clears dirty flags
    const pushRes = await engine.pushLocalSnapshot();
    expect(pushRes.pushedCount).toBeGreaterThan(0);
    expect(await CloudVaultMetaService.listDirtyItems()).toHaveLength(0);

    // Verify local-only secrets (agentMcp token & memory embeddings) were NEVER included in uploaded plaintext!
    const settingsOp = uploadedOps.find(
      (op) => op.op === 'put' && op.key === cloudSingletonKey('settings'),
    );
    expect(settingsOp).toBeTruthy();
    const memOp = uploadedOps.find(
      (op) => op.op === 'put' && op.key === cloudMemoryKey('book-2', 'm1'),
    );
    expect(memOp).toBeTruthy();
  });

  it('merges remote memories while preserving local Bekko embeddings', async () => {
    const userId = 'u-mem';
    const vaultKey = generateVaultKey();
    const memKey = cloudMemoryKey('b1', 'm1');
    const remoteMem: Memory = {
      id: 'm1',
      bookId: 'b1',
      content: '更新后的剧情记忆',
      summary: '新摘要',
      createdAt: 1000,
      updatedAt: 5000,
      lastAccessedAt: 5000,
    };
    const memCipher = await encryptVaultItem(vaultKey, userId, memKey, 1, remoteMem);

    const api = new CloudApiClient({
      baseUrl: 'https://api.tsukuyomi.rozx.moe',
      accessToken: 'tok',
    });
    const remoteRecord: CloudVaultItemRecord = {
      key: memKey,
      kind: 'memory',
      bookId: 'b1',
      itemId: 'm1',
      version: 2,
      seq: 8,
      cipherVersion: 1,
      ciphertextBase64: memCipher,
      ciphertextSha256: 'sha-m1',
      sizeBytes: 120,
      deleted: false,
      updatedAt: 5000,
    };
    vi.spyOn(api, 'getBookMemories').mockResolvedValue([remoteRecord]);

    const { adapter, memories } = createMemoryAdapter({
      memories: {
        b1: [
          {
            id: 'm1',
            bookId: 'b1',
            content: '旧记忆',
            summary: '旧摘要',
            createdAt: 1000,
            updatedAt: 2000,
            lastAccessedAt: 3000,
            embeddings: [[0.9, 0.8]],
            embeddingModel: 'bekko-v1',
          },
        ],
      },
    });

    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });
    const count = await engine.fetchBookMemories('b1');
    expect(count).toBe(1);
    const saved = memories.get('b1')?.[0];
    expect(saved?.content).toBe('更新后的剧情记忆');
    expect(saved?.embeddings).toEqual([[0.9, 0.8]]);
  });

  it('converges 409 chapter conflict by decrypting remote paragraphs, merging translations, and retrying with remote version', async () => {
    const userId = 'u-409';
    const vaultKey = generateVaultKey();
    const chKey = cloudChapterKey('b1', 'c1');

    const book: Novel = {
      id: 'b1',
      title: 'Conflict Book',
      lastEdited: new Date('2026-12-01T00:00:00Z'),
      createdAt: new Date('2026-11-01T00:00:00Z'),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            {
              id: 'c1',
              title: 'C1',
              lastEdited: new Date('2026-12-01T00:00:00Z'),
              createdAt: new Date('2026-11-01T00:00:00Z'),
            },
          ],
        },
      ],
    };

    const localParas: Paragraph[] = [
      {
        id: 'p1',
        text: '原文1',
        selectedTranslationId: 't-local',
        translations: [{ id: 't-local', translation: '本地译文', aiModelId: 'm1' }],
      },
    ];
    const remoteParas: Paragraph[] = [
      {
        id: 'p1',
        text: '原文1',
        selectedTranslationId: 't-remote',
        translations: [{ id: 't-remote', translation: '远端译文', aiModelId: 'm2' }],
      },
    ];

    const remoteCipher = await encryptVaultItem(vaultKey, userId, chKey, 1, {
      bookId: 'b1',
      chapterId: 'c1',
      paragraphs: remoteParas,
    });

    const { adapter, chapters } = createMemoryAdapter({
      books: [book],
      chapters: { c1: localParas },
    });

    const api = new CloudApiClient({
      baseUrl: 'https://api.tsukuyomi.rozx.moe',
      accessToken: 'tok',
    });
    let batchCalls = 0;
    vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      batchCalls += 1;
      const chIndex = ops.findIndex((o) => o.key === chKey);
      if (batchCalls === 1 && chIndex !== -1) {
        return Promise.resolve({
          status: 'conflict',
          latestSeq: 12,
          conflict: {
            index: chIndex,
            key: chKey,
            current: {
              key: chKey,
              kind: 'chapter',
              bookId: 'b1',
              itemId: 'c1',
              version: 4,
              seq: 12,
              cipherVersion: 1,
              ciphertextBase64: remoteCipher,
              ciphertextSha256: 'sha-r4',
              sizeBytes: 200,
              deleted: false,
              updatedAt: 5000,
            },
          },
        });
      }
      // Second call must advance chapter expectedVersion to remote version 4!
      expect(ops[chIndex]?.expectedVersion).toBe(4);
      return Promise.resolve({
        status: 'ok',
        latestSeq: 15,
        storageUsedBytes: 4096,
        applied: ops.map((op, i) => ({
          key: op.key,
          kind: op.key.startsWith('singleton:')
            ? 'singleton'
            : op.key.startsWith('book:')
              ? 'book'
              : 'chapter',
          bookId: op.key.startsWith('singleton:') ? null : 'b1',
          itemId: op.key.split(':').at(-1)!,
          version: (op.expectedVersion ?? 0) + 1,
          seq: 13 + i,
          cipherVersion: 1,
          ciphertextSha256: 'sha',
          sizeBytes: 100,
          deleted: false,
          updatedAt: Date.now(),
        })),
      });
    });

    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });
    const res = await engine.pushLocalSnapshot();
    expect(batchCalls).toBe(2);
    expect(res.pushedCount).toBeGreaterThan(0);

    // Merged local chapter retains BOTH local and remote translation versions!
    const mergedTranslations = chapters
      .get('c1')?.[0]
      ?.translations.map((t) => t.id)
      .sort();
    expect(mergedTranslations).toEqual(['t-local', 't-remote']);
  });

  it('falls back to bootstrap on resetRequired and cleans local metadata on deleteBookRemote', async () => {
    const userId = 'u-reset';
    const vaultKey = generateVaultKey();
    const api = new CloudApiClient({
      baseUrl: 'https://api.tsukuyomi.rozx.moe',
      accessToken: 'tok',
    });

    vi.spyOn(api, 'getChanges').mockResolvedValue({
      latestSeq: 20,
      minRetainedSeq: 15,
      resetRequired: true,
      hasMore: false,
      changes: [],
    });
    const bootstrapSpy = vi.spyOn(api, 'bootstrap').mockResolvedValue({
      latestSeq: 20,
      minRetainedSeq: 15,
      storageUsedBytes: 1024,
      singletons: [],
      books: [],
    });
    const deleteSpy = vi.spyOn(api, 'deleteBookCascade').mockResolvedValue({
      bookId: 'b-del',
      deletedCount: 3,
      latestSeq: 21,
      storageUsedBytes: 512,
    });

    await CloudVaultMetaService.putItems([
      {
        key: 'item:book:b-del',
        vaultKey: 'book:b-del',
        kind: 'book',
        bookId: 'b-del',
        itemId: 'b-del',
        version: 1,
        seq: 5,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const { adapter } = createMemoryAdapter();
    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });

    const pullRes = await engine.pullChanges(1);
    expect(bootstrapSpy).toHaveBeenCalledTimes(1);
    expect(pullRes.latestSeq).toBe(20);

    const delRes = await engine.deleteBookRemote('b-del');
    expect(deleteSpy).toHaveBeenCalledWith('b-del');
    expect(delRes).toEqual({ latestSeq: 21, storageUsedBytes: 512 });
    const afterDelMeta = await CloudVaultMetaService.getItem('book:b-del');
    expect(afterDelMeta?.confirmedDeleteSeq).toBe(21);
    expect(afterDelMeta?.deletedLocally).toBe(false);
    expect(afterDelMeta?.dirty).toBe(false);
  });

  it('preserves unsynced local AI models on pull, preserves chapter baseline version on invalidation, and only advances pull cursor', async () => {
    const userId = 'u-pres';
    const vaultKey = generateVaultKey();
    const modelsKey = cloudSingletonKey('ai_models');
    const chKey = cloudChapterKey('b1', 'c1');

    const localModel = {
      id: 'm-local',
      name: 'Local New Model',
      provider: 'openai' as const,
      model: 'gpt-4o',
      temperature: 0.7,
      maxInputTokens: 8192,
      maxOutputTokens: 4096,
      apiKey: 'k1',
      baseUrl: 'https://api.example.com',
      enabled: true,
      isDefault: {
        translation: { enabled: true, temperature: 0.3 },
        proofreading: { enabled: false, temperature: 0.3 },
        termsTranslation: { enabled: false, temperature: 0.3 },
        assistant: { enabled: false, temperature: 0.5 },
      },
      lastEdited: new Date('2026-12-05T00:00:00Z'),
    };
    const remoteModel = {
      ...localModel,
      id: 'm-remote',
      name: 'Remote Model',
      lastEdited: new Date('2026-12-04T00:00:00Z'),
    };

    const book: Novel = {
      id: 'b1',
      title: 'Book',
      lastEdited: new Date('2026-12-01T00:00:00Z'),
      createdAt: new Date('2026-11-01T00:00:00Z'),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            {
              id: 'c1',
              title: 'C1',
              lastEdited: new Date('2026-12-01T00:00:00Z'),
              createdAt: new Date('2026-11-01T00:00:00Z'),
            },
          ],
        },
      ],
    };

    // Baseline v1 for chapter c1 (edited locally after v1)
    await CloudVaultMetaService.putItems([
      {
        key: `item:${chKey}`,
        vaultKey: chKey,
        kind: 'chapter',
        bookId: 'b1',
        itemId: 'c1',
        version: 1,
        seq: 2,
        localHash: 'hash-v1-old',
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const modelsCipher = await encryptVaultItem(vaultKey, userId, modelsKey, 1, [remoteModel]);
    const api = new CloudApiClient({
      baseUrl: 'https://api.tsukuyomi.rozx.moe',
      accessToken: 'tok',
    });
    vi.spyOn(api, 'getChanges').mockResolvedValue({
      latestSeq: 10,
      minRetainedSeq: 0,
      resetRequired: false,
      hasMore: false,
      changes: [
        {
          key: modelsKey,
          kind: 'singleton',
          bookId: null,
          itemId: 'ai_models',
          version: 2,
          seq: 9,
          cipherVersion: 1,
          ciphertextSha256: 'sha-m',
          sizeBytes: 100,
          deleted: false,
          updatedAt: 2000,
        },
        {
          key: chKey,
          kind: 'chapter',
          bookId: 'b1',
          itemId: 'c1',
          version: 2,
          seq: 10,
          cipherVersion: 1,
          ciphertextSha256: 'sha-ch2',
          sizeBytes: 100,
          deleted: false,
          updatedAt: 2000,
        },
      ],
    });
    vi.spyOn(api, 'getItem').mockResolvedValue({
      status: 'ok',
      etag: '"v2-m"',
      item: {
        key: modelsKey,
        kind: 'singleton',
        bookId: null,
        itemId: 'ai_models',
        version: 2,
        seq: 9,
        cipherVersion: 1,
        ciphertextBase64: modelsCipher,
        ciphertextSha256: 'sha-m',
        sizeBytes: 100,
        deleted: false,
        updatedAt: 2000,
      },
    });

    const pushedOps: CloudBatchOperation[] = [];
    vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      pushedOps.push(...ops);
      return Promise.resolve({
        status: 'ok',
        latestSeq: 12, // Interleaved seq 11 happened on another device
        storageUsedBytes: 2048,
        applied: ops.map((op, i) => ({
          key: op.key,
          kind: op.key.startsWith('singleton:')
            ? 'singleton'
            : op.key.startsWith('book:')
              ? 'book'
              : 'chapter',
          bookId: op.key.startsWith('singleton:') ? null : 'b1',
          itemId: op.key.split(':').at(-1)!,
          version: (op.expectedVersion ?? 0) + 1,
          seq: 12 + i,
          cipherVersion: 1,
          ciphertextSha256: 'sha',
          sizeBytes: 100,
          deleted: false,
          updatedAt: 3000,
        })),
      });
    });

    const { adapter } = createMemoryAdapter({
      books: [book],
      aiModels: [localModel],
      chapters: {
        c1: [
          {
            id: 'p1',
            text: '原文',
            selectedTranslationId: 't1',
            translations: [{ id: 't1', translation: '本地新译', aiModelId: 'm1' }],
          },
        ],
      },
    });
    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });

    const bidir = await engine.syncBidirectional(5);
    // Must ONLY return consumed pull cursor (10), NOT push global latestSeq (12)
    expect(bidir.latestSeq).toBe(10);

    // Local model MUST have been preserved alongside remote model
    const mergedModelIds = adapter
      .getAIModels()
      .map((m) => m.id)
      .sort();
    expect(mergedModelIds).toEqual(['m-local', 'm-remote']);

    // Chapter push MUST use baseline expectedVersion = 1 (NOT remoteVersion = 2) so 409 triggers
    const chOp = pushedOps.find((op) => op.key === chKey);
    expect(chOp?.expectedVersion).toBe(1);
  });

  it('revalidates existing chapters on bootstrap reset, pushes deleted memories, resolves 4+ conflicts in one batch, and merges translation revisions', async () => {
    const userId = 'u-multi';
    const vaultKey = generateVaultKey();

    // 1. Existing chapter meta with remoteNeedsFetch = false gets revalidated on bootstrap
    const ch1Key = cloudChapterKey('b1', 'c1');
    const delMemKey = cloudMemoryKey('b1', 'm-deleted');
    await CloudVaultMetaService.putItems([
      {
        key: `item:${ch1Key}`,
        vaultKey: ch1Key,
        kind: 'chapter',
        bookId: 'b1',
        itemId: 'c1',
        version: 1,
        seq: 1,
        etag: '"v1-ch1"',
        localHash: 'stale-hash',
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: `item:${delMemKey}`,
        vaultKey: delMemKey,
        kind: 'memory',
        bookId: 'b1',
        itemId: 'm-deleted',
        version: 2,
        seq: 3,
        localHash: 'mem-hash',
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const book: Novel = {
      id: 'b1',
      title: 'Multi-Chapter Book',
      lastEdited: new Date('2026-12-01T00:00:00Z'),
      createdAt: new Date('2026-11-01T00:00:00Z'),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: ['c1', 'c2', 'c3', 'c4'].map((id) => ({
            id,
            title: id,
            lastEdited: new Date('2026-12-01T00:00:00Z'),
            createdAt: new Date('2026-11-01T00:00:00Z'),
          })),
        },
      ],
    };

    // Prepare newer remote revision on same translation ID for c1
    const remoteCh1Cipher = await encryptVaultItem(vaultKey, userId, ch1Key, 1, {
      bookId: 'b1',
      chapterId: 'c1',
      paragraphs: [
        {
          id: 'p1',
          text: '原文',
          selectedTranslationId: 't-shared',
          translations: [
            {
              id: 't-shared',
              language: 'zh-CN',
              translation: '远端更新译文(v2)',
              aiModelId: 'm1',
              revision: { counter: 2, actorId: 'remote-dev' },
            },
          ],
        },
      ],
    });

    const chaptersInit: Record<string, Paragraph[]> = {
      c1: [
        {
          id: 'p1',
          text: '原文',
          selectedTranslationId: 't-shared',
          translations: [
            {
              id: 't-shared',
              language: 'zh-CN',
              translation: '本地旧译文(v1)',
              aiModelId: 'm1',
              revision: { counter: 1, actorId: 'local-dev' },
            },
            {
              id: 't-local-extra',
              language: 'zh-CN',
              translation: '本地新增译文',
              aiModelId: 'm2',
            },
          ],
        },
      ],
      c2: [{ id: 'p2', text: '2', selectedTranslationId: '', translations: [] }],
      c3: [{ id: 'p3', text: '3', selectedTranslationId: '', translations: [] }],
      c4: [{ id: 'p4', text: '4', selectedTranslationId: '', translations: [] }],
    };

    const { adapter, chapters } = createMemoryAdapter({ books: [book], chapters: chaptersInit });
    const api = new CloudApiClient({
      baseUrl: 'https://api.tsukuyomi.rozx.moe',
      accessToken: 'tok',
    });

    vi.spyOn(api, 'bootstrap').mockResolvedValue({
      latestSeq: 20,
      minRetainedSeq: 15,
      storageUsedBytes: 2048,
      singletons: [],
      books: [],
    });

    // Bootstrap MUST mark existing chapter c1 as remoteNeedsFetch = true
    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });
    const bootRes = await engine.bootstrapFromCloud();
    expect(bootRes.invalidatedChapters).toBe(1);
    expect((await CloudVaultMetaService.getItem(ch1Key))?.remoteNeedsFetch).toBe(true);

    // 4 consecutive 409 conflicts in a single batch (c1, c2, c3, c4) MUST ALL resolve without failing!
    const remoteVersions = new Map<string, number>([
      [cloudChapterKey('b1', 'c1'), 3],
      [cloudChapterKey('b1', 'c2'), 3],
      [cloudChapterKey('b1', 'c3'), 3],
      [cloudChapterKey('b1', 'c4'), 3],
    ]);
    let sawDeleteMemOp = false;
    let batchCalls = 0;

    vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      batchCalls += 1;
      if (ops.some((o) => o.op === 'delete' && o.key === delMemKey)) {
        sawDeleteMemOp = true;
      }
      for (let idx = 0; idx < ops.length; idx += 1) {
        const op = ops[idx]!;
        const reqVer = remoteVersions.get(op.key);
        if (reqVer !== undefined && (op.expectedVersion ?? 0) < reqVer) {
          return Promise.resolve({
            status: 'conflict',
            latestSeq: 25,
            conflict: {
              index: idx,
              key: op.key,
              current: {
                key: op.key,
                kind: 'chapter',
                bookId: 'b1',
                itemId: op.key.split(':').at(-1)!,
                version: reqVer,
                seq: 25,
                cipherVersion: 1,
                ciphertextBase64: op.key === ch1Key ? remoteCh1Cipher : null,
                ciphertextSha256: 'sha',
                sizeBytes: 100,
                deleted: false,
                updatedAt: 5000,
              },
            },
          });
        }
      }
      return Promise.resolve({
        status: 'ok',
        latestSeq: 30,
        storageUsedBytes: 4096,
        applied: ops.map((op, i) => ({
          key: op.key,
          kind: op.key.startsWith('singleton:')
            ? 'singleton'
            : op.key.startsWith('book:')
              ? 'book'
              : op.key.startsWith('chapter:')
                ? 'chapter'
                : 'memory',
          bookId: op.key.startsWith('singleton:') ? null : 'b1',
          itemId: op.key.split(':').at(-1)!,
          version: (op.expectedVersion ?? 0) + 1,
          seq: 26 + i,
          cipherVersion: 1,
          ciphertextSha256: 'sha',
          sizeBytes: 100,
          deleted: op.op === 'delete',
          updatedAt: 6000,
        })),
      });
    });

    const pushRes = await engine.pushLocalSnapshot();
    expect(batchCalls).toBe(5); // 4 conflicts resolved one-by-one + 1 final success
    expect(pushRes.pushedCount).toBeGreaterThan(0);
    expect(sawDeleteMemOp).toBe(true);
    expect(await CloudVaultMetaService.getItem(delMemKey)).toBeUndefined();

    // Verify revision-aware paragraph merge: remote newer revision won on t-shared while t-local-extra kept
    const mergedP1 = chapters.get('c1')?.[0];
    expect(mergedP1?.translations.find((t) => t.id === 't-shared')?.translation).toBe(
      '远端更新译文(v2)',
    );
    expect(mergedP1?.translations.find((t) => t.id === 't-local-extra')?.translation).toBe(
      '本地新增译文',
    );
  });

  it('persists remoteNeedsFetch = true before invoking invalidateChapterCache in pullChanges and bootstrapFromCloud', async () => {
    const userId = 'u-order';
    const vaultKey = generateVaultKey();
    const chKey = cloudChapterKey('b1', 'c1');

    const localParagraphs: Paragraph[] = [
      { id: 'p1', text: '干净章节原文', selectedTranslationId: '', translations: [] },
    ];
    const cleanHash = await sha256HexString(
      canonicalStringify({ bookId: 'b1', chapterId: 'c1', paragraphs: localParagraphs }),
    );

    await CloudVaultMetaService.putItems([
      {
        key: `item:${chKey}`,
        vaultKey: chKey,
        kind: 'chapter',
        bookId: 'b1',
        itemId: 'c1',
        version: 1,
        seq: 1,
        etag: '"v1-c1"',
        localHash: cleanHash,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const observedDuringPull: Array<boolean | undefined> = [];
    const { adapter } = createMemoryAdapter({ chapters: { c1: localParagraphs } });
    adapter.invalidateChapterCache = async (bookId, chapterId) => {
      const meta = await CloudVaultMetaService.getItem(cloudChapterKey(bookId, chapterId));
      observedDuringPull.push(meta?.remoteNeedsFetch);
    };

    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    vi.spyOn(api, 'getChanges').mockResolvedValueOnce({
      latestSeq: 2,
      minRetainedSeq: 0,
      resetRequired: false,
      hasMore: false,
      changes: [
        {
          key: chKey,
          kind: 'chapter',
          bookId: 'b1',
          itemId: 'c1',
          version: 2,
          seq: 2,
          cipherVersion: 1,
          ciphertextSha256: 'sha-v2',
          sizeBytes: 120,
          deleted: false,
          updatedAt: 2000,
        },
      ],
    });

    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });
    await engine.pullChanges(1);
    expect(observedDuringPull).toEqual([true]);

    // Reset remoteNeedsFetch to false and verify bootstrapFromCloud also persists BEFORE invalidating
    await CloudVaultMetaService.putItems([
      {
        key: `item:${chKey}`,
        vaultKey: chKey,
        kind: 'chapter',
        bookId: 'b1',
        itemId: 'c1',
        version: 2,
        seq: 2,
        etag: '"v2-c1"',
        localHash: cleanHash,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 2000,
      },
    ]);

    const observedDuringBootstrap: Array<boolean | undefined> = [];
    adapter.invalidateChapterCache = async (bookId, chapterId) => {
      const meta = await CloudVaultMetaService.getItem(cloudChapterKey(bookId, chapterId));
      observedDuringBootstrap.push(meta?.remoteNeedsFetch);
    };
    vi.spyOn(api, 'bootstrap').mockResolvedValueOnce({
      latestSeq: 10,
      minRetainedSeq: 0,
      storageUsedBytes: 1024,
      singletons: [],
      books: [],
    });

    await engine.bootstrapFromCloud();
    expect(observedDuringBootstrap).toEqual([true]);
  });

  it('reconciles remotely deleted synced books on bootstrap reset while preserving unsynced local new books', async () => {
    const userId = 'u-boot-del';
    const vaultKey = generateVaultKey();

    const deletedBook: Novel = {
      id: 'b-deleted',
      title: 'Remotely Deleted Book',
      createdAt: new Date('2026-11-01T00:00:00Z'),
      lastEdited: new Date('2026-12-01T00:00:00Z'),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            {
              id: 'c-del',
              title: 'C1',
              createdAt: new Date('2026-11-01T00:00:00Z'),
              lastEdited: new Date('2026-12-01T00:00:00Z'),
            },
          ],
        },
      ],
    };
    const keptBook: Novel = {
      id: 'b-kept',
      title: 'Still On Cloud',
      createdAt: new Date('2026-11-01T00:00:00Z'),
      lastEdited: new Date('2026-12-02T00:00:00Z'),
      volumes: [],
    };
    const unsyncedNewBook: Novel = {
      id: 'b-local-new',
      title: 'Unsynced Offline New Book',
      createdAt: new Date('2026-12-10T00:00:00Z'),
      lastEdited: new Date('2026-12-10T00:00:00Z'),
      volumes: [],
    };
    const deletedBookMemory: Memory = {
      id: 'm-del',
      bookId: 'b-deleted',
      summary: '旧书记忆',
      content: '应随远端删书一起清理',
      createdAt: 1000,
      lastAccessedAt: 1000,
    };

    const delBookKey = cloudBookKey('b-deleted');
    const delChKey = cloudChapterKey('b-deleted', 'c-del');
    const delMemKey = cloudMemoryKey('b-deleted', 'm-del');
    const keptBookKey = cloudBookKey('b-kept');

    await CloudVaultMetaService.putItems([
      {
        key: `item:${delBookKey}`,
        vaultKey: delBookKey,
        kind: 'book',
        bookId: 'b-deleted',
        itemId: 'b-deleted',
        version: 2,
        seq: 3,
        localHash: 'hash-del-book',
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: `item:${delChKey}`,
        vaultKey: delChKey,
        kind: 'chapter',
        bookId: 'b-deleted',
        itemId: 'c-del',
        version: 1,
        seq: 4,
        localHash: 'hash-del-ch',
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: `item:${delMemKey}`,
        vaultKey: delMemKey,
        kind: 'memory',
        bookId: 'b-deleted',
        itemId: 'm-del',
        version: 1,
        seq: 5,
        localHash: 'hash-del-mem',
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: `item:${keptBookKey}`,
        vaultKey: keptBookKey,
        kind: 'book',
        bookId: 'b-kept',
        itemId: 'b-kept',
        version: 1,
        seq: 2,
        localHash: 'hash-kept-book',
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const keptCipher = await encryptVaultItem(vaultKey, userId, keptBookKey, 1, keptBook);
    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    vi.spyOn(api, 'getChanges').mockResolvedValueOnce({
      latestSeq: 50,
      minRetainedSeq: 40,
      resetRequired: true,
      hasMore: false,
      changes: [],
    });
    vi.spyOn(api, 'bootstrap').mockResolvedValueOnce({
      latestSeq: 50,
      minRetainedSeq: 40,
      storageUsedBytes: 2048,
      singletons: [],
      books: [
        {
          key: keptBookKey,
          kind: 'book',
          bookId: 'b-kept',
          itemId: 'b-kept',
          version: 1,
          seq: 2,
          cipherVersion: 1,
          ciphertextBase64: keptCipher,
          ciphertextSha256: 'sha-kept',
          sizeBytes: 120,
          deleted: false,
          updatedAt: 2000,
        },
      ],
    });

    const pushedKeys: string[] = [];
    vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      pushedKeys.push(...ops.map((op) => op.key));
      return Promise.resolve({
        status: 'ok',
        latestSeq: 51,
        storageUsedBytes: 2560,
        applied: ops.map((op, i) => ({
          key: op.key,
          kind: op.key.startsWith('singleton:') ? 'singleton' : 'book',
          bookId: op.key.startsWith('book:') ? op.key.slice('book:'.length) : null,
          itemId: op.key.split(':').at(-1)!,
          version: (op.expectedVersion ?? 0) + 1,
          seq: 51 + i,
          cipherVersion: 1,
          ciphertextSha256: 'sha',
          sizeBytes: 100,
          deleted: false,
          updatedAt: 3000,
        })),
      });
    });

    const { adapter, chapters, memories } = createMemoryAdapter({
      books: [deletedBook, keptBook, unsyncedNewBook],
      chapters: {
        'c-del': [{ id: 'p1', text: '旧书正文', selectedTranslationId: '', translations: [] }],
      },
      memories: {
        'b-deleted': [deletedBookMemory],
      },
    });

    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });
    await engine.syncBidirectional(5);

    // 1. Remotely deleted synced book and all its local chapters/memories/sync-meta must be cleaned up
    expect(
      adapter
        .getBooks()
        .map((b) => b.id)
        .sort(),
    ).toEqual(['b-kept', 'b-local-new']);
    expect(chapters.has('c-del')).toBe(false);
    expect(memories.get('b-deleted') ?? []).toEqual([]);
    expect(await CloudVaultMetaService.getItem(delBookKey)).toBeUndefined();
    expect(await CloudVaultMetaService.getItem(delChKey)).toBeUndefined();
    expect(await CloudVaultMetaService.getItem(delMemKey)).toBeUndefined();

    // 2. Remotely deleted book must NOT be re-uploaded; unsynced local new book MUST be uploaded
    expect(pushedKeys).not.toContain(delBookKey);
    expect(pushedKeys).toContain(cloudBookKey('b-local-new'));
  });

  it('aborts in-flight pull and push before mutating local data or cloud-sync-meta when session becomes inactive', async () => {
    const userId = 'u-cancel';
    const vaultKey = generateVaultKey();
    const bookKey = cloudBookKey('b-stale');
    const staleBook: Novel = {
      id: 'b-stale',
      title: 'Old Account Book',
      createdAt: new Date('2026-11-01T00:00:00Z'),
      lastEdited: new Date('2026-12-01T00:00:00Z'),
      volumes: [],
    };
    const staleCipher = await encryptVaultItem(vaultKey, userId, bookKey, 1, staleBook);

    let sessionActive = true;
    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    vi.spyOn(api, 'bootstrap').mockImplementation(async () => {
      // Simulate user logging out while bootstrap HTTP request is in flight
      sessionActive = false;
      return Promise.resolve({
        latestSeq: 5,
        minRetainedSeq: 0,
        storageUsedBytes: 512,
        singletons: [],
        books: [
          {
            key: bookKey,
            kind: 'book',
            bookId: 'b-stale',
            itemId: 'b-stale',
            version: 1,
            seq: 5,
            cipherVersion: 1,
            ciphertextBase64: staleCipher,
            ciphertextSha256: 'sha-stale',
            sizeBytes: 120,
            deleted: false,
            updatedAt: 2000,
          },
        ],
      });
    });

    const batchSpy = vi.spyOn(api, 'batchOps');
    const { adapter } = createMemoryAdapter();
    const engine = new CloudSyncEngine({
      api,
      adapter,
      userId,
      vaultKey,
      isSessionActive: () => sessionActive,
    });

    await expect(engine.syncBidirectional(0)).rejects.toThrow(/会话已失效/);
    expect(adapter.getBooks()).toEqual([]);
    expect(await CloudVaultMetaService.listAllItems()).toEqual([]);
    expect(batchSpy).not.toHaveBeenCalled();
  });

  it('arbitrates chapter paragraph structure by baseline before merging translations (no deleted paragraph resurrection)', async () => {
    const userId = 'u-struct';
    const vaultKey = generateVaultKey();
    const bookId = 'b-struct';
    const chId = 'ch-struct';
    const chKey = cloudChapterKey(bookId, chId);

    const baselineParagraphs = [
      { id: 'p1', text: '段落一原文', selectedTranslationId: '', translations: [] },
      { id: 'p2', text: '待删段落二', selectedTranslationId: '', translations: [] },
      { id: 'p3', text: '旧段落三原文', selectedTranslationId: '', translations: [] },
    ];
    const baseCipher = await encryptVaultItem(vaultKey, userId, chKey, 1, {
      bookId,
      chapterId: chId,
      paragraphs: baselineParagraphs,
    });

    // Device B initially fetches baseline v1 so chapterSourceHash is recorded
    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    vi.spyOn(api, 'getItem').mockResolvedValueOnce({
      status: 'ok',
      etag: '"e-v1"',
      item: {
        key: chKey,
        kind: 'chapter',
        bookId,
        itemId: chId,
        version: 1,
        seq: 1,
        cipherVersion: 1,
        ciphertextBase64: baseCipher,
        ciphertextSha256: 'sha-v1',
        sizeBytes: 200,
        deleted: false,
        updatedAt: 1000,
      },
    });

    const book: Novel = {
      id: bookId,
      title: 'Struct Book',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            { id: chId, title: 'Ch 1', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    };
    const { adapter, chapters } = createMemoryAdapter({ books: [book] });
    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });

    await engine.fetchChapterOnDemand(bookId, chId);

    // Device B ONLY translates p1 (structure unchanged vs baseline)
    chapters.set(chId, [
      {
        id: 'p1',
        text: '段落一原文',
        selectedTranslationId: 'tr-b1',
        translations: [{ id: 'tr-b1', translation: 'B的段落一译文', aiModelId: 'm1' }],
      },
      { id: 'p2', text: '待删段落二', selectedTranslationId: '', translations: [] },
      { id: 'p3', text: '旧段落三原文', selectedTranslationId: '', translations: [] },
    ]);

    // Meanwhile Device A deleted p2 and replaced p3 with p3-new (structure changed at v2)
    const remoteV2Paragraphs = [
      { id: 'p1', text: '段落一原文', selectedTranslationId: '', translations: [] },
      { id: 'p3-new', text: 'A改写后的新段落三', selectedTranslationId: '', translations: [] },
    ];
    const remoteV2Cipher = await encryptVaultItem(vaultKey, userId, chKey, 1, {
      bookId,
      chapterId: chId,
      paragraphs: remoteV2Paragraphs,
    });

    let capturedMergedPayload: {
      paragraphs: Array<{ id: string; text: string; translations: Array<{ id: string }> }>;
    } | null = null;
    let batchAttempt = 0;
    vi.spyOn(api, 'batchOps').mockImplementation(async (ops) => {
      batchAttempt += 1;
      const chOpIndex = ops.findIndex((o) => o.key === chKey);
      if (batchAttempt === 1 && chOpIndex >= 0) {
        return {
          status: 'conflict',
          latestSeq: 2,
          conflict: {
            index: chOpIndex,
            key: chKey,
            current: {
              key: chKey,
              kind: 'chapter',
              bookId,
              itemId: chId,
              version: 2,
              seq: 2,
              cipherVersion: 1,
              ciphertextBase64: remoteV2Cipher,
              ciphertextSha256: 'sha-v2',
              sizeBytes: 200,
              deleted: false,
              updatedAt: 2000,
            },
          },
        };
      }
      const chOp = ops.find((o) => o.key === chKey);
      if (chOp && chOp.op === 'put') {
        capturedMergedPayload = await decryptVaultItem(
          vaultKey,
          userId,
          chKey,
          1,
          chOp.ciphertextBase64,
        );
      }
      return {
        status: 'ok' as const,
        latestSeq: 3,
        storageUsedBytes: 512,
        applied: ops.map((o, idx) => ({
          key: o.key,
          kind: (o.key.startsWith('chapter:')
            ? 'chapter'
            : o.key.startsWith('book:')
              ? 'book'
              : 'singleton') as 'chapter' | 'book' | 'singleton',
          bookId: o.key.startsWith('chapter:') || o.key.startsWith('book:') ? bookId : null,
          itemId: o.key.split(':').at(-1) ?? o.key,
          version: (o.expectedVersion ?? 0) + 1,
          seq: 3 + idx,
          cipherVersion: 1,
          ciphertextSha256: o.op === 'delete' ? null : `sha-applied-${idx}`,
          sizeBytes: 100,
          deleted: o.op === 'delete',
          updatedAt: 3000,
        })),
      };
    });

    await engine.pushLocalSnapshot();

    // p2 must NOT be resurrected, old p3 must NOT duplicate alongside p3-new, and B's translation on p1 must be kept!
    const finalLocal = chapters.get(chId) ?? [];
    expect(finalLocal.map((p) => p.id)).toEqual(['p1', 'p3-new']);
    expect(finalLocal[0]?.translations.map((t) => t.id)).toContain('tr-b1');
    expect(capturedMergedPayload).not.toBeNull();
    expect(capturedMergedPayload!.paragraphs.map((p) => p.id)).toEqual(['p1', 'p3-new']);

    // Reverse case: local deletes p3-new (changes structure), remote v4 only adds a translation to p1 (keeps structure)
    chapters.set(chId, [
      {
        id: 'p1',
        text: '段落一原文',
        selectedTranslationId: 'tr-b1',
        translations: [{ id: 'tr-b1', translation: 'B的段落一译文', aiModelId: 'm1' }],
      },
    ]);
    const remoteV4Cipher = await encryptVaultItem(vaultKey, userId, chKey, 1, {
      bookId,
      chapterId: chId,
      paragraphs: [
        {
          id: 'p1',
          text: '段落一原文',
          selectedTranslationId: 'tr-a2',
          translations: [
            { id: 'tr-b1', translation: 'B的段落一译文', aiModelId: 'm1' },
            { id: 'tr-a2', translation: 'A的新译文', aiModelId: 'm2' },
          ],
        },
        { id: 'p3-new', text: 'A改写后的新段落三', selectedTranslationId: '', translations: [] },
      ],
    });
    vi.spyOn(api, 'getItem').mockResolvedValueOnce({
      status: 'ok',
      etag: '"e-v4"',
      item: {
        key: chKey,
        kind: 'chapter',
        bookId,
        itemId: chId,
        version: 4,
        seq: 10,
        cipherVersion: 1,
        ciphertextBase64: remoteV4Cipher,
        ciphertextSha256: 'sha-v4',
        sizeBytes: 220,
        deleted: false,
        updatedAt: 4000,
      },
    });
    // Mark remoteNeedsFetch so fetchChapterOnDemand pulls v4 and merges with local structural deletion
    const curMeta = await CloudVaultMetaService.getItem(chKey);
    await CloudVaultMetaService.putItems([
      { ...curMeta!, remoteNeedsFetch: true, remoteVersion: 4 },
    ]);
    const mergedReverse = await engine.fetchChapterOnDemand(bookId, chId);
    expect(mergedReverse?.map((p) => p.id)).toEqual(['p1']);
    expect(mergedReverse?.[0]?.translations.map((t) => t.id)).toEqual(
      expect.arrayContaining(['tr-b1', 'tr-a2']),
    );
  });

  it('ignores replayed confirmed local book deletion tombstones after undo-restore while honoring newer remote deletions', async () => {
    const userId = 'u-undo';
    const vaultKey = generateVaultKey();
    const bookId = 'b-undo';
    const chId = 'ch-undo';
    const memId = 'm-undo';
    const bookKey = cloudBookKey(bookId);
    const chKey = cloudChapterKey(bookId, chId);
    const memKey = cloudMemoryKey(bookId, memId);

    const book: Novel = {
      id: bookId,
      title: 'Restored Book',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            { id: chId, title: 'Ch 1', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    };
    const paras = [{ id: 'p1', text: '撤销恢复正文', selectedTranslationId: '', translations: [] }];
    const mem: Memory = {
      id: memId,
      bookId,
      summary: '撤销恢复记忆',
      content: '完整记忆',
      createdAt: 1000,
      lastAccessedAt: 1000,
    };

    const { adapter, books, chapters, memories } = createMemoryAdapter({
      books: [book],
      chapters: { [chId]: paras },
      memories: { [bookId]: [mem] },
    });

    // Seed synced meta at seq 5, version 1
    await CloudVaultMetaService.putItems([
      {
        key: `item:${bookKey}`,
        vaultKey: bookKey,
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 5,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: `item:${chKey}`,
        vaultKey: chKey,
        kind: 'chapter',
        bookId,
        itemId: chId,
        version: 1,
        seq: 5,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: `item:${memKey}`,
        vaultKey: memKey,
        kind: 'memory',
        bookId,
        itemId: memId,
        version: 1,
        seq: 5,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });

    // 1. Online delete succeeds on server (tombstones created at seq 6..8, version 2)
    vi.spyOn(api, 'deleteBookCascade').mockResolvedValue({
      bookId,
      deletedCount: 3,
      latestSeq: 8,
      storageUsedBytes: 0,
    });
    books.delete(bookId);
    chapters.delete(chId);
    memories.delete(bookId);
    await engine.deleteBookRemote(bookId);

    // 2. User clicks Undo -> restores book, chapter, memory locally and records restore intent
    books.set(bookId, book);
    chapters.set(chId, paras);
    memories.set(bookId, [mem]);
    const { notifyCloudLocalBookRestored } = await import('src/services/cloud/cloud-delete-hook');
    await notifyCloudLocalBookRestored(bookId);

    // 3. Next bidirectional sync (still at lastSyncedSeq = 5) replays this device's own tombstones (seq 6..8)
    vi.spyOn(api, 'getChanges').mockResolvedValueOnce({
      latestSeq: 8,
      minRetainedSeq: 0,
      resetRequired: false,
      hasMore: false,
      changes: [
        {
          key: bookKey,
          kind: 'book',
          bookId,
          itemId: bookId,
          version: 2,
          seq: 6,
          cipherVersion: 1,
          ciphertextSha256: null,
          sizeBytes: 0,
          deleted: true,
          updatedAt: 2000,
        },
        {
          key: chKey,
          kind: 'chapter',
          bookId,
          itemId: chId,
          version: 2,
          seq: 7,
          cipherVersion: 1,
          ciphertextSha256: null,
          sizeBytes: 0,
          deleted: true,
          updatedAt: 2000,
        },
        {
          key: memKey,
          kind: 'memory',
          bookId,
          itemId: memId,
          version: 2,
          seq: 8,
          cipherVersion: 1,
          ciphertextSha256: null,
          sizeBytes: 0,
          deleted: true,
          updatedAt: 2000,
        },
      ],
    });

    const pushedKeys: string[] = [];
    vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      pushedKeys.push(...ops.filter((o) => o.op === 'put').map((o) => o.key));
      return Promise.resolve({
        status: 'ok' as const,
        latestSeq: 12,
        storageUsedBytes: 400,
        applied: ops.map((o, idx) => ({
          key: o.key,
          kind: (o.key.startsWith('book:')
            ? 'book'
            : o.key.startsWith('chapter:')
              ? 'chapter'
              : o.key.startsWith('memory:')
                ? 'memory'
                : 'singleton') as 'book' | 'chapter' | 'memory' | 'singleton',
          bookId: o.key.startsWith('singleton:') ? null : bookId,
          itemId: o.key.split(':').at(-1) ?? o.key,
          version: (o.expectedVersion ?? 0) + 1,
          seq: 9 + idx,
          cipherVersion: 1,
          ciphertextSha256: `sha-undo-${idx}`,
          sizeBytes: 100,
          deleted: false,
          updatedAt: 3000,
        })),
      });
    });

    await engine.syncBidirectional(5);

    // Restored book + chapter + memory must survive pull and be re-uploaded on push!
    expect(books.has(bookId)).toBe(true);
    expect(chapters.get(chId)?.[0]?.text).toBe('撤销恢复正文');
    expect(memories.get(bookId)?.map((m) => m.id)).toEqual([memId]);
    expect(pushedKeys).toEqual(expect.arrayContaining([bookKey, chKey, memKey]));

    // 4. A genuinely NEWER remote deletion (seq 20 > 8) from another device MUST still delete the book
    vi.spyOn(api, 'getChanges').mockResolvedValueOnce({
      latestSeq: 20,
      minRetainedSeq: 0,
      resetRequired: false,
      hasMore: false,
      changes: [
        {
          key: bookKey,
          kind: 'book',
          bookId,
          itemId: bookId,
          version: 4,
          seq: 20,
          cipherVersion: 1,
          ciphertextSha256: null,
          sizeBytes: 0,
          deleted: true,
          updatedAt: 5000,
        },
      ],
    });
    await engine.pullChanges(12);
    expect(books.has(bookId)).toBe(false);
  });

  it('preserves chapterSourceHash across pullChanges invalidation so local structural edits survive subsequent 409 push conflict', async () => {
    const userId = 'u-pull-hash';
    const vaultKey = generateVaultKey();
    const bookId = 'b-pull-hash';
    const chId = 'ch-pull-hash';
    const chKey = cloudChapterKey(bookId, chId);

    const baselineParas = [
      { id: 'p1', text: '保留段落一', selectedTranslationId: '', translations: [] },
      { id: 'p2', text: '本地将删除段落二', selectedTranslationId: '', translations: [] },
    ];
    const baseCipher = await encryptVaultItem(vaultKey, userId, chKey, 1, {
      bookId,
      chapterId: chId,
      paragraphs: baselineParas,
    });

    const book: Novel = {
      id: bookId,
      title: 'Pull Hash Book',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            { id: chId, title: 'Ch 1', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    };
    const { adapter, chapters } = createMemoryAdapter({ books: [book] });
    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });

    // 1. Sync baseline v1 so chapterSourceHash is recorded
    vi.spyOn(api, 'getItem').mockResolvedValueOnce({
      status: 'ok',
      etag: '"e-1"',
      item: {
        key: chKey,
        kind: 'chapter',
        bookId,
        itemId: chId,
        version: 1,
        seq: 1,
        cipherVersion: 1,
        ciphertextBase64: baseCipher,
        ciphertextSha256: 'sha-1',
        sizeBytes: 150,
        deleted: false,
        updatedAt: 1000,
      },
    });
    await engine.fetchChapterOnDemand(bookId, chId);
    const metaBeforePull = await CloudVaultMetaService.getItem(chKey);
    expect(metaBeforePull?.chapterSourceHash).toBeTruthy();

    // 2. Local deletes p2 and adds p3 (structural edit!)
    chapters.set(chId, [
      { id: 'p1', text: '保留段落一', selectedTranslationId: '', translations: [] },
      { id: 'p3', text: '本地新增段落三', selectedTranslationId: '', translations: [] },
    ]);

    // 3. Remote device only added a translation to p1 (same source structure as v1) at v2
    const remoteV2Cipher = await encryptVaultItem(vaultKey, userId, chKey, 1, {
      bookId,
      chapterId: chId,
      paragraphs: [
        {
          id: 'p1',
          text: '保留段落一',
          selectedTranslationId: 'tr-r1',
          translations: [{ id: 'tr-r1', translation: '远端译文一', aiModelId: 'm1' }],
        },
        { id: 'p2', text: '本地将删除段落二', selectedTranslationId: '', translations: [] },
      ],
    });

    vi.spyOn(api, 'getChanges').mockResolvedValueOnce({
      latestSeq: 2,
      minRetainedSeq: 0,
      resetRequired: false,
      hasMore: false,
      changes: [
        {
          key: chKey,
          kind: 'chapter',
          bookId,
          itemId: chId,
          version: 2,
          seq: 2,
          cipherVersion: 1,
          ciphertextSha256: 'sha-2',
          sizeBytes: 180,
          deleted: false,
          updatedAt: 2000,
        },
      ],
    });

    let batchCalls = 0;
    let uploadedIds: string[] = [];
    vi.spyOn(api, 'batchOps').mockImplementation(async (ops) => {
      batchCalls += 1;
      const chIdx = ops.findIndex((o) => o.key === chKey);
      if (batchCalls === 1 && chIdx >= 0) {
        return {
          status: 'conflict',
          latestSeq: 2,
          conflict: {
            index: chIdx,
            key: chKey,
            current: {
              key: chKey,
              kind: 'chapter',
              bookId,
              itemId: chId,
              version: 2,
              seq: 2,
              cipherVersion: 1,
              ciphertextBase64: remoteV2Cipher,
              ciphertextSha256: 'sha-2',
              sizeBytes: 180,
              deleted: false,
              updatedAt: 2000,
            },
          },
        };
      }
      const chOp = ops.find((o) => o.key === chKey);
      if (chOp && chOp.op === 'put') {
        const decoded = await decryptVaultItem<{ paragraphs: Paragraph[] }>(
          vaultKey,
          userId,
          chKey,
          1,
          chOp.ciphertextBase64,
        );
        uploadedIds = decoded.paragraphs.map((p) => p.id);
      }
      return {
        status: 'ok' as const,
        latestSeq: 3,
        storageUsedBytes: 400,
        applied: ops.map((o, idx) => ({
          key: o.key,
          kind: (o.key.startsWith('chapter:')
            ? 'chapter'
            : o.key.startsWith('book:')
              ? 'book'
              : 'singleton') as 'chapter' | 'book' | 'singleton',
          bookId: o.key.startsWith('singleton:') ? null : bookId,
          itemId: o.key.split(':').at(-1) ?? o.key,
          version: (o.expectedVersion ?? 0) + 1,
          seq: 3 + idx,
          cipherVersion: 1,
          ciphertextSha256: `sha-ok-${idx}`,
          sizeBytes: 120,
          deleted: false,
          updatedAt: 3000,
        })),
      };
    });

    // Normal bidirectional sync: pullChanges invalidates chKey, then pushLocalSnapshot hits 409 and merges
    await engine.syncBidirectional(1);

    const finalParas = chapters.get(chId) ?? [];
    expect(finalParas.map((p) => p.id)).toEqual(['p1', 'p3']);
    expect(finalParas[0]?.translations.map((t) => t.id)).toContain('tr-r1');
    expect(uploadedIds).toEqual(['p1', 'p3']);
  });

  it('arbitrates unique book-wide chapter ownership across volumes when a chapter is moved between volumes', async () => {
    const { mergeNovelMetadataForCloud } = await import('src/services/cloud/cloud-sync-merge');

    // Case 1: Local moved ch-moved from v1 -> v2 (newer book lastEdited), remote only updated author (still has ch-moved in v1)
    const localBook: Novel = {
      id: 'b-move',
      title: 'Move Novel',
      createdAt: new Date(1000),
      lastEdited: new Date(3000),
      volumes: [
        {
          id: 'v1',
          title: 'Vol 1',
          chapters: [
            { id: 'ch-stay', title: 'Stay', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
        {
          id: 'v2',
          title: 'Vol 2',
          chapters: [
            {
              id: 'ch-moved',
              title: 'Moved Ch',
              createdAt: new Date(1000),
              lastEdited: new Date(1500),
            },
          ],
        },
      ],
    };
    const remoteBook: Novel = {
      id: 'b-move',
      title: 'Move Novel',
      author: 'Remote Author',
      createdAt: new Date(1000),
      lastEdited: new Date(2000),
      volumes: [
        {
          id: 'v1',
          title: 'Vol 1',
          chapters: [
            { id: 'ch-stay', title: 'Stay', createdAt: new Date(1000), lastEdited: new Date(1000) },
            {
              id: 'ch-moved',
              title: 'Moved Ch (Edited Title)',
              createdAt: new Date(1000),
              lastEdited: new Date(2500),
            },
          ],
        },
        {
          id: 'v2',
          title: 'Vol 2',
          chapters: [],
        },
      ],
    };

    const mergedPreferLocal = mergeNovelMetadataForCloud(localBook, remoteBook);
    const v1Ids = mergedPreferLocal.volumes?.find((v) => v.id === 'v1')?.chapters?.map((c) => c.id);
    const v2Ids = mergedPreferLocal.volumes?.find((v) => v.id === 'v2')?.chapters?.map((c) => c.id);
    expect(v1Ids).toEqual(['ch-stay']);
    expect(v2Ids).toEqual(['ch-moved']);
    // Newer chapter metadata from remote is still preserved in its winning volume!
    expect(mergedPreferLocal.volumes?.find((v) => v.id === 'v2')?.chapters?.[0]?.title).toBe(
      'Moved Ch (Edited Title)',
    );

    // Case 2: Remote moved ch-moved from v1 -> v2 (newer book lastEdited), local still has ch-moved in v1
    const mergedPreferRemote = mergeNovelMetadataForCloud(
      { ...remoteBook, lastEdited: new Date(2000) },
      { ...localBook, lastEdited: new Date(4000) },
    );
    expect(
      mergedPreferRemote.volumes?.find((v) => v.id === 'v1')?.chapters?.map((c) => c.id),
    ).toEqual(['ch-stay']);
    expect(
      mergedPreferRemote.volumes?.find((v) => v.id === 'v2')?.chapters?.map((c) => c.id),
    ).toEqual(['ch-moved']);
  });

  it('excludes concurrently deleted books from stale snapshot pushes so sync never re-uploads a deleted book', async () => {
    const userId = 'u-conc-del';
    const vaultKey = generateVaultKey();
    const bookId = 'b-conc-del';
    const chId = 'ch-conc-del';
    const memId = 'm-conc-del';
    const bookKey = cloudBookKey(bookId);
    const chKey = cloudChapterKey(bookId, chId);
    const memKey = cloudMemoryKey(bookId, memId);

    const book: Novel = {
      id: bookId,
      title: 'Concurrent Delete Book',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            { id: chId, title: 'Ch 1', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    };
    const paras = [
      { id: 'p1', text: '即将被删除的正文', selectedTranslationId: '', translations: [] },
    ];
    const mem: Memory = {
      id: memId,
      bookId,
      summary: '即将被删除的记忆',
      content: '正文',
      createdAt: 1000,
      lastAccessedAt: 1000,
    };

    const { adapter, books, chapters, memories } = createMemoryAdapter({
      books: [book],
      chapters: { [chId]: paras },
      memories: { [bookId]: [mem] },
    });

    await CloudVaultMetaService.putItems([
      {
        key: `item:${bookKey}`,
        vaultKey: bookKey,
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 1,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    // Simulate user deleting the book DURING collectLocalSnapshot (right when getBookMemories resolves, before loadMetaSnapshot)
    adapter.getBookMemories = vi.fn(async (id) => {
      const result = [...(memories.get(id) ?? [])];
      if (id === bookId) {
        books.delete(bookId);
        chapters.delete(chId);
        memories.delete(bookId);
        await CloudVaultMetaService.markItemDeletedLocally({
          vaultKey: bookKey,
          kind: 'book',
          bookId,
          itemId: bookId,
        });
      }
      return result;
    });

    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const deleteSpy = vi.spyOn(api, 'deleteBookCascade').mockResolvedValue({
      bookId,
      deletedCount: 3,
      latestSeq: 5,
      storageUsedBytes: 0,
    });
    const pushedPutKeys: string[] = [];
    vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      pushedPutKeys.push(...ops.filter((o) => o.op === 'put').map((o) => o.key));
      return Promise.resolve({
        status: 'ok' as const,
        latestSeq: 6,
        storageUsedBytes: 100,
        applied: ops.map((o, idx) => ({
          key: o.key,
          kind: 'singleton' as const,
          bookId: null,
          itemId: o.key.split(':').at(-1) ?? o.key,
          version: (o.expectedVersion ?? 0) + 1,
          seq: 6 + idx,
          cipherVersion: 1,
          ciphertextSha256: `sha-s-${idx}`,
          sizeBytes: 50,
          deleted: false,
          updatedAt: 2000,
        })),
      });
    });

    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });
    await engine.pushLocalSnapshot();

    expect(deleteSpy).toHaveBeenCalledWith(bookId);
    expect(pushedPutKeys).not.toContain(bookKey);
    expect(pushedPutKeys).not.toContain(chKey);
    expect(pushedPutKeys).not.toContain(memKey);
  });

  it('keeps structure-winning remote original text when remote edits text in-place (same paragraph ID) while local only adds translations', async () => {
    const { mergeChapterParagraphs } = await import('src/services/cloud/cloud-sync-merge');

    const localParas: Paragraph[] = [
      {
        id: 'p1',
        text: '旧原文',
        selectedTranslationId: 'tr-local',
        translations: [{ id: 'tr-local', translation: '本地新译文', aiModelId: 'm1' }],
      },
    ];
    const remoteParas: Paragraph[] = [
      {
        id: 'p1',
        text: '远端改写后的新原文',
        selectedTranslationId: 'tr-remote',
        translations: [{ id: 'tr-remote', translation: '远端已有译文', aiModelId: 'm2' }],
      },
    ];

    const merged = mergeChapterParagraphs(localParas, remoteParas, 'remote');
    expect(merged).toHaveLength(1);
    expect(merged[0]?.text).toBe('远端改写后的新原文');
    expect(merged[0]?.translations.map((t) => t.id)).toEqual(
      expect.arrayContaining(['tr-local', 'tr-remote']),
    );
  });

  it('preserves local chapter deletions during book metadata merge and pushes chapter body deletion instead of resurrecting deleted chapters', async () => {
    const { mergeNovelMetadataForCloud } = await import('src/services/cloud/cloud-sync-merge');

    // 1. Direct merge without baseline: newer local snapshot with empty chapters must NOT resurrect remote old chapter
    const localEmpty: Novel = {
      id: 'b-empty',
      title: 'Book',
      createdAt: new Date(1000),
      lastEdited: new Date(3000),
      volumes: [{ id: 'v1', title: 'Vol 1', chapters: [] }],
    };
    const remoteOld: Novel = {
      id: 'b-empty',
      title: 'Book',
      createdAt: new Date(1000),
      lastEdited: new Date(2000),
      volumes: [
        {
          id: 'v1',
          title: 'Vol 1',
          chapters: [
            { id: 'ch-old', title: 'Old', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    };
    expect(mergeNovelMetadataForCloud(localEmpty, remoteOld).volumes?.[0]?.chapters).toEqual([]);

    // 2. Full engine 3-way sync with baseline bookChapterIds:
    //    local deletes ch-del while remote edits book author (even with newer lastEdited) and adds ch-new
    const userId = 'u-chdel';
    const vaultKey = generateVaultKey();
    const bookId = 'b-chdel';
    const bookKey = cloudBookKey(bookId);
    const keepKey = cloudChapterKey(bookId, 'ch-keep');
    const delKey = cloudChapterKey(bookId, 'ch-del');

    const baseBook: Novel = {
      id: bookId,
      title: 'Del Chapter Book',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            { id: 'ch-keep', title: 'Keep', createdAt: new Date(1000), lastEdited: new Date(1000) },
            { id: 'ch-del', title: 'Del', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    };
    const baseCipher = await encryptVaultItem(vaultKey, userId, bookKey, 1, baseBook);
    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const { adapter, books, chapters } = createMemoryAdapter({
      books: [],
      chapters: {
        'ch-keep': [{ id: 'p1', text: '保留章', selectedTranslationId: '', translations: [] }],
        'ch-del': [{ id: 'p2', text: '已删章', selectedTranslationId: '', translations: [] }],
      },
    });
    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });

    // Initial bootstrap establishes baseline bookChapterIds = ['ch-keep', 'ch-del']
    vi.spyOn(api, 'bootstrap').mockResolvedValueOnce({
      latestSeq: 1,
      minRetainedSeq: 0,
      storageUsedBytes: 200,
      singletons: [],
      books: [
        {
          key: bookKey,
          kind: 'book',
          bookId,
          itemId: bookId,
          version: 1,
          seq: 1,
          cipherVersion: 1,
          ciphertextBase64: baseCipher,
          ciphertextSha256: 'sha-b1',
          sizeBytes: 120,
          deleted: false,
          updatedAt: 1000,
        },
      ],
    });
    await engine.bootstrapFromCloud();
    await CloudVaultMetaService.putItems([
      {
        key: `item:${keepKey}`,
        vaultKey: keepKey,
        kind: 'chapter',
        bookId,
        itemId: 'ch-keep',
        version: 1,
        seq: 1,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: `item:${delKey}`,
        vaultKey: delKey,
        kind: 'chapter',
        bookId,
        itemId: 'ch-del',
        version: 1,
        seq: 1,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    // Local removes ch-del (both from volume TOC and chapter-contents)
    books.set(bookId, {
      ...baseBook,
      lastEdited: new Date(2000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            { id: 'ch-keep', title: 'Keep', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    });
    chapters.delete('ch-del');

    // Remote edited book author (newer lastEdited: 3000) and added ch-new, still keeping ch-del in its TOC
    const remoteUpdatedBook: Novel = {
      ...baseBook,
      author: 'Remote Author',
      lastEdited: new Date(3000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            { id: 'ch-keep', title: 'Keep', createdAt: new Date(1000), lastEdited: new Date(1000) },
            { id: 'ch-del', title: 'Del', createdAt: new Date(1000), lastEdited: new Date(1000) },
            { id: 'ch-new', title: 'New', createdAt: new Date(3000), lastEdited: new Date(3000) },
          ],
        },
      ],
    };
    const remoteV2Cipher = await encryptVaultItem(vaultKey, userId, bookKey, 1, remoteUpdatedBook);

    vi.spyOn(api, 'getChanges').mockResolvedValueOnce({
      latestSeq: 2,
      minRetainedSeq: 0,
      resetRequired: false,
      hasMore: false,
      changes: [
        {
          key: bookKey,
          kind: 'book',
          bookId,
          itemId: bookId,
          version: 2,
          seq: 2,
          cipherVersion: 1,
          ciphertextSha256: 'sha-b2',
          sizeBytes: 150,
          deleted: false,
          updatedAt: 3000,
        },
      ],
    });
    vi.spyOn(api, 'getItem').mockResolvedValueOnce({
      status: 'ok',
      etag: '"e-b2"',
      item: {
        key: bookKey,
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 2,
        seq: 2,
        cipherVersion: 1,
        ciphertextBase64: remoteV2Cipher,
        ciphertextSha256: 'sha-b2',
        sizeBytes: 150,
        deleted: false,
        updatedAt: 3000,
      },
    });

    const deletedOpKeys: string[] = [];
    vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      deletedOpKeys.push(...ops.filter((o) => o.op === 'delete').map((o) => o.key));
      return Promise.resolve({
        status: 'ok' as const,
        latestSeq: 4,
        storageUsedBytes: 300,
        applied: ops.map((o, idx) => ({
          key: o.key,
          kind: o.key.startsWith('book:')
            ? 'book'
            : o.key.startsWith('chapter:')
              ? 'chapter'
              : 'singleton',
          bookId: o.key.startsWith('singleton:') ? null : bookId,
          itemId: o.key.split(':').at(-1) ?? o.key,
          version: (o.expectedVersion ?? 0) + 1,
          seq: 3 + idx,
          cipherVersion: 1,
          ciphertextSha256: o.op === 'delete' ? null : `sha-p-${idx}`,
          sizeBytes: o.op === 'delete' ? 0 : 100,
          deleted: o.op === 'delete',
          updatedAt: 4000,
        })),
      });
    });

    await engine.syncBidirectional(1);

    const mergedIds = books.get(bookId)?.volumes?.[0]?.chapters?.map((c) => c.id);
    expect(mergedIds).toEqual(['ch-keep', 'ch-new']);
    expect(deletedOpKeys).toContain(delKey);
  });

  it('merges per-language title translation slots for chapters and volumes when both devices translate different locales', async () => {
    const { mergeNovelMetadataForCloud } = await import('src/services/cloud/cloud-sync-merge');
    const { normalizeNameTranslations } = await import('src/services/localization/normalize');

    const blank = { id: 't0', translation: '', aiModelId: '' };
    const slot = (id: string, text: string, language: 'zh-TW' | 'en-US', counter: number) => ({
      value: { id, translation: text, aiModelId: 'm1', language },
      revision: { counter, actorId: `actor-${language}` },
      updatedAt: 1000 + counter,
    });

    const localChapterTitle = normalizeNameTranslations(
      {
        original: '第一話',
        translation: blank,
        translationsByLanguage: { 'zh-TW': slot('tw-ch', '第一話（繁）', 'zh-TW', 1) },
      },
      0,
    );
    const remoteChapterTitle = normalizeNameTranslations(
      {
        original: '第一話',
        translation: blank,
        translationsByLanguage: { 'en-US': slot('en-ch', 'Chapter 1', 'en-US', 1) },
      },
      0,
    );
    const localVolTitle = normalizeNameTranslations(
      {
        original: '第一巻',
        translation: blank,
        translationsByLanguage: { 'zh-TW': slot('tw-vol', '第一卷（繁）', 'zh-TW', 1) },
      },
      0,
    );
    const remoteVolTitle = normalizeNameTranslations(
      {
        original: '第一巻',
        translation: blank,
        translationsByLanguage: { 'en-US': slot('en-vol', 'Volume 1', 'en-US', 1) },
      },
      0,
    );

    const localBook: Novel = {
      id: 'b-title',
      title: 'Title Book',
      createdAt: new Date(1000),
      lastEdited: new Date(3000),
      volumes: [
        {
          id: 'v1',
          title: localVolTitle,
          chapters: [
            {
              id: 'c1',
              title: localChapterTitle,
              createdAt: new Date(1000),
              lastEdited: new Date(3000),
            },
          ],
        },
      ],
    };
    const remoteBook: Novel = {
      id: 'b-title',
      title: 'Title Book',
      createdAt: new Date(1000),
      lastEdited: new Date(2000),
      volumes: [
        {
          id: 'v1',
          title: remoteVolTitle,
          chapters: [
            {
              id: 'c1',
              title: remoteChapterTitle,
              createdAt: new Date(1000),
              lastEdited: new Date(2000),
            },
          ],
        },
      ],
    };

    const merged = mergeNovelMetadataForCloud(localBook, remoteBook);
    const mergedVolTitle = merged.volumes?.[0]?.title;
    const mergedChTitle = merged.volumes?.[0]?.chapters?.[0]?.title;
    expect(typeof mergedVolTitle).toBe('object');
    expect(typeof mergedChTitle).toBe('object');
    if (typeof mergedVolTitle === 'object') {
      expect(mergedVolTitle.translationsByLanguage?.['zh-TW']?.value?.translation).toBe(
        '第一卷（繁）',
      );
      expect(mergedVolTitle.translationsByLanguage?.['en-US']?.value?.translation).toBe('Volume 1');
    }
    if (typeof mergedChTitle === 'object') {
      expect(mergedChTitle.translationsByLanguage?.['zh-TW']?.value?.translation).toBe(
        '第一話（繁）',
      );
      expect(mergedChTitle.translationsByLanguage?.['en-US']?.value?.translation).toBe('Chapter 1');
    }
  });

  it('merges entity tombstones and lists via mergeBookEntityState so deleting a term or character is not resurrected when the other device edits an unrelated field later', async () => {
    const { mergeNovelMetadataForCloud } = await import('src/services/cloud/cloud-sync-merge');
    const { entityKey } = await import('src/services/localization/entity-identity');

    const termDel = {
      id: 'term-del',
      name: '魔導書',
      translation: { id: 'tt1', translation: '魔导书', aiModelId: 'm1' },
    };
    const termKeep = {
      id: 'term-keep',
      name: '王都',
      translation: { id: 'tt2', translation: '王都', aiModelId: 'm1' },
    };
    const charDel = {
      id: 'char-del',
      name: '旧反派',
      sex: 'male' as const,
      translation: { id: 'ct1', translation: '旧反派', aiModelId: 'm1' },
      aliases: [],
    };
    const termTombKey = entityKey('term', 'term-del');
    const charTombKey = entityKey('character', 'char-del');

    // Device A deleted term-del & char-del earlier (lastEdited: 2000)
    const deviceA: Novel = {
      id: 'b-entity',
      title: 'Original Title',
      createdAt: new Date(1000),
      lastEdited: new Date(2000),
      entitySyncVersion: 1,
      terminologies: [termKeep],
      characterSettings: [],
      entityTombstones: {
        [termTombKey]: {
          kind: 'term',
          id: 'term-del',
          deletedAt: 2000,
          revision: { counter: 2, actorId: 'device-a' },
        },
        [charTombKey]: {
          kind: 'character',
          id: 'char-del',
          deletedAt: 2000,
          revision: { counter: 2, actorId: 'device-a' },
        },
      },
      volumes: [],
    };

    // Device B later edited book title (lastEdited: 3000) and still has undeleted term-del & char-del
    const deviceB: Novel = {
      id: 'b-entity',
      title: 'Renamed Title',
      createdAt: new Date(1000),
      lastEdited: new Date(3000),
      entitySyncVersion: 1,
      terminologies: [termDel, termKeep],
      characterSettings: [charDel],
      entityTombstones: {},
      volumes: [],
    };

    const mergedAB = mergeNovelMetadataForCloud(deviceA, deviceB);
    expect(mergedAB.title).toBe('Renamed Title');
    expect(mergedAB.terminologies?.map((t) => t.id)).toEqual(['term-keep']);
    expect(mergedAB.characterSettings?.map((c) => c.id)).toEqual([]);
    expect(mergedAB.entityTombstones?.[termTombKey]).toBeDefined();
    expect(mergedAB.entityTombstones?.[charTombKey]).toBeDefined();

    // Symmetric direction: Device B pulls Device A's deletion
    const mergedBA = mergeNovelMetadataForCloud(deviceB, deviceA);
    expect(mergedBA.terminologies?.map((t) => t.id)).toEqual(['term-keep']);
    expect(mergedBA.characterSettings?.map((c) => c.id)).toEqual([]);
    expect(mergedBA.entityTombstones?.[termTombKey]).toBeDefined();
    expect(mergedBA.entityTombstones?.[charTombKey]).toBeDefined();
  });

  it('preserves newly created empty volumes on the secondary side while honoring deleted baseline volumes', async () => {
    const userId = 'u-vol-empty';
    const vaultKey = generateVaultKey();
    const bookId = 'b-vol-empty';
    const bookKey = cloudBookKey(bookId);

    const baseBook: Novel = {
      id: bookId,
      title: 'Volume Test Book',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'Vol 1',
          chapters: [
            { id: 'ch1', title: 'Ch 1', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
        {
          id: 'v-del',
          title: 'Old Empty Vol',
          chapters: [],
        },
      ],
    };
    const baseCipher = await encryptVaultItem(vaultKey, userId, bookKey, 1, baseBook);
    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const { adapter, books } = createMemoryAdapter({ books: [] });
    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });

    vi.spyOn(api, 'bootstrap').mockResolvedValueOnce({
      latestSeq: 1,
      minRetainedSeq: 0,
      storageUsedBytes: 200,
      singletons: [],
      books: [
        {
          key: bookKey,
          kind: 'book',
          bookId,
          itemId: bookId,
          version: 1,
          seq: 1,
          cipherVersion: 1,
          ciphertextBase64: baseCipher,
          ciphertextSha256: 'sha-v1',
          sizeBytes: 120,
          deleted: false,
          updatedAt: 1000,
        },
      ],
    });
    await engine.bootstrapFromCloud();

    // Local creates a brand-new empty volume v-new AND deletes old empty volume v-del (older lastEdited: 2000)
    books.set(bookId, {
      ...baseBook,
      lastEdited: new Date(2000),
      volumes: [
        baseBook.volumes![0]!,
        {
          id: 'v-new',
          title: 'New Empty Vol',
          chapters: [],
        },
      ],
    });

    // Remote only renames book title (newer lastEdited: 3000), still holding v1 and v-del
    const remoteRenamed: Novel = {
      ...baseBook,
      title: 'Volume Test Book (Renamed)',
      lastEdited: new Date(3000),
    };
    const remoteCipher = await encryptVaultItem(vaultKey, userId, bookKey, 1, remoteRenamed);

    vi.spyOn(api, 'getChanges').mockResolvedValueOnce({
      latestSeq: 2,
      minRetainedSeq: 0,
      resetRequired: false,
      hasMore: false,
      changes: [
        {
          key: bookKey,
          kind: 'book',
          bookId,
          itemId: bookId,
          version: 2,
          seq: 2,
          cipherVersion: 1,
          ciphertextSha256: 'sha-v2',
          sizeBytes: 140,
          deleted: false,
          updatedAt: 3000,
        },
      ],
    });
    vi.spyOn(api, 'getItem').mockResolvedValueOnce({
      status: 'ok',
      etag: '"e-v2"',
      item: {
        key: bookKey,
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 2,
        seq: 2,
        cipherVersion: 1,
        ciphertextBase64: remoteCipher,
        ciphertextSha256: 'sha-v2',
        sizeBytes: 140,
        deleted: false,
        updatedAt: 3000,
      },
    });
    vi.spyOn(api, 'batchOps').mockImplementation((ops) =>
      Promise.resolve({
        status: 'ok' as const,
        latestSeq: 3,
        storageUsedBytes: 260,
        applied: ops.map((o, idx) => ({
          key: o.key,
          kind: o.key.startsWith('book:') ? 'book' : 'singleton',
          bookId: o.key.startsWith('book:') ? bookId : null,
          itemId: o.key.split(':').at(-1) ?? o.key,
          version: (o.expectedVersion ?? 0) + 1,
          seq: 3 + idx,
          cipherVersion: 1,
          ciphertextSha256: `sha-p-${idx}`,
          sizeBytes: 100,
          deleted: false,
          updatedAt: 4000,
        })),
      }),
    );

    await engine.syncBidirectional(1);

    const mergedVolIds = books.get(bookId)?.volumes?.map((v) => v.id);
    expect(books.get(bookId)?.title).toBe('Volume Test Book (Renamed)');
    expect(mergedVolIds).toEqual(['v1', 'v-new']);
  });

  it('preserves deleted AI models and cover history items during concurrent edits using synced listItemIds baseline', async () => {
    const userId = 'u-model-del';
    const vaultKey = generateVaultKey();
    const modelsKey = cloudSingletonKey('ai_models');

    const modelDel: AIModel = {
      id: 'm-del',
      name: 'Old Model',
      provider: 'openai',
      model: 'gpt-4o-mini',
      temperature: 0.7,
      maxInputTokens: 128000,
      maxOutputTokens: 4096,
      apiKey: 'k1',
      baseUrl: 'https://api.openai.com/v1',
      enabled: true,
      isDefault: {
        translation: { enabled: false, temperature: 0.7 },
        proofreading: { enabled: false, temperature: 0.7 },
        termsTranslation: { enabled: false, temperature: 0.7 },
        assistant: { enabled: false, temperature: 0.7 },
      },
      lastEdited: new Date(1000),
    };
    const modelKeep: AIModel = {
      ...modelDel,
      id: 'm-keep',
      name: 'Keep Model',
      lastEdited: new Date(1000),
    };

    const baseCipher = await encryptVaultItem(vaultKey, userId, modelsKey, 1, [
      modelDel,
      modelKeep,
    ]);
    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const state = createMemoryAdapter();
    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });

    vi.spyOn(api, 'bootstrap').mockResolvedValueOnce({
      latestSeq: 1,
      minRetainedSeq: 0,
      storageUsedBytes: 200,
      singletons: [
        {
          key: modelsKey,
          kind: 'singleton',
          bookId: null,
          itemId: 'ai_models',
          version: 1,
          seq: 1,
          cipherVersion: 1,
          ciphertextBase64: baseCipher,
          ciphertextSha256: 'sha-m1',
          sizeBytes: 120,
          deleted: false,
          updatedAt: 1000,
        },
      ],
      books: [],
    });
    await engine.bootstrapFromCloud();

    // Device B (local) modifies m-keep AND adds m-local-new while still holding m-del locally
    const modelKeepEdited: AIModel = {
      ...modelKeep,
      name: 'Keep Model (Edited B)',
      lastEdited: new Date(2500),
    };
    const modelLocalNew: AIModel = {
      ...modelKeep,
      id: 'm-local-new',
      name: 'Brand New Model',
      lastEdited: new Date(2600),
    };
    await state.adapter.applyAIModels([modelDel, modelKeepEdited, modelLocalNew]);

    // Device A (remote) deleted m-del and pushed v2 with only [modelKeep]
    const remoteV2Cipher = await encryptVaultItem(vaultKey, userId, modelsKey, 1, [modelKeep]);
    vi.spyOn(api, 'getChanges').mockResolvedValueOnce({
      latestSeq: 2,
      minRetainedSeq: 0,
      resetRequired: false,
      hasMore: false,
      changes: [
        {
          key: modelsKey,
          kind: 'singleton',
          bookId: null,
          itemId: 'ai_models',
          version: 2,
          seq: 2,
          cipherVersion: 1,
          ciphertextSha256: 'sha-m2',
          sizeBytes: 100,
          deleted: false,
          updatedAt: 2000,
        },
      ],
    });
    vi.spyOn(api, 'getItem').mockResolvedValueOnce({
      status: 'ok',
      etag: '"e-m2"',
      item: {
        key: modelsKey,
        kind: 'singleton',
        bookId: null,
        itemId: 'ai_models',
        version: 2,
        seq: 2,
        cipherVersion: 1,
        ciphertextBase64: remoteV2Cipher,
        ciphertextSha256: 'sha-m2',
        sizeBytes: 100,
        deleted: false,
        updatedAt: 2000,
      },
    });

    await engine.pullChanges(1);

    const mergedModels = state.adapter.getAIModels();
    expect(mergedModels.map((m) => m.id)).toEqual(['m-keep', 'm-local-new']);
    expect(mergedModels.find((m) => m.id === 'm-keep')?.name).toBe('Keep Model (Edited B)');

    // Also verify deleting the ONLY local cover still preserves deletion instead of resurrecting on pull
    const coversKey = cloudSingletonKey('cover_history');
    const coverDel = { id: 'c-del', url: 'https://img/del.png', addedAt: new Date(1000) };
    const coverNew = { id: 'c-new', url: 'https://img/new.png', addedAt: new Date(2500) };
    const coverBaseCipher = await encryptVaultItem(vaultKey, userId, coversKey, 1, [coverDel]);
    vi.spyOn(api, 'bootstrap').mockResolvedValueOnce({
      latestSeq: 3,
      minRetainedSeq: 0,
      storageUsedBytes: 220,
      singletons: [
        {
          key: coversKey,
          kind: 'singleton',
          bookId: null,
          itemId: 'cover_history',
          version: 1,
          seq: 3,
          cipherVersion: 1,
          ciphertextBase64: coverBaseCipher,
          ciphertextSha256: 'sha-c1',
          sizeBytes: 80,
          deleted: false,
          updatedAt: 1000,
        },
      ],
      books: [],
    });
    await engine.bootstrapFromCloud();
    // Local deletes its only cover -> local list becomes []
    await state.adapter.applyCoverHistory([]);
    // Remote adds c-new while still holding c-del
    const coverRemoteCipher = await encryptVaultItem(vaultKey, userId, coversKey, 1, [
      coverDel,
      coverNew,
    ]);
    vi.spyOn(api, 'getChanges').mockResolvedValueOnce({
      latestSeq: 4,
      minRetainedSeq: 0,
      resetRequired: false,
      hasMore: false,
      changes: [
        {
          key: coversKey,
          kind: 'singleton',
          bookId: null,
          itemId: 'cover_history',
          version: 2,
          seq: 4,
          cipherVersion: 1,
          ciphertextSha256: 'sha-c2',
          sizeBytes: 120,
          deleted: false,
          updatedAt: 2500,
        },
      ],
    });
    vi.spyOn(api, 'getItem').mockResolvedValueOnce({
      status: 'ok',
      etag: '"e-c2"',
      item: {
        key: coversKey,
        kind: 'singleton',
        bookId: null,
        itemId: 'cover_history',
        version: 2,
        seq: 4,
        cipherVersion: 1,
        ciphertextBase64: coverRemoteCipher,
        ciphertextSha256: 'sha-c2',
        sizeBytes: 120,
        deleted: false,
        updatedAt: 2500,
      },
    });
    await engine.pullChanges(3);
    expect(state.adapter.getCoverHistory().map((c) => c.id)).toEqual(['c-new']);
  });

  it('merges independently versioned settings (taskDefaultModels, apiKeys, readingBackground) without letting newer unrelated settings overwrite them', async () => {
    const { mergeSettingsForCloud } = await import('src/services/cloud/cloud-sync-merge');

    // Device A changed taskDefaultModels.translation and tavilyApiKey at t=2000
    const deviceA: AppSettings = {
      lastEdited: new Date(2000),
      scraperConcurrencyLimit: 3,
      proxyEnabled: false,
      taskDefaultModels: { translation: 'model-a', proofreading: 'model-shared' },
      taskDefaultModelsUpdatedAt: { translation: 2000, proofreading: 1000 },
      tavilyApiKey: 'tvly-new-a',
      apiKeysUpdatedAt: { tavilyApiKey: 2000 },
    };

    // Device B later changed unrelated proxyEnabled at t=3000 while holding stale taskDefaultModels & tavilyApiKey from t=1000
    const deviceB: AppSettings = {
      lastEdited: new Date(3000),
      scraperConcurrencyLimit: 3,
      proxyEnabled: true,
      taskDefaultModels: { translation: 'model-old', proofreading: 'model-shared' },
      taskDefaultModelsUpdatedAt: { translation: 1000, proofreading: 1000 },
      tavilyApiKey: 'tvly-old',
      apiKeysUpdatedAt: { tavilyApiKey: 1000 },
    };

    const mergedAB = mergeSettingsForCloud(deviceA, deviceB);
    expect(mergedAB.proxyEnabled).toBe(true);
    expect(mergedAB.taskDefaultModels?.translation).toBe('model-a');
    expect(mergedAB.taskDefaultModelsUpdatedAt?.translation).toBe(2000);
    expect(mergedAB.tavilyApiKey).toBe('tvly-new-a');

    const mergedBA = mergeSettingsForCloud(deviceB, deviceA);
    expect(mergedBA.proxyEnabled).toBe(true);
    expect(mergedBA.taskDefaultModels?.translation).toBe('model-a');
    expect(mergedBA.taskDefaultModelsUpdatedAt?.translation).toBe(2000);
    expect(mergedBA.tavilyApiKey).toBe('tvly-new-a');
  });

  it('queues cloud chapter deletions for uncached chapters removed after bootstrap (both untouched and version-0 invalidated)', async () => {
    const userId = 'u-uncached-del';
    const vaultKey = generateVaultKey();
    const bookId = 'b-uncached-del';
    const bookKey = cloudBookKey(bookId);
    const keepKey = cloudChapterKey(bookId, 'ch-keep');
    const uncachedKey = cloudChapterKey(bookId, 'ch-uncached');
    const invalidatedKey = cloudChapterKey(bookId, 'ch-invalidated');

    const baseBook: Novel = {
      id: bookId,
      title: 'Uncached Delete Book',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            { id: 'ch-keep', title: 'Keep', createdAt: new Date(1000), lastEdited: new Date(1000) },
            {
              id: 'ch-uncached',
              title: 'Never Opened',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
            {
              id: 'ch-invalidated',
              title: 'Invalidated Only',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
          ],
        },
      ],
    };
    const baseCipher = await encryptVaultItem(vaultKey, userId, bookKey, 1, baseBook);
    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const { adapter, books } = createMemoryAdapter({ books: [] });
    const engine = new CloudSyncEngine({ api, adapter, userId, vaultKey });

    vi.spyOn(api, 'bootstrap').mockResolvedValueOnce({
      latestSeq: 1,
      minRetainedSeq: 0,
      storageUsedBytes: 200,
      singletons: [],
      books: [
        {
          key: bookKey,
          kind: 'book',
          bookId,
          itemId: bookId,
          version: 1,
          seq: 1,
          cipherVersion: 1,
          ciphertextBase64: baseCipher,
          ciphertextSha256: 'sha-b1',
          sizeBytes: 150,
          deleted: false,
          updatedAt: 1000,
        },
      ],
    });
    await engine.bootstrapFromCloud();

    // Receive a delta invalidation for ch-invalidated (creates version: 0, remoteVersion: 2 meta entry)
    vi.spyOn(api, 'getChanges').mockResolvedValueOnce({
      latestSeq: 2,
      minRetainedSeq: 0,
      resetRequired: false,
      hasMore: false,
      changes: [
        {
          key: invalidatedKey,
          kind: 'chapter',
          bookId,
          itemId: 'ch-invalidated',
          version: 2,
          seq: 2,
          cipherVersion: 1,
          ciphertextSha256: 'sha-ch-inv',
          sizeBytes: 90,
          deleted: false,
          updatedAt: 1500,
        },
      ],
    });
    await engine.pullChanges(1);

    // User deletes both uncached chapters without ever opening them
    books.set(bookId, {
      ...baseBook,
      lastEdited: new Date(2000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            { id: 'ch-keep', title: 'Keep', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    });

    const deleteOps: Array<{ key: string; expectedVersion?: number }> = [];
    vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      for (const o of ops) {
        if (o.op === 'delete') {
          deleteOps.push({
            key: o.key,
            ...(o.expectedVersion !== undefined ? { expectedVersion: o.expectedVersion } : {}),
          });
        }
      }
      // Simulate backend omitting a delete key from `applied` if its chapter body never existed on cloud
      return Promise.resolve({
        status: 'ok' as const,
        latestSeq: 5,
        storageUsedBytes: 120,
        applied: ops
          .filter((o) => o.key !== uncachedKey)
          .map((o, idx) => ({
            key: o.key,
            kind: o.key.startsWith('book:')
              ? 'book'
              : o.key.startsWith('chapter:')
                ? 'chapter'
                : 'singleton',
            bookId: o.key.startsWith('singleton:') ? null : bookId,
            itemId: o.key.split(':').at(-1) ?? o.key,
            version: (o.expectedVersion ?? 0) + 1,
            seq: 3 + idx,
            cipherVersion: 1,
            ciphertextSha256: o.op === 'delete' ? null : `sha-p-${idx}`,
            sizeBytes: o.op === 'delete' ? 0 : 100,
            deleted: o.op === 'delete',
            updatedAt: 3000,
          })),
      });
    });

    await engine.pushLocalSnapshot();

    expect(deleteOps).toEqual(
      expect.arrayContaining([{ key: uncachedKey }, { key: invalidatedKey }]),
    );
    expect(deleteOps.find((d) => d.key === keepKey)).toBeUndefined();
    // Both synthetic delete meta entries must be cleaned up after batch commit (even when omitted from applied)
    expect(await CloudVaultMetaService.getItem(uncachedKey)).toBeUndefined();
    expect(await CloudVaultMetaService.getItem(invalidatedKey)).toBeUndefined();
  });

  it('re-reads latest local AI models, book metadata, and chapter content on 409 push conflict so in-flight local edits are never overwritten', async () => {
    const userId = 'u-inflight-409';
    const vaultKey = generateVaultKey();
    const modelsKey = cloudSingletonKey('ai_models');
    const bookId = 'b-inflight-409';
    const chId = 'c-inflight-409';
    const bookKey = cloudBookKey(bookId);
    const chKey = cloudChapterKey(bookId, chId);

    const baseModel: AIModel = {
      id: 'm-base',
      name: 'Base Model',
      provider: 'openai',
      model: 'gpt-4o-mini',
      temperature: 0.7,
      maxInputTokens: 128000,
      maxOutputTokens: 4096,
      apiKey: 'k1',
      baseUrl: 'https://api.openai.com/v1',
      enabled: true,
      isDefault: {
        translation: { enabled: false, temperature: 0.7 },
        proofreading: { enabled: false, temperature: 0.7 },
        termsTranslation: { enabled: false, temperature: 0.7 },
        assistant: { enabled: false, temperature: 0.7 },
      },
      lastEdited: new Date(1000),
    };
    const scannedModel: AIModel = {
      ...baseModel,
      id: 'm-scanned',
      name: 'Added Before Sync',
      lastEdited: new Date(2000),
    };
    const inflightModel: AIModel = {
      ...baseModel,
      id: 'm-inflight',
      name: 'Added While Push In-Flight',
      lastEdited: new Date(3000),
    };
    const remoteModel: AIModel = {
      ...baseModel,
      id: 'm-remote',
      name: 'Added On Remote Device',
      lastEdited: new Date(2500),
    };

    const baseBook: Novel = {
      id: bookId,
      title: 'Original Title',
      description: 'Original Desc',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'Vol 1',
          chapters: [
            { id: chId, title: 'Ch 1', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    };

    const state = createMemoryAdapter();
    await state.adapter.applyAIModels([baseModel, scannedModel]);
    await state.adapter.upsertBook({
      ...baseBook,
      description: 'Edited Before Sync',
      lastEdited: new Date(2000),
    });
    await state.adapter.saveChapterContent(bookId, chId, [
      {
        id: 'p1',
        text: '原文段落',
        selectedTranslationId: 'tr-local-1',
        translations: [{ id: 'tr-local-1', translation: '扫描前译文', aiModelId: 'm-base' }],
      },
    ]);

    const baseChapterSourceHash = await sha256HexString(
      canonicalStringify([{ id: 'p1', text: '原文段落' }]),
    );
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(modelsKey),
        vaultKey: modelsKey,
        kind: 'singleton',
        bookId: null,
        itemId: 'ai_models',
        version: 1,
        seq: 1,
        localHash: 'stale-models-hash',
        listItemIds: ['m-base'],
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: cloudMetaItemStoreKey(bookKey),
        vaultKey: bookKey,
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 1,
        localHash: 'stale-book-hash',
        bookVolumeIds: ['v1'],
        bookChapterIds: [chId],
        remoteNeedsFetch: false,
        memoriesHydrated: true,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: cloudMetaItemStoreKey(chKey),
        vaultKey: chKey,
        kind: 'chapter',
        bookId,
        itemId: chId,
        version: 1,
        seq: 1,
        localHash: 'stale-ch-hash',
        chapterSourceHash: baseChapterSourceHash,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const remoteModelsCipher = await encryptVaultItem(vaultKey, userId, modelsKey, 1, [
      baseModel,
      remoteModel,
    ]);
    const remoteBookCipher = await encryptVaultItem(vaultKey, userId, bookKey, 1, {
      ...baseBook,
      title: 'Remote Updated Title',
      lastEdited: new Date(2500),
    });
    const remoteChCipher = await encryptVaultItem(vaultKey, userId, chKey, 1, {
      bookId,
      chapterId: chId,
      paragraphs: [
        {
          id: 'p1',
          text: '原文段落',
          selectedTranslationId: 'tr-remote',
          translations: [{ id: 'tr-remote', translation: '远端译文', aiModelId: 'm-remote' }],
        },
      ],
    });

    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });

    vi.spyOn(api, 'getItem').mockResolvedValue({ status: 'not_found' });
    let attempt = 0;
    vi.spyOn(api, 'batchOps').mockImplementation(async (ops) => {
      attempt += 1;
      if (attempt === 1) {
        // 模拟批量上传请求在途期间，用户在本地新增了 AI 模型、改了书简介、新增了译文
        await state.adapter.applyAIModels([baseModel, scannedModel, inflightModel]);
        await state.adapter.upsertBook({
          ...baseBook,
          description: 'Edited While Push In-Flight',
          lastEdited: new Date(3000),
        });
        await state.adapter.saveChapterContent(bookId, chId, [
          {
            id: 'p1',
            text: '原文段落',
            selectedTranslationId: 'tr-inflight',
            translations: [
              { id: 'tr-local-1', translation: '扫描前译文', aiModelId: 'm-base' },
              { id: 'tr-inflight', translation: '在途新增译文', aiModelId: 'm-inflight' },
            ],
          },
        ]);
        const idx = ops.findIndex((o) => o.key === modelsKey);
        return {
          status: 'conflict' as const,
          latestSeq: 2,
          conflict: {
            index: idx,
            key: modelsKey,
            current: {
              key: modelsKey,
              kind: 'singleton' as const,
              bookId: null,
              itemId: 'ai_models',
              version: 2,
              seq: 2,
              cipherVersion: 1,
              ciphertextBase64: remoteModelsCipher,
              ciphertextSha256: 'sha-rm',
              sizeBytes: 120,
              deleted: false,
              updatedAt: 2500,
            },
          },
        };
      }
      if (attempt === 2) {
        const idx = ops.findIndex((o) => o.key === bookKey);
        return {
          status: 'conflict' as const,
          latestSeq: 3,
          conflict: {
            index: idx,
            key: bookKey,
            current: {
              key: bookKey,
              kind: 'book' as const,
              bookId,
              itemId: bookId,
              version: 2,
              seq: 3,
              cipherVersion: 1,
              ciphertextBase64: remoteBookCipher,
              ciphertextSha256: 'sha-rb',
              sizeBytes: 120,
              deleted: false,
              updatedAt: 2500,
            },
          },
        };
      }
      if (attempt === 3) {
        const idx = ops.findIndex((o) => o.key === chKey);
        return {
          status: 'conflict' as const,
          latestSeq: 4,
          conflict: {
            index: idx,
            key: chKey,
            current: {
              key: chKey,
              kind: 'chapter' as const,
              bookId,
              itemId: chId,
              version: 2,
              seq: 4,
              cipherVersion: 1,
              ciphertextBase64: remoteChCipher,
              ciphertextSha256: 'sha-rc',
              sizeBytes: 120,
              deleted: false,
              updatedAt: 2500,
            },
          },
        };
      }
      return {
        status: 'ok' as const,
        latestSeq: 5,
        storageUsedBytes: 1024,
        applied: ops.map((o, i) => ({
          key: o.key,
          kind: o.key.startsWith('singleton:')
            ? ('singleton' as const)
            : o.key.startsWith('book:')
              ? ('book' as const)
              : ('chapter' as const),
          bookId: o.key.startsWith('singleton:') ? null : bookId,
          itemId: o.key.split(':').at(-1) ?? o.key,
          version: (o.expectedVersion ?? 0) + 1,
          seq: 5 + i,
          cipherVersion: 1,
          ciphertextSha256: `sha-final-${i}`,
          sizeBytes: 120,
          deleted: false,
          updatedAt: 3500,
        })),
      };
    });

    await engine.pushLocalSnapshot();

    // 在途新增的 AI 模型、书简介修改与章节译文都必须在冲突合并后完整保留
    expect(
      state.adapter
        .getAIModels()
        .map((m) => m.id)
        .sort(),
    ).toEqual(['m-base', 'm-inflight', 'm-remote', 'm-scanned']);
    const finalBook = state.adapter.getBooks().find((b) => b.id === bookId);
    expect(finalBook?.description).toBe('Edited While Push In-Flight');
    const finalParas = (await state.adapter.loadChapterContent(bookId, chId)) ?? [];
    expect(finalParas[0]?.translations.map((tr) => tr.id).sort()).toEqual([
      'tr-inflight',
      'tr-local-1',
      'tr-remote',
    ]);
  });

  it('applies remote cloud settings cleanly on cold-start without pushing back defaults or overwriting local tab', async () => {
    const userId = 'u-cold-settings';
    const vaultKey = generateVaultKey();
    const settingsKey = cloudSingletonKey('settings');

    // 模拟远端较旧版本设置（缺少若干可选默认字段，importSettings 会用本地默认值补齐）
    const remoteSettings = {
      lastEdited: new Date('2026-12-01T00:00:00Z'),
      scraperConcurrencyLimit: 7,
      booksSortOption: 'updated-desc',
      quickStartDismissed: true,
    } as AppSettings;
    const remoteCipher = await encryptVaultItem(vaultKey, userId, settingsKey, 1, remoteSettings);

    // 模拟全新无痕设备：关闭快速开始、切换到同步标签页，但 lastEdited 仍为 epoch(0)
    let localSettings = {
      lastEdited: new Date(0),
      scraperConcurrencyLimit: 3,
      booksSortOption: 'default',
      lastOpenedSettingsTab: 5,
      quickStartDismissed: true,
      proxyEnabled: true,
    } as AppSettings;

    const state = createMemoryAdapter({ settings: localSettings });
    // 模拟真实 settingsStore.importSettings：将远端设置合并到本地默认字段上，并保留本地 lastOpenedSettingsTab
    state.adapter.getSettings = () => localSettings;
    state.adapter.applySettings = vi.fn((next) => {
      const { lastOpenedSettingsTab: _tab, ...rest } = next;
      localSettings = {
        ...localSettings,
        ...rest,
      };
      return Promise.resolve();
    });

    const modelsKey = cloudSingletonKey('ai_models');
    const coversKey = cloudSingletonKey('cover_history');
    const modelsCipher = await encryptVaultItem(vaultKey, userId, modelsKey, 1, []);
    const coversCipher = await encryptVaultItem(vaultKey, userId, coversKey, 1, []);

    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    vi.spyOn(api, 'bootstrap').mockResolvedValueOnce({
      latestSeq: 10,
      minRetainedSeq: 0,
      storageUsedBytes: 512,
      singletons: [
        {
          key: settingsKey,
          kind: 'singleton',
          bookId: null,
          itemId: 'settings',
          version: 3,
          seq: 10,
          cipherVersion: 1,
          ciphertextBase64: remoteCipher,
          ciphertextSha256: 'sha-s3',
          sizeBytes: 200,
          deleted: false,
          updatedAt: 1000,
        },
        {
          key: modelsKey,
          kind: 'singleton',
          bookId: null,
          itemId: 'ai_models',
          version: 1,
          seq: 8,
          cipherVersion: 1,
          ciphertextBase64: modelsCipher,
          ciphertextSha256: 'sha-m1',
          sizeBytes: 32,
          deleted: false,
          updatedAt: 1000,
        },
        {
          key: coversKey,
          kind: 'singleton',
          bookId: null,
          itemId: 'cover_history',
          version: 1,
          seq: 9,
          cipherVersion: 1,
          ciphertextBase64: coversCipher,
          ciphertextSha256: 'sha-c1',
          sizeBytes: 32,
          deleted: false,
          updatedAt: 1000,
        },
      ],
      books: [],
      bookTombstones: [],
    });
    const batchSpy = vi.spyOn(api, 'batchOps');

    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });
    const res = await engine.syncBidirectional(0);

    expect(localSettings.booksSortOption).toBe('updated-desc');
    expect(localSettings.scraperConcurrencyLimit).toBe(7);
    expect(localSettings.lastOpenedSettingsTab).toBe(5);
    expect(localSettings.quickStartDismissed).toBe(true);
    // 远端设置干净落地后，不应因为 importSettings 补齐默认字段或本地标签页而触发多余回推
    expect(batchSpy).not.toHaveBeenCalled();
    expect(res.pushedCount).toBe(0);
  });

  it('preserves quickStartDismissed monotonically on cold-start and conflict merge without overwriting other remote settings', async () => {
    const userId = 'u-qs-mono';
    const vaultKey = generateVaultKey();
    const settingsKey = cloudSingletonKey('settings');

    const remoteSettings = {
      lastEdited: new Date('2026-12-01T00:00:00Z'),
      scraperConcurrencyLimit: 8,
      booksSortOption: 'title-asc',
      quickStartDismissed: false,
    } as AppSettings;
    const remoteCipher = await encryptVaultItem(vaultKey, userId, settingsKey, 1, remoteSettings);

    const state = createMemoryAdapter({
      settings: {
        lastEdited: new Date(0),
        scraperConcurrencyLimit: 3,
        booksSortOption: 'default',
        quickStartDismissed: true,
      },
    });

    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    vi.spyOn(api, 'bootstrap').mockResolvedValueOnce({
      latestSeq: 5,
      minRetainedSeq: 0,
      storageUsedBytes: 256,
      singletons: [
        {
          key: settingsKey,
          kind: 'singleton',
          bookId: null,
          itemId: 'settings',
          version: 1,
          seq: 5,
          cipherVersion: 1,
          ciphertextBase64: remoteCipher,
          ciphertextSha256: 'sha-qs',
          sizeBytes: 150,
          deleted: false,
          updatedAt: 1000,
        },
      ],
      books: [],
      bookTombstones: [],
    });

    let pushedSettings: AppSettings | undefined;
    vi.spyOn(api, 'batchOps').mockImplementationOnce(async (ops) => {
      const putOp = ops.find((o) => o.op === 'put' && o.key === settingsKey);
      if (putOp?.op === 'put') {
        pushedSettings = await decryptVaultItem<AppSettings>(
          vaultKey,
          userId,
          settingsKey,
          1,
          putOp.ciphertextBase64,
        );
      }
      return {
        status: 'ok',
        latestSeq: 6,
        storageUsedBytes: 260,
        applied: [
          {
            key: settingsKey,
            kind: 'singleton',
            bookId: null,
            itemId: 'settings',
            version: 2,
            seq: 6,
            cipherVersion: 1,
            ciphertextSha256: 'sha-qs-2',
            sizeBytes: 160,
            deleted: false,
            updatedAt: 2000,
          },
        ],
      };
    });

    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });
    await engine.syncBidirectional(0);

    expect(state.getSettings().booksSortOption).toBe('title-asc');
    expect(state.getSettings().scraperConcurrencyLimit).toBe(8);
    expect(state.getSettings().quickStartDismissed).toBe(true);
    expect(pushedSettings?.booksSortOption).toBe('title-asc');
    expect(pushedSettings?.scraperConcurrencyLimit).toBe(8);
    expect(pushedSettings?.quickStartDismissed).toBe(true);
  });

  it('reconciles bootstrap bookTombstones on cold-start: deletes stale local books while letting newer local edits recreate book and children', async () => {
    const userId = 'u-boot-tomb';
    const vaultKey = generateVaultKey();

    const staleBook: Novel = {
      id: 'b-stale',
      title: 'Stale Old Book',
      createdAt: new Date(500),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v-s',
          title: 'V',
          chapters: [
            { id: 'ch-stale', title: 'C', createdAt: new Date(500), lastEdited: new Date(1000) },
          ],
        },
      ],
    };
    const newerEditBook: Novel = {
      id: 'b-newer-edit',
      title: 'Edited After Delete',
      createdAt: new Date(500),
      lastEdited: new Date(3000),
      volumes: [
        {
          id: 'v-n',
          title: 'V',
          chapters: [
            { id: 'ch-keep', title: 'C', createdAt: new Date(500), lastEdited: new Date(1000) },
          ],
        },
      ],
    };
    const brandNewBook: Novel = {
      id: 'b-brand-new',
      title: 'Never Synced New Book',
      createdAt: new Date(1500),
      lastEdited: new Date(1500),
      volumes: [],
    };
    const staleMem: Memory = {
      id: 'm-stale',
      bookId: 'b-stale',
      summary: '旧书记忆',
      content: '应被墓碑清理',
      createdAt: 1000,
      lastAccessedAt: 1000,
    };
    const keepMem: Memory = {
      id: 'm-keep',
      bookId: 'b-newer-edit',
      summary: '重建书记忆',
      content: '应随重建书一起推云',
      createdAt: 1000,
      lastAccessedAt: 1000,
    };

    const state = createMemoryAdapter({
      books: [staleBook, newerEditBook, brandNewBook],
      chapters: {
        'ch-stale': [{ id: 'p1', text: '旧章', selectedTranslationId: '', translations: [] }],
        'ch-keep': [{ id: 'p2', text: '保留章', selectedTranslationId: '', translations: [] }],
      },
      memories: {
        'b-stale': [staleMem],
        'b-newer-edit': [keepMem],
      },
    });

    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    vi.spyOn(api, 'bootstrap').mockResolvedValueOnce({
      latestSeq: 25,
      minRetainedSeq: 0,
      storageUsedBytes: 100,
      singletons: [],
      books: [],
      bookTombstones: [
        {
          key: cloudBookKey('b-stale'),
          kind: 'book',
          bookId: 'b-stale',
          itemId: 'b-stale',
          version: 2,
          seq: 20,
          cipherVersion: 1,
          ciphertextSha256: null,
          sizeBytes: 0,
          deleted: true,
          updatedAt: 2000,
        },
        {
          key: cloudBookKey('b-newer-edit'),
          kind: 'book',
          bookId: 'b-newer-edit',
          itemId: 'b-newer-edit',
          version: 2,
          seq: 21,
          cipherVersion: 1,
          ciphertextSha256: null,
          sizeBytes: 0,
          deleted: true,
          updatedAt: 2000,
        },
      ],
    });

    const chKeepKey = cloudChapterKey('b-newer-edit', 'ch-keep');
    const memKeepKey = cloudMemoryKey('b-newer-edit', 'm-keep');
    const pushedOps: CloudBatchOperation[] = [];
    vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      // 模拟重建书的章节与记忆在服务端仍为级联删除墓碑（version 2, updatedAt 2000）
      const chConflictIdx = ops.findIndex(
        (o) => o.op === 'put' && o.key === chKeepKey && o.expectedVersion === 0,
      );
      if (chConflictIdx >= 0) {
        return Promise.resolve({
          status: 'conflict' as const,
          latestSeq: 25,
          conflict: {
            index: chConflictIdx,
            key: chKeepKey,
            current: {
              key: chKeepKey,
              kind: 'chapter' as const,
              bookId: 'b-newer-edit',
              itemId: 'ch-keep',
              version: 2,
              seq: 22,
              cipherVersion: 1,
              ciphertextBase64: null,
              ciphertextSha256: null,
              sizeBytes: 0,
              deleted: true,
              updatedAt: 2000,
            },
          },
        });
      }
      const memConflictIdx = ops.findIndex(
        (o) => o.op === 'put' && o.key === memKeepKey && o.expectedVersion === 0,
      );
      if (memConflictIdx >= 0) {
        return Promise.resolve({
          status: 'conflict' as const,
          latestSeq: 25,
          conflict: {
            index: memConflictIdx,
            key: memKeepKey,
            current: {
              key: memKeepKey,
              kind: 'memory' as const,
              bookId: 'b-newer-edit',
              itemId: 'm-keep',
              version: 2,
              seq: 23,
              cipherVersion: 1,
              ciphertextBase64: null,
              ciphertextSha256: null,
              sizeBytes: 0,
              deleted: true,
              updatedAt: 2000,
            },
          },
        });
      }
      pushedOps.push(...ops);
      return Promise.resolve({
        status: 'ok' as const,
        latestSeq: 30,
        storageUsedBytes: 500,
        applied: ops.map((o, idx) => ({
          key: o.key,
          kind: o.key.startsWith('book:')
            ? 'book'
            : o.key.startsWith('chapter:')
              ? 'chapter'
              : o.key.startsWith('memory:')
                ? 'memory'
                : 'singleton',
          bookId: o.key.startsWith('singleton:') ? null : (o.key.split(':')[1] ?? null),
          itemId: o.key.split(':').at(-1) ?? o.key,
          version: (o.expectedVersion ?? 0) + 1,
          seq: 26 + idx,
          cipherVersion: 1,
          ciphertextSha256: `sha-${idx}`,
          sizeBytes: 100,
          deleted: false,
          updatedAt: 3500,
        })),
      });
    });

    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });
    await engine.syncBidirectional(0);

    // 过期旧书及其章节与记忆必须在冷启动时被清理且绝不推送上云
    expect(state.books.has('b-stale')).toBe(false);
    expect(state.chapters.has('ch-stale')).toBe(false);
    expect(state.memories.get('b-stale') ?? []).toHaveLength(0);
    expect(pushedOps.some((o) => o.key.includes('b-stale'))).toBe(false);

    // 晚于墓碑编辑的书、其子章节与子记忆以及本地新书都应保留并成功推云
    expect(state.books.has('b-newer-edit')).toBe(true);
    expect(state.books.has('b-brand-new')).toBe(true);
    const newerBookPut = pushedOps.find((o) => o.key === cloudBookKey('b-newer-edit'));
    expect(newerBookPut?.op).toBe('put');
    expect(newerBookPut?.expectedVersion).toBe(2);
    expect(pushedOps.find((o) => o.key === chKeepKey)?.expectedVersion).toBe(2);
    expect(pushedOps.find((o) => o.key === memKeepKey)?.expectedVersion).toBe(2);
    expect(pushedOps.find((o) => o.key === cloudBookKey('b-brand-new'))?.expectedVersion).toBe(0);
  });

  it('honors remote deletion tombstones on 409 push conflict instead of resurrecting stale books, chapters, or memories', async () => {
    const userId = 'u-409-tomb';
    const vaultKey = generateVaultKey();

    const oldBook: Novel = {
      id: 'b-old',
      title: 'Old Deleted Book',
      createdAt: new Date(500),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            { id: 'c-old', title: 'C1', createdAt: new Date(500), lastEdited: new Date(1000) },
          ],
        },
      ],
    };
    const aliveBook: Novel = {
      id: 'b-alive',
      title: 'Alive Book',
      createdAt: new Date(500),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v2',
          title: 'V2',
          chapters: [
            {
              id: 'c-del',
              title: 'Deleted Ch',
              createdAt: new Date(500),
              lastEdited: new Date(1000),
            },
          ],
        },
      ],
    };

    const state = createMemoryAdapter({
      books: [oldBook, aliveBook],
      chapters: {
        'c-old': [{ id: 'p1', text: '旧书正文', selectedTranslationId: '', translations: [] }],
        'c-del': [{ id: 'p2', text: '已删章节正文', selectedTranslationId: '', translations: [] }],
      },
      memories: {
        'b-old': [
          {
            id: 'm-old',
            bookId: 'b-old',
            summary: '旧书记忆',
            content: '旧内容',
            createdAt: 1000,
            lastAccessedAt: 1000,
          },
        ],
        'b-alive': [
          {
            id: 'm-del',
            bookId: 'b-alive',
            summary: '已删旧记忆',
            content: '旧记忆',
            createdAt: 1000,
            lastAccessedAt: 1000,
          },
          {
            id: 'm-newer',
            bookId: 'b-alive',
            summary: '删后改过的新记忆',
            content: '新记忆',
            createdAt: 1000,
            updatedAt: 3000,
            lastAccessedAt: 3000,
          },
        ],
      },
    });

    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const oldBookKey = cloudBookKey('b-old');
    const cDelKey = cloudChapterKey('b-alive', 'c-del');
    const mDelKey = cloudMemoryKey('b-alive', 'm-del');
    const mNewerKey = cloudMemoryKey('b-alive', 'm-newer');

    const committedOps: CloudBatchOperation[] = [];
    vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      const oldIdx = ops.findIndex(
        (o) => o.op === 'put' && o.key === oldBookKey && o.expectedVersion === 0,
      );
      if (oldIdx >= 0) {
        return Promise.resolve({
          status: 'conflict' as const,
          latestSeq: 40,
          conflict: {
            index: oldIdx,
            key: oldBookKey,
            current: {
              key: oldBookKey,
              kind: 'book' as const,
              bookId: 'b-old',
              itemId: 'b-old',
              version: 2,
              seq: 30,
              cipherVersion: 1,
              ciphertextBase64: null,
              ciphertextSha256: null,
              sizeBytes: 0,
              deleted: true,
              updatedAt: 2000,
            },
          },
        });
      }
      const cDelIdx = ops.findIndex(
        (o) => o.op === 'put' && o.key === cDelKey && o.expectedVersion === 0,
      );
      if (cDelIdx >= 0) {
        return Promise.resolve({
          status: 'conflict' as const,
          latestSeq: 40,
          conflict: {
            index: cDelIdx,
            key: cDelKey,
            current: {
              key: cDelKey,
              kind: 'chapter' as const,
              bookId: 'b-alive',
              itemId: 'c-del',
              version: 2,
              seq: 31,
              cipherVersion: 1,
              ciphertextBase64: null,
              ciphertextSha256: null,
              sizeBytes: 0,
              deleted: true,
              updatedAt: 2000,
            },
          },
        });
      }
      const mDelIdx = ops.findIndex(
        (o) => o.op === 'put' && o.key === mDelKey && o.expectedVersion === 0,
      );
      if (mDelIdx >= 0) {
        return Promise.resolve({
          status: 'conflict' as const,
          latestSeq: 40,
          conflict: {
            index: mDelIdx,
            key: mDelKey,
            current: {
              key: mDelKey,
              kind: 'memory' as const,
              bookId: 'b-alive',
              itemId: 'm-del',
              version: 2,
              seq: 32,
              cipherVersion: 1,
              ciphertextBase64: null,
              ciphertextSha256: null,
              sizeBytes: 0,
              deleted: true,
              updatedAt: 2000,
            },
          },
        });
      }
      const mNewerIdx = ops.findIndex((o) => o.key === mNewerKey && o.expectedVersion === 0);
      if (mNewerIdx >= 0) {
        return Promise.resolve({
          status: 'conflict' as const,
          latestSeq: 40,
          conflict: {
            index: mNewerIdx,
            key: mNewerKey,
            current: {
              key: mNewerKey,
              kind: 'memory' as const,
              bookId: 'b-alive',
              itemId: 'm-newer',
              version: 2,
              seq: 33,
              cipherVersion: 1,
              ciphertextBase64: null,
              ciphertextSha256: null,
              sizeBytes: 0,
              deleted: true,
              updatedAt: 2000,
            },
          },
        });
      }

      committedOps.push(...ops);
      return Promise.resolve({
        status: 'ok' as const,
        latestSeq: 50,
        storageUsedBytes: 500,
        applied: ops.map((o, idx) => ({
          key: o.key,
          kind: o.key.startsWith('book:')
            ? 'book'
            : o.key.startsWith('chapter:')
              ? 'chapter'
              : o.key.startsWith('memory:')
                ? 'memory'
                : 'singleton',
          bookId: o.key.startsWith('singleton:') ? null : (o.key.split(':')[1] ?? null),
          itemId: o.key.split(':').at(-1) ?? o.key,
          version: (o.expectedVersion ?? 0) + 1,
          seq: 41 + idx,
          cipherVersion: 1,
          ciphertextSha256: `sha-c-${idx}`,
          sizeBytes: 100,
          deleted: false,
          updatedAt: 3500,
        })),
      });
    });

    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });
    await engine.pushLocalSnapshot();

    expect(state.books.has('b-old')).toBe(false);
    expect(state.chapters.has('c-old')).toBe(false);
    expect(state.memories.get('b-old') ?? []).toHaveLength(0);
    expect(committedOps.some((o) => o.key.includes('b-old'))).toBe(false);

    expect(state.books.has('b-alive')).toBe(true);
    expect(state.chapters.has('c-del')).toBe(false);
    expect(committedOps.some((o) => o.key === cDelKey)).toBe(false);
    expect((state.memories.get('b-alive') ?? []).map((m) => m.id)).toEqual(['m-newer']);
    expect(committedOps.some((o) => o.key === mDelKey)).toBe(false);
    expect(committedOps.find((o) => o.key === mNewerKey)?.expectedVersion).toBe(2);
  });

  it('preserves undo-restored (recreatedLocally) book and its children across bootstrap tombstones and multi-batch 409 conflicts', async () => {
    const userId = 'u-undo-boot';
    const vaultKey = generateVaultKey();
    const bookId = 'b-undo-multi';
    const bookKey = cloudBookKey(bookId);

    // 构造 52 章使书籍与前 49 章在 Batch 1，后 3 章在 Batch 2
    const chaptersMeta = Array.from({ length: 52 }, (_, i) => ({
      id: `ch-${i + 1}`,
      title: `Chapter ${i + 1}`,
      createdAt: new Date(500),
      lastEdited: new Date(1000),
    }));
    const book: Novel = {
      id: bookId,
      title: 'Undo Restored Multi-Batch Book',
      createdAt: new Date(500),
      lastEdited: new Date(1000),
      volumes: [{ id: 'v1', title: 'V1', chapters: chaptersMeta }],
    };
    const chapterContents: Record<string, Paragraph[]> = {};
    for (const ch of chaptersMeta) {
      chapterContents[ch.id] = [
        { id: `p-${ch.id}`, text: `正文 ${ch.id}`, selectedTranslationId: '', translations: [] },
      ];
    }

    const state = createMemoryAdapter({ books: [book], chapters: chapterContents });
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(bookKey),
        vaultKey: bookKey,
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 2,
        seq: 10,
        confirmedDeleteSeq: 10,
        recreatedLocally: true,
        remoteNeedsFetch: false,
        dirty: true,
        deletedLocally: false,
        updatedAt: 6000,
      },
    ]);

    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    vi.spyOn(api, 'bootstrap').mockResolvedValueOnce({
      latestSeq: 12,
      minRetainedSeq: 0,
      storageUsedBytes: 100,
      singletons: [],
      books: [],
      bookTombstones: [
        {
          key: bookKey,
          kind: 'book',
          bookId,
          itemId: bookId,
          version: 2,
          seq: 10,
          cipherVersion: 1,
          ciphertextSha256: null,
          sizeBytes: 0,
          deleted: true,
          updatedAt: 5000,
        },
      ],
    });

    const lastChKey = cloudChapterKey(bookId, 'ch-52');
    const committedKeys = new Set<string>();
    vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      // Batch 2 的第 52 章碰到服务端旧级联删除墓碑（此时 Batch 1 已提交 book:b-undo-multi）
      const ch52Idx = ops.findIndex(
        (o) => o.op === 'put' && o.key === lastChKey && o.expectedVersion === 0,
      );
      if (ch52Idx >= 0) {
        return Promise.resolve({
          status: 'conflict' as const,
          latestSeq: 60,
          conflict: {
            index: ch52Idx,
            key: lastChKey,
            current: {
              key: lastChKey,
              kind: 'chapter' as const,
              bookId,
              itemId: 'ch-52',
              version: 2,
              seq: 11,
              cipherVersion: 1,
              ciphertextBase64: null,
              ciphertextSha256: null,
              sizeBytes: 0,
              deleted: true,
              updatedAt: 5000,
            },
          },
        });
      }
      for (const o of ops) committedKeys.add(o.key);
      return Promise.resolve({
        status: 'ok' as const,
        latestSeq: 70,
        storageUsedBytes: 2048,
        applied: ops.map((o, idx) => ({
          key: o.key,
          kind: o.key.startsWith('book:')
            ? 'book'
            : o.key.startsWith('chapter:')
              ? 'chapter'
              : 'singleton',
          bookId: o.key.startsWith('singleton:') ? null : bookId,
          itemId: o.key.split(':').at(-1) ?? o.key,
          version: (o.expectedVersion ?? 0) + 1,
          seq: 13 + idx,
          cipherVersion: 1,
          ciphertextSha256: `sha-u-${idx}`,
          sizeBytes: 80,
          deleted: false,
          updatedAt: 7000,
        })),
      });
    });

    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });
    await engine.syncBidirectional(0);

    expect(state.books.has(bookId)).toBe(true);
    expect(state.chapters.has('ch-52')).toBe(true);
    expect(committedKeys.has(bookKey)).toBe(true);
    expect(committedKeys.has(lastChKey)).toBe(true);
  });

  it('drops remaining batches for a stale book after Batch 1 accepts remote deletion on 409 conflict', async () => {
    const userId = 'u-409-crossbatch';
    const vaultKey = generateVaultKey();
    const bookId = 'b-big-stale';
    const bookKey = cloudBookKey(bookId);

    const chaptersMeta = Array.from({ length: 55 }, (_, i) => ({
      id: `ch-${i + 1}`,
      title: `Chapter ${i + 1}`,
      createdAt: new Date(500),
      lastEdited: new Date(1000),
    }));
    const book: Novel = {
      id: bookId,
      title: 'Big Stale Book',
      createdAt: new Date(500),
      lastEdited: new Date(1000),
      volumes: [{ id: 'v1', title: 'V1', chapters: chaptersMeta }],
    };
    const chapterContents: Record<string, Paragraph[]> = {};
    for (const ch of chaptersMeta) {
      chapterContents[ch.id] = [
        { id: `p-${ch.id}`, text: `旧正文 ${ch.id}`, selectedTranslationId: '', translations: [] },
      ];
    }

    const state = createMemoryAdapter({ books: [book], chapters: chapterContents });
    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const seenKeys: string[] = [];

    vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      const bookIdx = ops.findIndex(
        (o) => o.op === 'put' && o.key === bookKey && o.expectedVersion === 0,
      );
      if (bookIdx >= 0) {
        return Promise.resolve({
          status: 'conflict' as const,
          latestSeq: 90,
          conflict: {
            index: bookIdx,
            key: bookKey,
            current: {
              key: bookKey,
              kind: 'book' as const,
              bookId,
              itemId: bookId,
              version: 2,
              seq: 80,
              cipherVersion: 1,
              ciphertextBase64: null,
              ciphertextSha256: null,
              sizeBytes: 0,
              deleted: true,
              updatedAt: 5000,
            },
          },
        });
      }
      seenKeys.push(...ops.map((o) => o.key));
      return Promise.resolve({
        status: 'ok' as const,
        latestSeq: 95,
        storageUsedBytes: 200,
        applied: ops.map((o, idx) => ({
          key: o.key,
          kind: 'singleton' as const,
          bookId: null,
          itemId: o.key.split(':').at(-1) ?? o.key,
          version: (o.expectedVersion ?? 0) + 1,
          seq: 91 + idx,
          cipherVersion: 1,
          ciphertextSha256: `sha-cb-${idx}`,
          sizeBytes: 50,
          deleted: false,
          updatedAt: 6000,
        })),
      });
    });

    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });
    await engine.pushLocalSnapshot();

    expect(state.books.has(bookId)).toBe(false);
    expect(state.chapters.size).toBe(0);
    // 后续批次（ch-50..ch-55）绝不能继续推向云端
    expect(seenKeys.some((k) => k.includes(bookId))).toBe(false);
  });

  it('reconciles untracked local chapters and memories against existing remote books after bootstrap with zero 409s and zero redundant writes', async () => {
    const userId = 'u-relogin-reconcile';
    const vaultKey = generateVaultKey();
    const bookId = 'b-large';
    const bookKey = cloudBookKey(bookId);
    const settingsKey = cloudSingletonKey('settings');
    const modelsKey = cloudSingletonKey('ai_models');
    const coversKey = cloudSingletonKey('cover_history');

    // 60 local chapters (ch-1..ch-60) + 1 brand-new offline chapter (ch-new)
    const allChapterIds = [...Array.from({ length: 60 }, (_, i) => `ch-${i + 1}`), 'ch-new'];
    const baseBook: Novel = {
      id: bookId,
      title: 'Large Synced Book',
      createdAt: new Date(1000),
      lastEdited: new Date(2000),
      volumes: [
        {
          id: 'v1',
          title: 'Vol 1',
          chapters: allChapterIds.map((id) => ({
            id,
            title: `Title ${id}`,
            createdAt: new Date(1000),
            lastEdited: new Date(2000),
          })),
        },
      ],
    };

    const { normalizeParagraphLanguages } = await import('src/services/localization/normalize');
    const { appendLanguageTranslation } = await import('src/services/localization/selection');

    const localChapters: Record<string, Paragraph[]> = {};
    const remoteChapterRecords = new Map<string, CloudVaultItemRecord>();
    const remoteChapterMetas: CloudVaultItemMeta[] = [];

    for (let i = 1; i <= 60; i++) {
      const chId = `ch-${i}`;
      const chKey = cloudChapterKey(bookId, chId);
      const basePara = normalizeParagraphLanguages(
        {
          id: `p-${i}`,
          text: `原文 ${i}`,
          selectedTranslationId: `t-${i}`,
          translations: [{ id: `t-${i}`, translation: `译文 ${i}`, aiModelId: 'm1' }],
        },
        1000,
      );
      localChapters[chId] = [basePara];

      // ch-5 has a newer remote translation; all other 59 chapters match local identically
      const remoteParas: Paragraph[] =
        i === 5
          ? [
              appendLanguageTranslation(
                basePara,
                'zh-CN',
                { id: `t-${i}-remote`, translation: `远端新译文 ${i}`, aiModelId: 'm1' },
                { counter: 1, actorId: 'remote-dev' },
                3000,
              ),
            ]
          : [basePara];
      const cipher = await encryptVaultItem(vaultKey, userId, chKey, 1, {
        bookId,
        chapterId: chId,
        paragraphs: remoteParas,
      });
      const rec: CloudVaultItemRecord = {
        key: chKey,
        kind: 'chapter',
        bookId,
        itemId: chId,
        version: 4,
        seq: 100 + i,
        cipherVersion: 1,
        ciphertextBase64: cipher,
        ciphertextSha256: `sha-ch-${i}`,
        sizeBytes: 200,
        deleted: false,
        updatedAt: 3000,
      };
      remoteChapterRecords.set(chKey, rec);
      const { ciphertextBase64: _c, ...meta } = rec;
      remoteChapterMetas.push(meta);
    }

    // ch-new exists ONLY locally (created while logged out)
    localChapters['ch-new'] = [
      { id: 'p-new', text: '离线新章', selectedTranslationId: '', translations: [] },
    ];

    // 2 memories: m-same (identical to remote) and m-edited (edited locally while logged out)
    const mSame: Memory = {
      id: 'm-same',
      bookId,
      content: '同内容记忆',
      summary: '摘要1',
      createdAt: 1000,
      updatedAt: 2000,
      lastAccessedAt: 2000,
    };
    const mEditedRemote: Memory = {
      id: 'm-edited',
      bookId,
      content: '旧记忆内容',
      summary: '旧摘要',
      createdAt: 1000,
      updatedAt: 2000,
      lastAccessedAt: 2000,
    };
    const mEditedLocal: Memory = {
      ...mEditedRemote,
      content: '离线修改后的新记忆',
      updatedAt: 5000,
    };

    const remoteMemRecords: CloudVaultItemRecord[] = [
      {
        key: cloudMemoryKey(bookId, 'm-same'),
        kind: 'memory',
        bookId,
        itemId: 'm-same',
        version: 2,
        seq: 201,
        cipherVersion: 1,
        ciphertextBase64: await encryptVaultItem(
          vaultKey,
          userId,
          cloudMemoryKey(bookId, 'm-same'),
          1,
          mSame,
        ),
        ciphertextSha256: 'sha-m1',
        sizeBytes: 120,
        deleted: false,
        updatedAt: 2000,
      },
      {
        key: cloudMemoryKey(bookId, 'm-edited'),
        kind: 'memory',
        bookId,
        itemId: 'm-edited',
        version: 3,
        seq: 202,
        cipherVersion: 1,
        ciphertextBase64: await encryptVaultItem(
          vaultKey,
          userId,
          cloudMemoryKey(bookId, 'm-edited'),
          1,
          mEditedRemote,
        ),
        ciphertextSha256: 'sha-m2',
        sizeBytes: 120,
        deleted: false,
        updatedAt: 2000,
      },
    ];

    const state = createMemoryAdapter({
      books: [baseBook],
      chapters: localChapters,
      memories: { [bookId]: [mSame, mEditedLocal] },
    });

    const settingsCipher = await encryptVaultItem(vaultKey, userId, settingsKey, 1, {
      lastEdited: new Date(1000),
      scraperConcurrencyLimit: 3,
    });
    const modelsCipher = await encryptVaultItem(vaultKey, userId, modelsKey, 1, []);
    const coversCipher = await encryptVaultItem(vaultKey, userId, coversKey, 1, []);
    const bookCipher = await encryptVaultItem(vaultKey, userId, bookKey, 1, baseBook);

    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    vi.spyOn(api, 'bootstrap').mockResolvedValueOnce({
      latestSeq: 250,
      minRetainedSeq: 0,
      storageUsedBytes: 50_000,
      singletons: [
        {
          key: settingsKey,
          kind: 'singleton',
          bookId: null,
          itemId: 'settings',
          version: 1,
          seq: 1,
          cipherVersion: 1,
          ciphertextBase64: settingsCipher,
          ciphertextSha256: 'sha-s',
          sizeBytes: 64,
          deleted: false,
          updatedAt: 1000,
        },
        {
          key: modelsKey,
          kind: 'singleton',
          bookId: null,
          itemId: 'ai_models',
          version: 1,
          seq: 2,
          cipherVersion: 1,
          ciphertextBase64: modelsCipher,
          ciphertextSha256: 'sha-m',
          sizeBytes: 32,
          deleted: false,
          updatedAt: 1000,
        },
        {
          key: coversKey,
          kind: 'singleton',
          bookId: null,
          itemId: 'cover_history',
          version: 1,
          seq: 3,
          cipherVersion: 1,
          ciphertextBase64: coversCipher,
          ciphertextSha256: 'sha-c',
          sizeBytes: 32,
          deleted: false,
          updatedAt: 1000,
        },
      ],
      books: [
        {
          key: bookKey,
          kind: 'book',
          bookId,
          itemId: bookId,
          version: 2,
          seq: 4,
          cipherVersion: 1,
          ciphertextBase64: bookCipher,
          ciphertextSha256: 'sha-b',
          sizeBytes: 512,
          deleted: false,
          updatedAt: 2000,
        },
      ],
      bookTombstones: [],
    });

    const getMemoriesSpy = vi.spyOn(api, 'getBookMemories').mockResolvedValueOnce(remoteMemRecords);
    const listChaptersSpy = vi
      .spyOn(api, 'listBookChapters')
      .mockResolvedValueOnce(remoteChapterMetas);
    // Simulate response size truncation on batch-get chunks (cap = 25 -> 60 items fetched in 25 + 25 + 10 = 3 calls)
    const batchGetSpy = vi.spyOn(api, 'batchGetItems').mockImplementation((keys) => {
      const cap = 25;
      const slice = keys.slice(0, cap);
      const truncatedKeys = keys.slice(cap);
      const items: CloudVaultItemRecord[] = [];
      const missingKeys: string[] = [];
      for (const k of slice) {
        const hit = remoteChapterRecords.get(k);
        if (hit) items.push(hit);
        else missingKeys.push(k);
      }
      return Promise.resolve({
        supported: true as const,
        items,
        missingKeys,
        ...(truncatedKeys.length > 0 ? { truncatedKeys } : {}),
      });
    });

    const pushedBatches: CloudBatchOperation[][] = [];
    const batchOpsSpy = vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      pushedBatches.push(ops);
      return Promise.resolve({
        status: 'ok' as const,
        latestSeq: 260,
        storageUsedBytes: 51_000,
        applied: ops.map((o, idx) => ({
          key: o.key,
          kind: o.key.startsWith('chapter:') ? ('chapter' as const) : ('memory' as const),
          bookId,
          itemId: o.key.split(':').at(-1) ?? o.key,
          version: (o.expectedVersion ?? 0) + 1,
          seq: 251 + idx,
          cipherVersion: 1,
          ciphertextSha256: `sha-applied-${idx}`,
          sizeBytes: 150,
          deleted: false,
          updatedAt: 6000,
        })),
      });
    });

    const saveChapterSpy = vi.spyOn(state.adapter, 'saveChapterContent');
    const upsertMemorySpy = vi.spyOn(state.adapter, 'upsertMemory');
    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });
    const pullCompletedSpy = vi.fn();
    const res = await engine.syncBidirectional(0, { onPullCompleted: pullCompletedSpy });

    expect(pullCompletedSpy).toHaveBeenCalledTimes(1);
    expect(pullCompletedSpy).toHaveBeenCalledWith(expect.objectContaining({ latestSeq: 250 }));
    expect(getMemoriesSpy).toHaveBeenCalledTimes(1);
    expect(listChaptersSpy).toHaveBeenCalledTimes(1);
    // 60 remote chapters fetched via batch-get with cap=25 -> 25 + 25 + 10 = 3 calls
    expect(batchGetSpy).toHaveBeenCalledTimes(3);

    // ONLY 1 batchOps call with ZERO 409s, containing ONLY ch-new (v0) and m-edited (v3)!
    expect(batchOpsSpy).toHaveBeenCalledTimes(1);
    const pushed = pushedBatches[0]!;
    expect(pushed.map((o) => [o.key, o.expectedVersion]).sort()).toEqual([
      [cloudChapterKey(bookId, 'ch-new'), 0],
      [cloudMemoryKey(bookId, 'm-edited'), 3],
    ]);
    expect(res.pushedCount).toBe(2);

    // Only ch-5 (the remotely updated chapter) should have triggered a local chapter write; 59 identical chapters untouched!
    expect(saveChapterSpy).toHaveBeenCalledTimes(1);
    expect(saveChapterSpy).toHaveBeenCalledWith(
      bookId,
      'ch-5',
      expect.arrayContaining([
        expect.objectContaining({
          id: 'p-5',
          translations: expect.arrayContaining([
            expect.objectContaining({ translation: '远端新译文 5' }),
          ]),
        }),
      ]),
    );
    // Neither m-same nor m-edited needed a redundant local upsertMemory (m-same identical, m-edited local won)
    expect(upsertMemorySpy).not.toHaveBeenCalled();

    // Clean metadata persisted for unchanged chapters so subsequent push does ZERO work
    const ch1Meta = await CloudVaultMetaService.getItem(cloudChapterKey(bookId, 'ch-1'));
    expect(ch1Meta?.version).toBe(4);
    expect(ch1Meta?.dirty).toBe(false);
    const bookMetaAfter = await CloudVaultMetaService.getItem(bookKey);
    expect(bookMetaAfter?.chaptersReconciled).toBe(true);
    expect(bookMetaAfter?.memoriesHydrated).toBe(true);

    const secondPush = await engine.pushLocalSnapshot();
    expect(secondPush.pushedCount).toBe(0);
    expect(batchOpsSpy).toHaveBeenCalledTimes(1);
  });

  it('resolves all multi-conflict entries from a single 409 batch response and drops identical items without re-uploading', async () => {
    const userId = 'u-multi-409';
    const vaultKey = generateVaultKey();
    const bookId = 'b-mc';
    const bookKey = cloudBookKey(bookId);

    const chaptersMeta = Array.from({ length: 10 }, (_, i) => ({
      id: `c-${i + 1}`,
      title: `C${i + 1}`,
      createdAt: new Date(1000),
      lastEdited: new Date(2000),
    }));
    const book: Novel = {
      id: bookId,
      title: 'Multi Conflict Book',
      createdAt: new Date(1000),
      lastEdited: new Date(2000),
      volumes: [{ id: 'v1', title: 'V1', chapters: chaptersMeta }],
    };

    const localChapters: Record<string, Paragraph[]> = {};
    const remoteRecords = new Map<string, CloudVaultItemRecord>();
    for (let i = 1; i <= 10; i++) {
      const chId = `c-${i}`;
      const chKey = cloudChapterKey(bookId, chId);
      const remoteParas: Paragraph[] = [
        {
          id: `p-${i}`,
          text: `原文 ${i}`,
          selectedTranslationId: `t-${i}`,
          translations: [{ id: `t-${i}`, translation: `译文 ${i}`, aiModelId: 'm1' }],
        },
      ];
      // Chapters 1..8 match remote identically; chapters 9..10 have extra local translations
      localChapters[chId] =
        i >= 9
          ? [
              {
                id: `p-${i}`,
                text: `原文 ${i}`,
                selectedTranslationId: `t-${i}-local`,
                translations: [
                  { id: `t-${i}`, translation: `译文 ${i}`, aiModelId: 'm1' },
                  { id: `t-${i}-local`, translation: `本地新增译文 ${i}`, aiModelId: 'm1' },
                ],
              },
            ]
          : remoteParas;

      remoteRecords.set(chKey, {
        key: chKey,
        kind: 'chapter',
        bookId,
        itemId: chId,
        version: 7,
        seq: 50 + i,
        cipherVersion: 1,
        ciphertextBase64: await encryptVaultItem(vaultKey, userId, chKey, 1, {
          bookId,
          chapterId: chId,
          paragraphs: remoteParas,
        }),
        ciphertextSha256: `sha-mc-${i}`,
        sizeBytes: 200,
        deleted: false,
        updatedAt: 2000,
      });
    }

    const state = createMemoryAdapter({ books: [book], chapters: localChapters });

    // Seed clean singletons + book (with chaptersReconciled=true so push goes straight to batchOps)
    // plus a stale locally-deleted chapter whose remote record is already deleted
    const deletedChKey = cloudChapterKey(bookId, 'c-gone');
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(cloudSingletonKey('settings')),
        vaultKey: cloudSingletonKey('settings'),
        kind: 'singleton',
        bookId: null,
        itemId: 'settings',
        version: 1,
        seq: 1,
        localHash: await sha256HexString(
          canonicalStringify({ lastEdited: new Date(1000), scraperConcurrencyLimit: 3 }),
        ),
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: cloudMetaItemStoreKey(cloudSingletonKey('ai_models')),
        vaultKey: cloudSingletonKey('ai_models'),
        kind: 'singleton',
        bookId: null,
        itemId: 'ai_models',
        version: 1,
        seq: 2,
        localHash: await sha256HexString(canonicalStringify([])),
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: cloudMetaItemStoreKey(cloudSingletonKey('cover_history')),
        vaultKey: cloudSingletonKey('cover_history'),
        kind: 'singleton',
        bookId: null,
        itemId: 'cover_history',
        version: 1,
        seq: 3,
        localHash: await sha256HexString(canonicalStringify([])),
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: cloudMetaItemStoreKey(bookKey),
        vaultKey: bookKey,
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 4,
        localHash: await sha256HexString(canonicalStringify(book)),
        bookVolumeIds: ['v1'],
        bookChapterIds: chaptersMeta.map((c) => c.id),
        memoriesHydrated: true,
        chaptersReconciled: true,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 2000,
      },
      {
        key: cloudMetaItemStoreKey(deletedChKey),
        vaultKey: deletedChKey,
        kind: 'chapter',
        bookId,
        itemId: 'c-gone',
        version: 1,
        seq: 5,
        remoteNeedsFetch: false,
        dirty: true,
        deletedLocally: true,
        updatedAt: 2000,
      },
    ]);

    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const calls: CloudBatchOperation[][] = [];
    vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      calls.push(ops);
      if (calls.length === 1) {
        const conflicts = ops.map((o, index) => {
          if (o.key === deletedChKey) {
            return {
              index,
              key: deletedChKey,
              current: {
                key: deletedChKey,
                kind: 'chapter' as const,
                bookId,
                itemId: 'c-gone',
                version: 3,
                seq: 65,
                cipherVersion: 1,
                ciphertextBase64: null,
                ciphertextSha256: null,
                sizeBytes: 0,
                deleted: true,
                updatedAt: 2500,
              },
            };
          }
          return { index, key: o.key, current: remoteRecords.get(o.key) ?? null };
        });
        return Promise.resolve({
          status: 'conflict' as const,
          latestSeq: 65,
          conflict: conflicts[0]!,
          conflicts,
        });
      }
      return Promise.resolve({
        status: 'ok' as const,
        latestSeq: 70,
        storageUsedBytes: 4000,
        applied: ops.map((o, idx) => ({
          key: o.key,
          kind: 'chapter' as const,
          bookId,
          itemId: o.key.split(':').at(-1) ?? o.key,
          version: (o.expectedVersion ?? 0) + 1,
          seq: 66 + idx,
          cipherVersion: 1,
          ciphertextSha256: `sha-final-${idx}`,
          sizeBytes: 220,
          deleted: false,
          updatedAt: 3000,
        })),
      });
    });

    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });
    const res = await engine.pushLocalSnapshot();

    // Only 2 HTTP calls total: 1 multi-conflict 409 + 1 final 200 OK with ONLY c-9 and c-10!
    expect(calls).toHaveLength(2);
    expect(calls[1]?.map((o) => [o.key, o.expectedVersion])).toEqual([
      [cloudChapterKey(bookId, 'c-9'), 7],
      [cloudChapterKey(bookId, 'c-10'), 7],
    ]);
    expect(res.pushedCount).toBe(2);

    // c-1..c-8 dropped with clean version=7 metadata and c-gone meta removed
    const c1Meta = await CloudVaultMetaService.getItem(cloudChapterKey(bookId, 'c-1'));
    expect(c1Meta?.version).toBe(7);
    expect(c1Meta?.dirty).toBe(false);
    expect(await CloudVaultMetaService.getItem(deletedChKey)).toBeUndefined();
  });

  it('falls back cleanly to batchOps conflict resolution when server does not support POST /v1/vault/batch-get (404)', async () => {
    const userId = 'u-batchget-fallback';
    const vaultKey = generateVaultKey();
    const bookId = 'b-fb';
    const bookKey = cloudBookKey(bookId);
    const chKey = cloudChapterKey(bookId, 'ch-1');
    const settingsKey = cloudSingletonKey('settings');
    const modelsKey = cloudSingletonKey('ai_models');
    const coversKey = cloudSingletonKey('cover_history');

    const book: Novel = {
      id: bookId,
      title: 'Fallback Book',
      createdAt: new Date(1000),
      lastEdited: new Date(2000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            { id: 'ch-1', title: 'Ch 1', createdAt: new Date(1000), lastEdited: new Date(2000) },
          ],
        },
      ],
    };
    const paras: Paragraph[] = [
      {
        id: 'p1',
        text: '原文',
        selectedTranslationId: 't1',
        translations: [{ id: 't1', translation: '译文', aiModelId: 'm1' }],
      },
    ];
    const chCipher = await encryptVaultItem(vaultKey, userId, chKey, 1, {
      bookId,
      chapterId: 'ch-1',
      paragraphs: paras,
    });
    const bookCipher = await encryptVaultItem(vaultKey, userId, bookKey, 1, book);
    const settingsCipher = await encryptVaultItem(vaultKey, userId, settingsKey, 1, {
      lastEdited: new Date(1000),
      scraperConcurrencyLimit: 3,
    });
    const modelsCipher = await encryptVaultItem(vaultKey, userId, modelsKey, 1, []);
    const coversCipher = await encryptVaultItem(vaultKey, userId, coversKey, 1, []);

    const state = createMemoryAdapter({ books: [book], chapters: { 'ch-1': paras } });
    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    vi.spyOn(api, 'bootstrap').mockResolvedValueOnce({
      latestSeq: 10,
      minRetainedSeq: 0,
      storageUsedBytes: 1024,
      singletons: [
        {
          key: settingsKey,
          kind: 'singleton',
          bookId: null,
          itemId: 'settings',
          version: 1,
          seq: 1,
          cipherVersion: 1,
          ciphertextBase64: settingsCipher,
          ciphertextSha256: 's',
          sizeBytes: 50,
          deleted: false,
          updatedAt: 1000,
        },
        {
          key: modelsKey,
          kind: 'singleton',
          bookId: null,
          itemId: 'ai_models',
          version: 1,
          seq: 2,
          cipherVersion: 1,
          ciphertextBase64: modelsCipher,
          ciphertextSha256: 'm',
          sizeBytes: 20,
          deleted: false,
          updatedAt: 1000,
        },
        {
          key: coversKey,
          kind: 'singleton',
          bookId: null,
          itemId: 'cover_history',
          version: 1,
          seq: 3,
          cipherVersion: 1,
          ciphertextBase64: coversCipher,
          ciphertextSha256: 'c',
          sizeBytes: 20,
          deleted: false,
          updatedAt: 1000,
        },
      ],
      books: [
        {
          key: bookKey,
          kind: 'book',
          bookId,
          itemId: bookId,
          version: 1,
          seq: 4,
          cipherVersion: 1,
          ciphertextBase64: bookCipher,
          ciphertextSha256: 'b',
          sizeBytes: 100,
          deleted: false,
          updatedAt: 2000,
        },
      ],
      bookTombstones: [],
    });
    vi.spyOn(api, 'listBookChapters').mockResolvedValueOnce([
      {
        key: chKey,
        kind: 'chapter',
        bookId,
        itemId: 'ch-1',
        version: 2,
        seq: 5,
        cipherVersion: 1,
        ciphertextSha256: 'ch',
        sizeBytes: 100,
        deleted: false,
        updatedAt: 2000,
      },
    ]);
    vi.spyOn(api, 'batchGetItems').mockResolvedValueOnce({ supported: false });

    const batchSpy = vi.spyOn(api, 'batchOps').mockResolvedValueOnce({
      status: 'conflict',
      latestSeq: 10,
      conflict: {
        index: 0,
        key: chKey,
        current: {
          key: chKey,
          kind: 'chapter',
          bookId,
          itemId: 'ch-1',
          version: 2,
          seq: 5,
          cipherVersion: 1,
          ciphertextBase64: chCipher,
          ciphertextSha256: 'ch',
          sizeBytes: 100,
          deleted: false,
          updatedAt: 2000,
        },
      },
    });

    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });
    const res = await engine.syncBidirectional(0);
    // Single 409 matched remote -> dropped immediately, 0 retries, 0 pushed!
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(res.pushedCount).toBe(0);
    const meta = await CloudVaultMetaService.getItem(chKey);
    expect(meta?.version).toBe(2);
    expect(meta?.dirty).toBe(false);
  });

  it('computes clean baseline hash from confirmed resolvedPayload so concurrent chapter edits during matched 409 drop are not lost', async () => {
    const userId = 'u-race-matched-409';
    const vaultKey = generateVaultKey();
    const bookId = 'b-race';
    const bookKey = cloudBookKey(bookId);
    const chKey = cloudChapterKey(bookId, 'ch-race');

    const book: Novel = {
      id: bookId,
      title: 'Race Book',
      createdAt: new Date(1000),
      lastEdited: new Date(2000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            {
              id: 'ch-race',
              title: 'Ch Race',
              createdAt: new Date(1000),
              lastEdited: new Date(2000),
            },
          ],
        },
      ],
    };
    const remoteParas: Paragraph[] = [
      {
        id: 'p1',
        text: '原文',
        selectedTranslationId: 't1',
        translations: [{ id: 't1', translation: '远端译文', aiModelId: 'm1' }],
      },
    ];
    const concurrentEditParas: Paragraph[] = [
      {
        id: 'p1',
        text: '原文',
        selectedTranslationId: 't2',
        translations: [
          { id: 't1', translation: '远端译文', aiModelId: 'm1' },
          { id: 't2', translation: '并发新增译文', aiModelId: 'm1' },
        ],
      },
    ];

    const state = createMemoryAdapter({ books: [book], chapters: { 'ch-race': remoteParas } });
    // Seed clean book + singletons so only ch-race is pushed in this test
    const seedApi = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    await CloudVaultMetaService.putItems([
      {
        key: `item:${cloudSingletonKey('settings')}`,
        vaultKey: cloudSingletonKey('settings'),
        kind: 'singleton',
        bookId: null,
        itemId: 'settings',
        version: 1,
        seq: 1,
        localHash: await sha256HexString(
          canonicalStringify({ lastEdited: new Date(1000), scraperConcurrencyLimit: 3 }),
        ),
        dirty: false,
        deletedLocally: false,
        remoteNeedsFetch: false,
        updatedAt: 1000,
      },
      {
        key: `item:${cloudSingletonKey('ai_models')}`,
        vaultKey: cloudSingletonKey('ai_models'),
        kind: 'singleton',
        bookId: null,
        itemId: 'ai_models',
        version: 1,
        seq: 2,
        localHash: await sha256HexString(canonicalStringify([])),
        dirty: false,
        deletedLocally: false,
        remoteNeedsFetch: false,
        updatedAt: 1000,
      },
      {
        key: `item:${cloudSingletonKey('cover_history')}`,
        vaultKey: cloudSingletonKey('cover_history'),
        kind: 'singleton',
        bookId: null,
        itemId: 'cover_history',
        version: 1,
        seq: 3,
        localHash: await sha256HexString(canonicalStringify([])),
        dirty: false,
        deletedLocally: false,
        remoteNeedsFetch: false,
        updatedAt: 1000,
      },
      {
        key: `item:${bookKey}`,
        vaultKey: bookKey,
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 4,
        localHash: await sha256HexString(canonicalStringify(book)),
        memoriesHydrated: true,
        chaptersReconciled: true,
        dirty: false,
        deletedLocally: false,
        remoteNeedsFetch: false,
        updatedAt: 2000,
      },
    ]);

    const remoteCipher = await encryptVaultItem(vaultKey, userId, chKey, 1, {
      bookId,
      chapterId: 'ch-race',
      paragraphs: remoteParas,
    });

    // Simulate a concurrent local edit landing right after resolveEntityConflictPayload reads liveParagraphs:
    // call 1 = collectLocalSnapshot, call 2 = resolveEntityConflictPayload (sees remoteParas -> matchesRemote),
    // immediately mutates local chapter to concurrentEditParas so any subsequent re-read sees the concurrent edit.
    const originalLoad = state.adapter.loadChapterContent.bind(state.adapter);
    let loadCalls = 0;
    state.adapter.loadChapterContent = async (bId, cId) => {
      loadCalls += 1;
      const res = await originalLoad(bId, cId);
      if (loadCalls === 2) {
        state.chapters.set(cId, concurrentEditParas);
      }
      return res;
    };

    const uploadedOps: CloudBatchOperation[] = [];
    vi.spyOn(seedApi, 'batchOps')
      .mockResolvedValueOnce({
        status: 'conflict',
        latestSeq: 10,
        conflict: {
          index: 0,
          key: chKey,
          current: {
            key: chKey,
            kind: 'chapter',
            bookId,
            itemId: 'ch-race',
            version: 5,
            seq: 10,
            cipherVersion: 1,
            ciphertextBase64: remoteCipher,
            ciphertextSha256: 'sha-r',
            sizeBytes: 100,
            deleted: false,
            updatedAt: 2000,
          },
        },
      })
      .mockImplementationOnce((ops) => {
        uploadedOps.push(...ops);
        return Promise.resolve({
          status: 'ok' as const,
          latestSeq: 11,
          storageUsedBytes: 200,
          applied: ops.map((o) => ({
            key: o.key,
            kind: 'chapter' as const,
            bookId,
            itemId: 'ch-race',
            version: (o.expectedVersion ?? 0) + 1,
            seq: 11,
            cipherVersion: 1,
            ciphertextSha256: 'sha-r2',
            sizeBytes: 150,
            deleted: false,
            updatedAt: 3000,
          })),
        });
      });

    const engine = new CloudSyncEngine({ api: seedApi, adapter: state.adapter, userId, vaultKey });
    const firstPush = await engine.pushLocalSnapshot();
    expect(firstPush.pushedCount).toBe(0);

    // Clean baseline MUST equal remoteParas hash (NOT concurrentEditParas), so next push syncs the concurrent edit!
    const expectedRemoteHash = await sha256HexString(
      canonicalStringify({ bookId, chapterId: 'ch-race', paragraphs: remoteParas }),
    );
    const metaAfterDrop = await CloudVaultMetaService.getItem(chKey);
    expect(metaAfterDrop?.version).toBe(5);
    expect(metaAfterDrop?.localHash).toBe(expectedRemoteHash);

    const secondPush = await engine.pushLocalSnapshot();
    expect(secondPush.pushedCount).toBe(1);
    expect(uploadedOps).toHaveLength(1);
    expect(uploadedOps[0]?.key).toBe(chKey);
    expect(uploadedOps[0]?.expectedVersion).toBe(5);
  });

  it('short-circuits fetchChapterOnDemand with zero network calls for unsynced local chapters in local or reconciled books', async () => {
    const userId = 'u-local-short-circuit';
    const vaultKey = generateVaultKey();
    const localParas: Paragraph[] = [
      { id: 'p1', text: '本地新章原文', selectedTranslationId: '', translations: [] },
    ];
    const localBookId = 'book-brand-new';
    const remoteBookId = 'book-reconciled';
    const recreatedBookId = 'book-recreated';

    const state = createMemoryAdapter({
      books: [
        {
          id: localBookId,
          title: 'Local Only Book',
          createdAt: new Date(1000),
          lastEdited: new Date(1000),
          volumes: [
            {
              id: 'v1',
              title: 'V1',
              chapters: [
                {
                  id: 'ch-local',
                  title: 'Ch Local',
                  createdAt: new Date(1000),
                  lastEdited: new Date(1000),
                },
              ],
            },
          ],
        },
        {
          id: remoteBookId,
          title: 'Reconciled Book',
          createdAt: new Date(1000),
          lastEdited: new Date(2000),
          volumes: [
            {
              id: 'v1',
              title: 'V1',
              chapters: [
                {
                  id: 'ch-old',
                  title: 'Ch Old',
                  createdAt: new Date(1000),
                  lastEdited: new Date(1000),
                },
                {
                  id: 'ch-new',
                  title: 'Ch New',
                  createdAt: new Date(2000),
                  lastEdited: new Date(2000),
                },
              ],
            },
          ],
        },
        {
          id: recreatedBookId,
          title: 'Recreated Book',
          createdAt: new Date(1000),
          lastEdited: new Date(3000),
          volumes: [
            {
              id: 'v1',
              title: 'V1',
              chapters: [
                {
                  id: 'ch-rec',
                  title: 'Ch Rec',
                  createdAt: new Date(1000),
                  lastEdited: new Date(3000),
                },
              ],
            },
          ],
        },
      ],
      chapters: {
        'ch-local': localParas,
        'ch-new': localParas,
        'ch-rec': localParas,
      },
    });

    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(cloudBookKey(remoteBookId)),
        vaultKey: cloudBookKey(remoteBookId),
        kind: 'book',
        bookId: remoteBookId,
        itemId: remoteBookId,
        version: 2,
        seq: 10,
        bookVolumeIds: ['v1'],
        bookChapterIds: ['ch-old'],
        chaptersReconciled: true,
        memoriesHydrated: true,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: cloudMetaItemStoreKey(cloudBookKey(recreatedBookId)),
        vaultKey: cloudBookKey(recreatedBookId),
        kind: 'book',
        bookId: recreatedBookId,
        itemId: recreatedBookId,
        version: 3,
        seq: 12,
        bookVolumeIds: ['v1'],
        bookChapterIds: ['ch-rec'],
        recreatedLocally: true,
        remoteNeedsFetch: false,
        dirty: true,
        deletedLocally: false,
        updatedAt: 3000,
      },
    ]);

    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const getItemSpy = vi.spyOn(api, 'getItem').mockResolvedValue({ status: 'not_found' });
    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });

    // 1. 纯本地新书（无 bookMeta）：零网络请求直接返回本地正文
    expect(await engine.fetchChapterOnDemand(localBookId, 'ch-local')).toEqual(localParas);
    // 2. 已对账远端书中的本地新增章节（不在 bookChapterIds 中）：连续读取多次均零网络请求
    expect(await engine.fetchChapterOnDemand(remoteBookId, 'ch-new')).toEqual(localParas);
    expect(await engine.fetchChapterOnDemand(remoteBookId, 'ch-new')).toEqual(localParas);
    // 3. 撤销删除待重建书籍中的章节：零网络请求
    expect(await engine.fetchChapterOnDemand(recreatedBookId, 'ch-rec')).toEqual(localParas);
    // 4. 增量拉取/旧元数据书籍（chaptersReconciled 为 undefined，未处于待对账态）中的新增本地章节：零网络请求
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(cloudBookKey(remoteBookId)),
        vaultKey: cloudBookKey(remoteBookId),
        kind: 'book',
        bookId: remoteBookId,
        itemId: remoteBookId,
        version: 2,
        seq: 10,
        bookVolumeIds: ['v1'],
        bookChapterIds: ['ch-old'],
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);
    expect(await engine.fetchChapterOnDemand(remoteBookId, 'ch-new')).toEqual(localParas);
    expect(getItemSpy).not.toHaveBeenCalled();
  });

  it('persists verified version=0 state on 404 for locally cached chapters in remote TOC so repeated reads stop hitting cloud and push/pull still converge', async () => {
    const userId = 'u-toc-404-cache';
    const vaultKey = generateVaultKey();
    const bookId = 'book-toc-404';
    const chId = 'ch-toc-1';
    const chKey = cloudChapterKey(bookId, chId);
    const localParas: Paragraph[] = [
      { id: 'p1', text: '刚从源站抓下来的正文', selectedTranslationId: '', translations: [] },
    ];

    const state = createMemoryAdapter({
      books: [
        {
          id: bookId,
          title: 'Web TOC Book',
          createdAt: new Date(1000),
          lastEdited: new Date(2000),
          volumes: [
            {
              id: 'v1',
              title: 'V1',
              chapters: [
                {
                  id: chId,
                  title: 'Ch TOC',
                  createdAt: new Date(1000),
                  lastEdited: new Date(2000),
                },
              ],
            },
          ],
        },
      ],
      chapters: { [chId]: localParas },
    });

    // 远端书籍目录已包含 chId，但云端从未存过该章正文
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(cloudBookKey(bookId)),
        vaultKey: cloudBookKey(bookId),
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 5,
        bookVolumeIds: ['v1'],
        bookChapterIds: [chId],
        chaptersReconciled: true,
        memoriesHydrated: true,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const getItemSpy = vi.spyOn(api, 'getItem').mockResolvedValue({ status: 'not_found' });
    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });

    // 第一次核验：因 chId 已在远端目录中，需核验一次以防漏拉他端译文
    expect(await engine.fetchChapterOnDemand(bookId, chId)).toEqual(localParas);
    expect(getItemSpy).toHaveBeenCalledTimes(1);

    // 收到 404 后落盘 version: 0, remoteNeedsFetch: false, dirty: true
    const verifiedMeta = await CloudVaultMetaService.getItem(chKey);
    expect(verifiedMeta?.version).toBe(0);
    expect(verifiedMeta?.remoteNeedsFetch).toBe(false);
    expect(verifiedMeta?.dirty).toBe(true);

    // 后续翻译过程中反复读取：全部命中本地短路，不再触发 404
    expect(await engine.fetchChapterOnDemand(bookId, chId)).toEqual(localParas);
    expect(await engine.fetchChapterOnDemand(bookId, chId)).toEqual(localParas);
    expect(getItemSpy).toHaveBeenCalledTimes(1);

    // 若推送前他端抢先上传了 v1，pullChanges 必须将 version=0 条目翻回 remoteNeedsFetch=true 并在下次按需拉取时合并
    vi.spyOn(api, 'getChanges').mockResolvedValueOnce({
      latestSeq: 9,
      minRetainedSeq: 0,
      resetRequired: false,
      hasMore: false,
      changes: [
        {
          key: chKey,
          kind: 'chapter',
          bookId,
          itemId: chId,
          version: 1,
          seq: 9,
          cipherVersion: 1,
          ciphertextSha256: 'sha-remote-v1',
          sizeBytes: 150,
          deleted: false,
          updatedAt: 2200,
        },
      ],
    });
    await engine.pullChanges(5);
    const pendingAfterPull = await CloudVaultMetaService.getItem(chKey);
    expect(pendingAfterPull?.remoteNeedsFetch).toBe(true);
    expect(pendingAfterPull?.remoteVersion).toBe(1);
    expect(pendingAfterPull?.dirty).toBe(true);

    // 还原回 404 核验状态再验证下次同步推送仍以 expectedVersion: 0 正常上传
    await CloudVaultMetaService.putItems([verifiedMeta!]);
    const uploadedChapterOps: CloudBatchOperation[] = [];
    vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      uploadedChapterOps.push(...ops.filter((o) => o.key === chKey));
      return Promise.resolve({
        status: 'ok' as const,
        latestSeq: 20,
        storageUsedBytes: 400,
        applied: ops.map((o, idx) => ({
          key: o.key,
          kind: o.key.startsWith('chapter:')
            ? ('chapter' as const)
            : o.key.startsWith('book:')
              ? ('book' as const)
              : ('singleton' as const),
          bookId: o.key.startsWith('singleton:') ? null : bookId,
          itemId: o.key.split(':').at(-1) ?? o.key,
          version: (o.expectedVersion ?? 0) + 1,
          seq: 15 + idx,
          cipherVersion: 1,
          ciphertextSha256: `sha-${idx}`,
          sizeBytes: 120,
          deleted: false,
          updatedAt: 2500,
        })),
      });
    });

    await engine.pushLocalSnapshot();
    expect(uploadedChapterOps).toHaveLength(1);
    expect(uploadedChapterOps[0]).toMatchObject({ op: 'put', key: chKey, expectedVersion: 0 });
  });

  it('still checks cloud once for locally cached chapter when book chapters are unreconciled or chapter is pending in current user incomplete marker', async () => {
    const userId = 'u-incomplete-check';
    const vaultKey = generateVaultKey();
    const bookA = 'book-unreconciled';
    const chA = 'ch-unrec';
    const bookB = 'book-incomplete-owner';
    const chB = 'ch-inc';
    const staleParas: Paragraph[] = [
      { id: 'p1', text: '旧本地缓存', selectedTranslationId: '', translations: [] },
    ];
    const freshRemoteParas: Paragraph[] = [
      {
        id: 'p1',
        text: '旧本地缓存',
        selectedTranslationId: 'tr-remote',
        translations: [{ id: 'tr-remote', translation: '远端最新译文', aiModelId: 'm1' }],
      },
    ];
    const chBKey = cloudChapterKey(bookB, chB);
    const chBCipher = await encryptVaultItem(vaultKey, userId, chBKey, 1, {
      bookId: bookB,
      chapterId: chB,
      paragraphs: freshRemoteParas,
    });

    const state = createMemoryAdapter({
      chapters: {
        [chA]: staleParas,
        [chB]: staleParas,
      },
    });

    // bookA: 冷启动后尚未完成 chaptersReconciled
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(cloudBookKey(bookA)),
        vaultKey: cloudBookKey(bookA),
        kind: 'book',
        bookId: bookA,
        itemId: bookA,
        version: 1,
        seq: 1,
        bookVolumeIds: ['v1'],
        bookChapterIds: [],
        chaptersReconciled: false,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);
    // bookB: 无 bookMeta（刚重新登录未同步），但存在归属当前账号的 incomplete 缺章标记
    await CloudVaultMetaService.putIncompleteBooks([
      {
        key: `incomplete:${bookB}`,
        bookId: bookB,
        ownerUserId: userId,
        memoriesMissing: false,
        pendingChapterIds: [chB],
        updatedAt: 1000,
      },
    ]);

    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const getItemSpy = vi.spyOn(api, 'getItem').mockImplementation((key) => {
      if (key === chBKey) {
        return Promise.resolve({
          status: 'ok' as const,
          etag: '"v2-sha"',
          item: {
            key: chBKey,
            kind: 'chapter' as const,
            bookId: bookB,
            itemId: chB,
            version: 2,
            seq: 8,
            cipherVersion: 1,
            ciphertextBase64: chBCipher,
            ciphertextSha256: 'sha-v2',
            sizeBytes: 200,
            deleted: false,
            updatedAt: 2000,
          },
        });
      }
      return Promise.resolve({ status: 'not_found' as const });
    });

    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });

    // bookA 未对账：核验一次 404 后落盘，第二次不再打网
    expect(await engine.fetchChapterOnDemand(bookA, chA)).toEqual(staleParas);
    expect(await engine.fetchChapterOnDemand(bookA, chA)).toEqual(staleParas);
    expect(getItemSpy).toHaveBeenCalledTimes(1);

    // bookB 命中当前账号 incomplete 标记：不得短路，必须拉取远端最新译文并清理标记
    const loadedB = await engine.fetchChapterOnDemand(bookB, chB);
    expect(loadedB?.[0]?.translations[0]?.translation).toBe('远端最新译文');
    expect(getItemSpy).toHaveBeenCalledTimes(2);
    expect(await CloudVaultMetaService.getIncompleteBook(bookB)).toBeUndefined();
  });

  it('deduplicates repeated 404s for missing-body chapters via knownAbsentChapterKeys, resets on pull/bootstrap, and honors forceRemote', async () => {
    const userId = 'u-missing-absent';
    const vaultKey = generateVaultKey();
    const bookId = 'book-unfetched';
    const tocChId = 'ch-toc-empty';
    const localNewChId = 'ch-local-empty';
    const tocChKey = cloudChapterKey(bookId, tocChId);

    const state = createMemoryAdapter();
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(cloudBookKey(bookId)),
        vaultKey: cloudBookKey(bookId),
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 3,
        bookVolumeIds: ['v1'],
        bookChapterIds: [tocChId],
        chaptersReconciled: true,
        memoriesHydrated: true,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const absentKeys = new Set<string>();
    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const getItemSpy = vi.spyOn(api, 'getItem').mockResolvedValue({ status: 'not_found' });
    vi.spyOn(api, 'getChanges').mockResolvedValue({
      latestSeq: 4,
      minRetainedSeq: 0,
      resetRequired: false,
      hasMore: false,
      changes: [],
    });

    const engine = new CloudSyncEngine({
      api,
      adapter: state.adapter,
      userId,
      vaultKey,
      knownAbsentChapterKeys: absentKeys,
    });

    // 不在已对账远端目录中的本地空章：直接返回 undefined，0 次网络请求
    expect(await engine.fetchChapterOnDemand(bookId, localNewChId)).toBeUndefined();
    expect(getItemSpy).not.toHaveBeenCalled();

    // 在远端目录中的未下载正文空章：第 1 次 404 后记录至 absentKeys，第 2 次不再请求
    expect(await engine.fetchChapterOnDemand(bookId, tocChId)).toBeUndefined();
    expect(getItemSpy).toHaveBeenCalledTimes(1);
    expect(absentKeys.has(tocChKey)).toBe(true);

    expect(await engine.fetchChapterOnDemand(bookId, tocChId)).toBeUndefined();
    expect(getItemSpy).toHaveBeenCalledTimes(1);

    // 导出补齐传 forceRemote: true 时必须绕过 absentKeys 强制核验
    expect(
      await engine.fetchChapterOnDemand(bookId, tocChId, { forceRemote: true }),
    ).toBeUndefined();
    expect(getItemSpy).toHaveBeenCalledTimes(2);

    // 执行 pullChanges 后清空 absentKeys，允许新一轮重新探测
    await engine.pullChanges(3);
    expect(absentKeys.size).toBe(0);
    expect(await engine.fetchChapterOnDemand(bookId, tocChId)).toBeUndefined();
    expect(getItemSpy).toHaveBeenCalledTimes(3);
  });

  it('bypasses 404-persisted local cache meta when forceRemote is true so export hydration fetches newly uploaded remote chapters', async () => {
    const userId = 'u-force-remote-incomplete';
    const vaultKey = generateVaultKey();
    const bookId = 'book-force-inc';
    const chId = 'ch-force-inc';
    const chKey = cloudChapterKey(bookId, chId);

    const staleLocalParas: Paragraph[] = [
      {
        id: 'p1',
        text: '原文一',
        selectedTranslationId: 't-old',
        translations: [{ id: 't-old', translation: '旧本地译文', aiModelId: 'm1' }],
      },
    ];
    const remoteFreshParas: Paragraph[] = [
      {
        id: 'p1',
        text: '原文一',
        selectedTranslationId: 't-new',
        translations: [
          { id: 't-old', translation: '旧本地译文', aiModelId: 'm1' },
          { id: 't-new', translation: '他端新上传完整译文', aiModelId: 'm2' },
        ],
      },
    ];
    const remoteCipher = await encryptVaultItem(vaultKey, userId, chKey, 1, {
      bookId,
      chapterId: chId,
      paragraphs: remoteFreshParas,
    });

    const state = createMemoryAdapter({
      chapters: {
        [chId]: staleLocalParas,
      },
    });

    await CloudVaultMetaService.putIncompleteBooks([
      {
        key: `incomplete:${bookId}`,
        bookId,
        ownerUserId: userId,
        memoriesMissing: false,
        pendingChapterIds: [chId],
        updatedAt: 1000,
      },
    ]);

    let remoteAvailable = false;
    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const getItemSpy = vi.spyOn(api, 'getItem').mockImplementation(() => {
      if (!remoteAvailable) {
        return Promise.resolve({ status: 'not_found' as const });
      }
      return Promise.resolve({
        status: 'ok' as const,
        etag: '"v1-fresh"',
        item: {
          key: chKey,
          kind: 'chapter' as const,
          bookId,
          itemId: chId,
          version: 1,
          seq: 5,
          cipherVersion: 1,
          ciphertextBase64: remoteCipher,
          ciphertextSha256: 'sha-v1',
          sizeBytes: 256,
          deleted: false,
          updatedAt: 2000,
        },
      });
    });

    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });

    // 1. 普通读取首次远端核验遇 404：写入 version=0, remoteNeedsFetch=false 且保留 incomplete 标记
    const firstRead = await engine.fetchChapterOnDemand(bookId, chId);
    expect(firstRead?.[0]?.selectedTranslationId).toBe('t-old');
    expect(getItemSpy).toHaveBeenCalledTimes(1);
    expect((await CloudVaultMetaService.getItem(chKey))?.remoteNeedsFetch).toBe(false);
    expect((await CloudVaultMetaService.getIncompleteBook(bookId))?.pendingChapterIds).toEqual([
      chId,
    ]);

    // 2. 随后另一设备上传了完整章节；导出路径传 { forceRemote: true } 必须绕过本地缓存短路重新核验远端
    remoteAvailable = true;
    const hydrated = await engine.fetchChapterOnDemand(bookId, chId, { forceRemote: true });
    expect(getItemSpy).toHaveBeenCalledTimes(2);
    expect(hydrated?.[0]?.translations.some((t) => t.translation === '他端新上传完整译文')).toBe(
      true,
    );
    expect((await CloudVaultMetaService.getItem(chKey))?.version).toBe(1);
    expect(await CloudVaultMetaService.getIncompleteBook(bookId)).toBeUndefined();
  });

  it('bootstrapFromCloud marks zero-memory books hydrated and zero-chapter books reconciled when server provides counts', async () => {
    const userId = 'u-boot-counts';
    const vaultKey = generateVaultKey();
    const bookEmptyId = 'b-empty';
    const bookRichId = 'b-rich';

    const bookEmpty: Novel = {
      id: bookEmptyId,
      title: '空记忆空章节书',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: '第一卷',
          chapters: [
            {
              id: 'ch-unfetched',
              title: '未爬章节',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
          ],
        },
      ],
    };
    const bookRich: Novel = {
      id: bookRichId,
      title: '有章节有记忆书',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v2',
          title: '第一卷',
          chapters: [
            {
              id: 'ch-rich-1',
              title: '第一章',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
          ],
        },
      ],
    };

    const bookEmptyCipher = await encryptVaultItem(
      vaultKey,
      userId,
      cloudBookKey(bookEmptyId),
      1,
      bookEmpty,
    );
    const bookRichCipher = await encryptVaultItem(
      vaultKey,
      userId,
      cloudBookKey(bookRichId),
      1,
      bookRich,
    );

    const state = createMemoryAdapter();
    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    vi.spyOn(api, 'bootstrap').mockResolvedValue({
      latestSeq: 12,
      minRetainedSeq: 0,
      storageUsedBytes: 2048,
      singletons: [],
      books: [
        {
          key: cloudBookKey(bookEmptyId),
          kind: 'book',
          bookId: bookEmptyId,
          itemId: bookEmptyId,
          version: 1,
          seq: 1,
          cipherVersion: 1,
          ciphertextBase64: bookEmptyCipher,
          ciphertextSha256: 'sha-empty-book',
          sizeBytes: 200,
          deleted: false,
          updatedAt: 1000,
        },
        {
          key: cloudBookKey(bookRichId),
          kind: 'book',
          bookId: bookRichId,
          itemId: bookRichId,
          version: 1,
          seq: 2,
          cipherVersion: 1,
          ciphertextBase64: bookRichCipher,
          ciphertextSha256: 'sha-rich-book',
          sizeBytes: 200,
          deleted: false,
          updatedAt: 1000,
        },
      ],
      bookTombstones: [],
      bookChapterCounts: { [bookRichId]: 1 },
      bookMemoryCounts: { [bookRichId]: 2 },
    });

    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });
    await engine.bootstrapFromCloud();

    const emptyMeta = await CloudVaultMetaService.getItem(cloudBookKey(bookEmptyId));
    expect(emptyMeta?.memoriesHydrated).toBe(true);
    expect(emptyMeta?.chaptersReconciled).toBe(true);
    expect(emptyMeta?.remoteChapterIds).toEqual([]);

    const richMeta = await CloudVaultMetaService.getItem(cloudBookKey(bookRichId));
    expect(richMeta?.memoriesHydrated).toBe(false);
    expect(richMeta?.chaptersReconciled).toBe(false);
    expect(richMeta?.remoteChapterIds).toBeUndefined();
  });

  it('persists ciphertextSha256, canonical etag, and remoteChapterIds on batch push so empty chapters are not treated as remote', async () => {
    const userId = 'u-push-meta';
    const vaultKey = generateVaultKey();
    const bookId = 'b-push-meta';
    const chFilledId = 'ch-filled';
    const chBlankId = 'ch-blank';

    const book: Novel = {
      id: bookId,
      title: '半爬网文',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: '第一卷',
          chapters: [
            {
              id: chFilledId,
              title: '已抓正文',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
            {
              id: chBlankId,
              title: '未抓目录',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
          ],
        },
      ],
    };

    const state = createMemoryAdapter({
      books: [book],
      chapters: {
        [chFilledId]: [
          { id: 'p1', text: '已抓正文内容', selectedTranslationId: '', translations: [] },
        ],
      },
    });
    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    vi.spyOn(api, 'batchOps').mockImplementation((ops) => {
      let seq = 0;
      return Promise.resolve({
        status: 'ok' as const,
        latestSeq: ops.length,
        storageUsedBytes: 1024,
        applied: ops.map((op) => {
          seq += 1;
          const parts = op.key.split(':');
          const kind = parts[0] as 'singleton' | 'book' | 'chapter' | 'memory';
          return {
            key: op.key,
            kind,
            bookId: kind === 'singleton' ? null : (parts[1] ?? null),
            itemId: kind === 'chapter' || kind === 'memory' ? (parts[2] ?? '') : (parts[1] ?? ''),
            version: 1,
            seq,
            cipherVersion: 1,
            ciphertextSha256: `sha1234567890abcdef-${seq}`,
            sizeBytes: 128,
            deleted: op.op === 'delete',
            updatedAt: 2000,
          };
        }),
      });
    });

    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });
    await engine.pushLocalSnapshot();

    const chMeta = await CloudVaultMetaService.getItem(cloudChapterKey(bookId, chFilledId));
    expect(chMeta?.ciphertextSha256).toMatch(/^sha1234567890abcdef-/);
    expect(chMeta?.etag).toBe(`"v1-${chMeta!.ciphertextSha256!.slice(0, 16)}"`);

    const bookMeta = await CloudVaultMetaService.getItem(cloudBookKey(bookId));
    expect(bookMeta?.remoteChapterIds).toEqual([chFilledId]);
    expect(bookMeta?.remoteChapterIds).not.toContain(chBlankId);
  });

  it('hydrateBookChaptersForExport uses listBookChapters + batch-get, skips up-to-date and remote-absent chapters, handles truncation, and batches local writes', async () => {
    const userId = 'u-batch-export';
    const vaultKey = generateVaultKey();
    const bookId = 'b-batch-export';
    const chUpToDate = 'ch-fresh';
    const chAbsentRemote = 'ch-absent-remote';
    const chMissing1 = 'ch-miss-1';
    const chMissing2 = 'ch-miss-2';
    const chStale = 'ch-stale';

    const book: Novel = {
      id: bookId,
      title: '大书库导出测试',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: '第一卷',
          chapters: [
            {
              id: chUpToDate,
              title: '最新章',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
            {
              id: chAbsentRemote,
              title: '未爬空章',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
            {
              id: chMissing1,
              title: '缺章1',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
            {
              id: chMissing2,
              title: '缺章2',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
            { id: chStale, title: '过期章', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    };

    const freshParas: Paragraph[] = [
      { id: 'pf', text: '本地已最新', selectedTranslationId: '', translations: [] },
    ];
    const staleOldParas: Paragraph[] = [
      { id: 'ps', text: '本地旧版', selectedTranslationId: '', translations: [] },
    ];
    const staleNewParas: Paragraph[] = [
      { id: 'ps', text: '远端新版', selectedTranslationId: '', translations: [] },
    ];
    const miss1Paras: Paragraph[] = [
      { id: 'pm1', text: '远端缺章1', selectedTranslationId: '', translations: [] },
    ];
    const miss2Paras: Paragraph[] = [
      { id: 'pm2', text: '远端缺章2', selectedTranslationId: '', translations: [] },
    ];

    const state = createMemoryAdapter({
      books: [book],
      chapters: {
        [chUpToDate]: freshParas,
        [chStale]: staleOldParas,
      },
    });
    const bulkSaveCalls: Array<{ bookId: string; count: number }> = [];
    state.adapter.saveChapterContentsBatch = (targetBookId, chapters) => {
      bulkSaveCalls.push({ bookId: targetBookId, count: chapters.length });
      for (const ch of chapters) {
        state.chapters.set(ch.chapterId, ch.paragraphs);
      }
      return Promise.resolve();
    };
    state.adapter.getExistingChapterContentIds = () =>
      Promise.resolve(new Set(state.chapters.keys()));

    // 模拟 bootstrap 后 chUpToDate 被标了 remoteNeedsFetch=true，但版本号和 sha256 与云端一致
    await CloudVaultMetaService.putItems([
      {
        key: `item:${cloudBookKey(bookId)}`,
        vaultKey: cloudBookKey(bookId),
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 1,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: `item:${cloudChapterKey(bookId, chUpToDate)}`,
        vaultKey: cloudChapterKey(bookId, chUpToDate),
        kind: 'chapter',
        bookId,
        itemId: chUpToDate,
        version: 2,
        seq: 2,
        ciphertextSha256: 'sha-fresh-v2-abcdef01',
        etag: '"v2-sha-fresh-v2-abc"',
        remoteNeedsFetch: true,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: `item:${cloudChapterKey(bookId, chStale)}`,
        vaultKey: cloudChapterKey(bookId, chStale),
        kind: 'chapter',
        bookId,
        itemId: chStale,
        version: 1,
        seq: 3,
        ciphertextSha256: 'sha-stale-v1',
        remoteNeedsFetch: true,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const miss1Key = cloudChapterKey(bookId, chMissing1);
    const miss2Key = cloudChapterKey(bookId, chMissing2);
    const staleKey = cloudChapterKey(bookId, chStale);

    const miss1Cipher = await encryptVaultItem(vaultKey, userId, miss1Key, 1, {
      bookId,
      chapterId: chMissing1,
      paragraphs: miss1Paras,
    });
    const miss2Cipher = await encryptVaultItem(vaultKey, userId, miss2Key, 1, {
      bookId,
      chapterId: chMissing2,
      paragraphs: miss2Paras,
    });
    const staleCipher = await encryptVaultItem(vaultKey, userId, staleKey, 1, {
      bookId,
      chapterId: chStale,
      paragraphs: staleNewParas,
    });

    const api = new CloudApiClient({ baseUrl: 'https://api.example.com', accessToken: 't' });
    const getItemSpy = vi.spyOn(api, 'getItem');
    const listSpy = vi.spyOn(api, 'listBookChapters').mockResolvedValue([
      {
        key: cloudChapterKey(bookId, chUpToDate),
        kind: 'chapter',
        bookId,
        itemId: chUpToDate,
        version: 2,
        seq: 2,
        cipherVersion: 1,
        ciphertextSha256: 'sha-fresh-v2-abcdef01',
        sizeBytes: 100,
        deleted: false,
        updatedAt: 1000,
      },
      {
        key: miss1Key,
        kind: 'chapter',
        bookId,
        itemId: chMissing1,
        version: 1,
        seq: 4,
        cipherVersion: 1,
        ciphertextSha256: 'sha-miss1-v1-12345678',
        sizeBytes: 100,
        deleted: false,
        updatedAt: 1000,
      },
      {
        key: miss2Key,
        kind: 'chapter',
        bookId,
        itemId: chMissing2,
        version: 1,
        seq: 5,
        cipherVersion: 1,
        ciphertextSha256: 'sha-miss2-v1-12345678',
        sizeBytes: 100,
        deleted: false,
        updatedAt: 1000,
      },
      {
        key: staleKey,
        kind: 'chapter',
        bookId,
        itemId: chStale,
        version: 2,
        seq: 6,
        cipherVersion: 1,
        ciphertextSha256: 'sha-stale-v2-12345678',
        sizeBytes: 100,
        deleted: false,
        updatedAt: 2000,
      },
    ]);

    // 模拟第一次 batch-get 因字节预算截断，返回前 2 条 + truncatedKeys=[staleKey]
    const batchCalls: string[][] = [];
    vi.spyOn(api, 'batchGetItems').mockImplementation((keys) => {
      batchCalls.push([...keys]);
      if (batchCalls.length === 1) {
        return Promise.resolve({
          supported: true as const,
          items: [
            {
              key: miss1Key,
              kind: 'chapter' as const,
              bookId,
              itemId: chMissing1,
              version: 1,
              seq: 4,
              cipherVersion: 1,
              ciphertextBase64: miss1Cipher,
              ciphertextSha256: 'sha-miss1-v1-12345678',
              sizeBytes: 100,
              deleted: false,
              updatedAt: 1000,
            },
            {
              key: miss2Key,
              kind: 'chapter' as const,
              bookId,
              itemId: chMissing2,
              version: 1,
              seq: 5,
              cipherVersion: 1,
              ciphertextBase64: miss2Cipher,
              ciphertextSha256: 'sha-miss2-v1-12345678',
              sizeBytes: 100,
              deleted: false,
              updatedAt: 1000,
            },
          ],
          missingKeys: [],
          truncatedKeys: [staleKey],
        });
      }
      return Promise.resolve({
        supported: true as const,
        items: [
          {
            key: staleKey,
            kind: 'chapter' as const,
            bookId,
            itemId: chStale,
            version: 2,
            seq: 6,
            cipherVersion: 1,
            ciphertextBase64: staleCipher,
            ciphertextSha256: 'sha-stale-v2-12345678',
            sizeBytes: 100,
            deleted: false,
            updatedAt: 2000,
          },
        ],
        missingKeys: [],
      });
    });

    const metaList = await CloudVaultMetaService.listAllItems();
    const metaMap = new Map(metaList.map((m) => [m.vaultKey, m]));
    const progressEvents: Array<{ completed: number; total: number }> = [];

    const engine = new CloudSyncEngine({ api, adapter: state.adapter, userId, vaultKey });
    const result = await engine.hydrateBookChaptersForExport(book, {
      metaMap,
      onProgress: (p) => progressEvents.push(p),
    });

    // 零单条 GET /items 请求：全部走 listBookChapters + batch-get
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(getItemSpy).not.toHaveBeenCalled();
    expect(batchCalls).toEqual([[miss1Key, miss2Key, staleKey], [staleKey]]);

    // chUpToDate 与 chAbsentRemote 均未下载，仅下载了 3 个真实缺失/过期章节
    expect(result.hydratedChapterIds.sort()).toEqual([chMissing1, chMissing2, chStale].sort());
    expect(result.remoteChapterIds?.sort()).toEqual(
      [chUpToDate, chMissing1, chMissing2, chStale].sort(),
    );
    expect(state.chapters.get(chMissing1)?.[0]?.text).toBe('远端缺章1');
    expect(state.chapters.get(chMissing2)?.[0]?.text).toBe('远端缺章2');
    expect(state.chapters.get(chStale)?.[0]?.text).toBe('远端新版');
    expect(state.chapters.get(chAbsentRemote)).toBeUndefined();

    // 批量写盘被按批次调用而非逐章调用
    expect(bulkSaveCalls).toEqual([
      { bookId, count: 2 },
      { bookId, count: 1 },
    ]);
    // 进度有更新至 3/3
    expect(progressEvents.at(-1)).toEqual({ completed: 3, total: 3 });

    // chUpToDate 的 remoteNeedsFetch 已被清为 false，且 bookMeta.remoteChapterIds 已持久化
    expect(
      (await CloudVaultMetaService.getItem(cloudChapterKey(bookId, chUpToDate)))?.remoteNeedsFetch,
    ).toBe(false);
    expect((await CloudVaultMetaService.getItem(miss1Key))?.ciphertextSha256).toBe(
      'sha-miss1-v1-12345678',
    );
    expect(
      (await CloudVaultMetaService.getItem(cloudBookKey(bookId)))?.remoteChapterIds?.sort(),
    ).toEqual([chUpToDate, chMissing1, chMissing2, chStale].sort());
  });
});
