import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCloudSyncStore } from 'src/stores/cloud-sync';
import { CloudVaultMetaService } from 'src/services/cloud/cloud-vault-meta';
import { CloudApiError } from 'src/services/cloud/cloud-api-client';
import {
  bytesToBase64,
  deriveMasterKey,
  generateRecoveryKey,
  generateVaultKey,
  sha256HexString,
  splitMasterKey,
  splitRecoveryKey,
  wrapVaultKey,
} from 'src/services/cloud/cloud-crypto';
import { canonicalStringify } from 'src/utils/canonical-json';
import {
  loadBookChapterParagraphs,
  loadChapterParagraphs,
} from 'src/services/agent-base/library/book-access';
import { runQueueItemWithStores } from 'src/stores/task-queue-runner';
import { TranslationService } from 'src/services/ai';

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function urlFromInput(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function bodyToString(body: BodyInit | null | undefined): string {
  return typeof body === 'string' ? body : '';
}

describe('useCloudSyncStore', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('registers with E2EE keys, returns one-time Recovery Key, never persists plaintext DEK, and supports lock + local unlock', async () => {
    const store = useCloudSyncStore();
    store.setKdfIterationsForTesting(10_000);

    let receivedRegisterBody: Record<string, unknown> | null = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (url.endsWith('/v1/auth/register')) {
        receivedRegisterBody = JSON.parse(bodyToString(init?.body)) as Record<string, unknown>;
        return Promise.resolve(
          jsonResp(
            {
              accessToken: 'acc-1',
              accessTokenExpiresIn: 900,
              refreshToken: 'ref-1',
              refreshTokenExpiresAt: Date.now() + 86400_000,
              sessionId: 'sess-1',
              user: {
                id: 'user-1',
                email: 'reader@example.com',
                role: 'user',
                planId: 'free',
                quotaBytes: 20_000_000,
                storageUsedBytes: 0,
              },
              vaultCrypto: {
                kdfAlg: receivedRegisterBody.kdfAlg,
                kdfParams: receivedRegisterBody.kdfParams,
                kdfSalt: receivedRegisterBody.kdfSalt,
                wrappedVaultKey: receivedRegisterBody.wrappedVaultKey,
                keyVersion: 1,
              },
            },
            201,
          ),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    const { recoveryKey } = await store.register({
      email: 'reader@example.com',
      otpCode: '123456',
      masterPassword: 'my-super-secret-password',
      deviceName: 'Test Desktop',
    });

    expect(recoveryKey).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4})+$/);
    expect(store.isLoggedIn).toBe(true);
    expect(store.isUnlocked).toBe(true);
    expect(receivedRegisterBody).toBeTruthy();
    // Plaintext password MUST NEVER be transmitted
    expect(JSON.stringify(receivedRegisterBody)).not.toContain('my-super-secret-password');

    // Persisted account in IndexedDB MUST NOT contain plaintext masterPassword or raw DEK
    const persisted = await CloudVaultMetaService.loadAccount();
    expect(persisted?.email).toBe('reader@example.com');
    expect(JSON.stringify(persisted)).not.toContain('my-super-secret-password');

    // Lock clears in-memory DEK
    store.lockVault();
    expect(store.isLoggedIn).toBe(true);
    expect(store.isUnlocked).toBe(false);

    // Wrong password fails local unlock
    await expect(store.unlockLocally('wrong-password')).rejects.toThrow();
    expect(store.isUnlocked).toBe(false);

    // Correct password unlocks offline from cached wrappedVaultKey
    await store.unlockLocally('my-super-secret-password');
    expect(store.isUnlocked).toBe(true);
  });

  it('recovers account via Recovery Key and flags storageWritePaused on 507 breaker error', async () => {
    const store = useCloudSyncStore();
    store.setKdfIterationsForTesting(10_000);

    const originalDek = generateVaultKey();
    const rec = generateRecoveryKey();
    const recSplit = await splitRecoveryKey(rec.rawBytes);
    const recWrappedDek = await wrapVaultKey(originalDek, recSplit.recoveryWrappingKey);

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (url.endsWith('/v1/auth/recovery/verify')) {
        return Promise.resolve(
          jsonResp({
            recoveryToken: 'rec-tok-1',
            expiresInSeconds: 300,
            recoveryWrappedVaultKey: recWrappedDek,
            keyVersion: 1,
          }),
        );
      }
      if (url.endsWith('/v1/auth/recovery/complete')) {
        const body = JSON.parse(bodyToString(init?.body)) as Record<string, unknown>;
        return Promise.resolve(
          jsonResp({
            accessToken: 'acc-rec',
            accessTokenExpiresIn: 900,
            refreshToken: 'ref-rec',
            refreshTokenExpiresAt: Date.now() + 86400_000,
            sessionId: 'sess-rec',
            user: {
              id: 'user-rec',
              email: 'rec@example.com',
              role: 'user',
              planId: 'free',
              quotaBytes: 20_000_000,
              storageUsedBytes: 5000,
            },
            vaultCrypto: {
              kdfAlg: body.kdfAlg,
              kdfParams: body.kdfParams,
              kdfSalt: body.newKdfSalt,
              wrappedVaultKey: body.newWrappedVaultKey,
              keyVersion: 2,
            },
          }),
        );
      }
      if (url.endsWith('/v1/vault/bootstrap')) {
        return Promise.resolve(
          jsonResp({
            latestSeq: 1,
            minRetainedSeq: 0,
            storageUsedBytes: 5000,
            singletons: [],
            books: [],
          }),
        );
      }
      if (url.endsWith('/v1/vault/batch')) {
        return Promise.resolve(
          jsonResp(
            { error: { code: 'GLOBAL_STORAGE_LIMIT_REACHED', message: 'Breaker active' } },
            507,
          ),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    await store.recoverWithRecoveryKey({
      email: 'rec@example.com',
      recoveryKey: rec.formatted,
      newMasterPassword: 'brand-new-password',
    });
    expect(store.isUnlocked).toBe(true);
    expect(store.account?.vaultCrypto.keyVersion).toBe(2);

    // Triggering sync when backend trips 507 sets storageWritePaused = true cleanly
    await expect(store.syncNow()).rejects.toBeInstanceOf(CloudApiError);
    expect(store.account?.storageWritePaused).toBe(true);

    // Sanity check: login flow with new password matches wrapped key
    const kdfSaltBytes = Uint8Array.from(atob(store.account!.vaultCrypto.kdfSalt), (c) =>
      c.charCodeAt(0),
    );
    const derived = await deriveMasterKey(
      'brand-new-password',
      'pbkdf2-sha256',
      { iterations: 10_000 },
      kdfSaltBytes,
    );
    const { authKeyBase64 } = await splitMasterKey(derived);
    expect(bytesToBase64(kdfSaltBytes)).toBe(store.account!.vaultCrypto.kdfSalt);
    expect(authKeyBase64.length).toBeGreaterThan(20);
  });

  it('delegates fetchChapterOnDemand, fetchBookMemories, and deleteBookRemote when unlocked', async () => {
    const store = useCloudSyncStore();
    const dek = generateVaultKey();
    store.account = {
      key: 'account',
      email: 'reader@example.com',
      userId: 'u-del',
      sessionId: 's-1',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 2,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 8000,
      storageDriver: 'durable-object',
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256',
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.setUnlockedForTesting(dek, 'acc-1');

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (url.includes('/v1/vault/items/chapter') && init?.method === 'GET') {
        return Promise.resolve(
          jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404),
        );
      }
      if (url.endsWith('/v1/vault/books/b1/memories')) {
        return Promise.resolve(jsonResp({ memories: [] }));
      }
      if (url.endsWith('/v1/vault/books/b1') && init?.method === 'DELETE') {
        return Promise.resolve(
          jsonResp({
            bookId: 'b1',
            deletedCount: 2,
            latestSeq: 9,
            storageUsedBytes: 1200,
          }),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    expect(await store.fetchChapterOnDemand('b1', 'c1')).toBeUndefined();
    expect(await store.fetchBookMemories('b1')).toBe(0);
    await store.deleteBookRemote('b1');
    // deleteBookRemote MUST NOT advance pull cursor lastSyncedSeq (remains 2)
    expect(store.account.lastSyncedSeq).toBe(2);
    expect(store.account.storageUsedBytes).toBe(1200);
  });

  it('shares a single token refresh across concurrent actions after reload and discards stale overview responses after logout', async () => {
    const store = useCloudSyncStore();
    const dek = generateVaultKey();
    store.account = {
      key: 'account',
      email: 'reader@example.com',
      userId: 'u-conc',
      sessionId: 's-conc',
      enabled: true,
      useCookie: false,
      refreshToken: 'rt-persisted',
      lastSyncedSeq: 1,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 1000,
      storageDriver: 'durable-object',
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256',
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    // Simulate post-reload state: unlocked locally with null accessToken
    store.setUnlockedForTesting(dek, null);

    let refreshCalls = 0;
    let resolveDelayedMe!: (r: Response) => void;
    let delayMe = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = urlFromInput(input);
      if (url.endsWith('/v1/auth/refresh')) {
        refreshCalls += 1;
        return Promise.resolve(
          jsonResp({
            accessToken: 'acc-restored',
            accessTokenExpiresIn: 900,
            refreshToken: 'rt-rotated',
            refreshTokenExpiresAt: Date.now() + 86400_000,
            sessionId: 's-conc-rotated',
            user: {
              id: 'u-conc',
              email: 'reader@example.com',
              role: 'user',
              planId: 'free',
              quotaBytes: 20_000_000,
              storageUsedBytes: 1000,
            },
            vaultCrypto: {
              kdfAlg: 'pbkdf2-sha256',
              kdfParams: { iterations: 10_000 },
              kdfSalt: 'AAAA',
              wrappedVaultKey: 'BBBB',
              keyVersion: 1,
            },
          }),
        );
      }
      if (url.endsWith('/v1/me')) {
        const resp = jsonResp({
          user: {
            id: 'u-conc',
            email: 'reader@example.com',
            role: 'user',
            status: 'active',
            createdAt: 1,
          },
          plan: {
            id: 'free',
            name: 'Free',
            quotaBytes: 20_000_000,
            maxItemBytes: 1_000_000,
            dailyWriteOpsLimit: 2000,
            membershipExpiresAt: null,
          },
          storage: {
            driver: 'durable-object',
            usedBytes: 2500,
            doStorageBytes: 2500,
            logicalContentBytes: 2000,
            quotaBytes: 20_000_000,
            latestSeq: 2,
            itemCounts: { singleton: 0, book: 0, chapter: 0, memory: 0 },
            tombstoneCount: 0,
            dailyWriteOpsUsed: 0,
            dailyWriteOpsLimit: 2000,
          },
          system: { storageWritePaused: false },
        });
        if (delayMe) {
          return new Promise<Response>((resolve) => {
            resolveDelayedMe = resolve;
          });
        }
        return Promise.resolve(resp);
      }
      if (url.endsWith('/v1/me/sessions')) {
        return Promise.resolve(jsonResp({ sessions: [] }));
      }
      if (url.includes('/v1/vault/changes')) {
        return Promise.resolve(
          jsonResp({
            latestSeq: 1,
            minRetainedSeq: 0,
            resetRequired: false,
            hasMore: false,
            changes: [],
          }),
        );
      }
      if (url.endsWith('/v1/vault/batch')) {
        return Promise.resolve(jsonResp({ latestSeq: 2, applied: [], storageUsedBytes: 2500 }));
      }
      if (url.endsWith('/v1/auth/logout')) {
        return Promise.resolve(jsonResp({ ok: true }));
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    // Concurrent syncNow + refreshAccountOverview share ONE refresh call even when refresh rotates sessionId
    await Promise.all([store.syncNow(), store.refreshAccountOverview()]);
    expect(refreshCalls).toBe(1);
    expect(store.account?.sessionId).toBe('s-conc-rotated');
    expect(store.account?.storageUsedBytes).toBe(2500);
    expect(store.lastSyncSummary).not.toBeNull();

    // Trigger overview, then log out BEFORE overview resolves -> stale overview MUST be discarded
    delayMe = true;
    const inflightOverview = store.refreshAccountOverview();
    await store.logout(false);
    expect(store.account).toBeNull();
    expect(store.isLoggedIn).toBe(false);

    resolveDelayedMe(
      jsonResp({
        user: {
          id: 'u-conc',
          email: 'reader@example.com',
          role: 'user',
          status: 'active',
          createdAt: 1,
        },
        plan: {
          id: 'free',
          name: 'Free',
          quotaBytes: 20_000_000,
          maxItemBytes: 1_000_000,
          dailyWriteOpsLimit: 2000,
          membershipExpiresAt: null,
        },
        storage: {
          driver: 'durable-object',
          usedBytes: 9999,
          doStorageBytes: 9999,
          logicalContentBytes: 9000,
          quotaBytes: 20_000_000,
          latestSeq: 2,
          itemCounts: { singleton: 0, book: 0, chapter: 0, memory: 0 },
          tombstoneCount: 0,
          dailyWriteOpsUsed: 0,
          dailyWriteOpsLimit: 2000,
        },
        system: { storageWritePaused: false },
      }),
    );
    await inflightOverview;

    expect(store.account).toBeNull();
    expect(store.isLoggedIn).toBe(false);
    expect(await CloudVaultMetaService.loadAccount()).toBeUndefined();
  });

  it('wires loadChapterWithCloudSync for on-demand chapter fetch and booksStore.deleteBook for durable remote deletion', async () => {
    const { loadChapterWithCloudSync } =
      await import('src/composables/book-details/useCloudChapterLoader');
    const { useBooksStore } = await import('src/stores/books');
    const { encryptVaultItem } = await import('src/services/cloud/cloud-crypto');
    const { cloudBookKey, cloudChapterKey } = await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const dek = generateVaultKey();
    const userId = 'u-wire';

    const account = {
      key: 'account' as const,
      email: 'wire@example.com',
      userId,
      sessionId: 's-wire',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 1,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 5000,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);
    store.setUnlockedForTesting(dek, 'acc-wire');

    const chKey = cloudChapterKey('book-w', 'ch-w');
    const remoteCipher = await encryptVaultItem(dek, userId, chKey, 1, {
      bookId: 'book-w',
      chapterId: 'ch-w',
      paragraphs: [
        {
          id: 'p1',
          text: '云端按需正文',
          selectedTranslationId: '',
          translations: [],
        },
      ],
    });

    let remoteDeleteCalls = 0;
    let failDelete = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (url.includes(encodeURIComponent(chKey)) && init?.method === 'GET') {
        return Promise.resolve(
          jsonResp({
            item: {
              key: chKey,
              kind: 'chapter',
              bookId: 'book-w',
              itemId: 'ch-w',
              version: 2,
              seq: 4,
              cipherVersion: 1,
              ciphertextBase64: remoteCipher,
              ciphertextSha256: 'sha-w',
              sizeBytes: 120,
              deleted: false,
              updatedAt: 2000,
            },
          }),
        );
      }
      if (url.endsWith('/v1/vault/books/book-w') && init?.method === 'DELETE') {
        remoteDeleteCalls += 1;
        if (failDelete) {
          return Promise.resolve(jsonResp({ error: { code: 'OFFLINE', message: 'offline' } }, 503));
        }
        return Promise.resolve(
          jsonResp({ bookId: 'book-w', deletedCount: 2, latestSeq: 8, storageUsedBytes: 100 }),
        );
      }
      if (url.includes('/v1/vault/changes')) {
        return Promise.resolve(
          jsonResp({
            latestSeq: 1,
            minRetainedSeq: 0,
            resetRequired: false,
            hasMore: false,
            changes: [],
          }),
        );
      }
      if (url.endsWith('/v1/vault/batch')) {
        return Promise.resolve(jsonResp({ latestSeq: 9, applied: [], storageUsedBytes: 100 }));
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    // 1. Opening a chapter without local content fetches it on demand from cloud
    const loadedChapter = await loadChapterWithCloudSync('book-w', {
      id: 'ch-w',
      title: 'Ch W',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
    });
    expect(loadedChapter.content?.[0]?.text).toBe('云端按需正文');

    // 2. Deleting a book locally persists durable deletedLocally tombstone even when remote DELETE fails offline
    await booksStore.addBook({
      id: 'book-w',
      title: 'Wire Book',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [],
    });
    await booksStore.deleteBook('book-w');
    expect(remoteDeleteCalls).toBe(1);
    const pendingTombstone = await CloudVaultMetaService.getItem(cloudBookKey('book-w'));
    expect(pendingTombstone?.deletedLocally).toBe(true);

    // 3. Subsequent syncNow flushes the pending book cascade deletion when back online
    failDelete = false;
    await store.syncNow();
    expect(remoteDeleteCalls).toBe(2);
    const deletedMeta = await CloudVaultMetaService.getItem(cloudBookKey('book-w'));
    expect(deletedMeta?.confirmedDeleteSeq).toBe(8);
    expect(deletedMeta?.deletedLocally).toBe(false);
    expect(deletedMeta?.dirty).toBe(false);
  });

  it('replaces local cover history snapshot when remote deletes covers (including empty list) without re-uploading deleted covers', async () => {
    const { useCoverHistoryStore } = await import('src/stores/cover-history');
    const { encryptVaultItem, sha256HexString } = await import('src/services/cloud/cloud-crypto');
    const { cloudSingletonKey } = await import('src/models/cloud-sync');
    const { canonicalStringify } = await import('src/utils/canonical-json');
    const { sortCoversById } = await import('src/utils/sync-strip');

    const store = useCloudSyncStore();
    const coverStore = useCoverHistoryStore();
    const dek = generateVaultKey();
    const userId = 'u-cover';
    const coverKey = cloudSingletonKey('cover_history');

    const coverKeep = {
      id: 'cov-1',
      url: 'https://example.com/1.jpg',
      addedAt: new Date('2026-12-01T00:00:00Z'),
    };
    const coverDeleted = {
      id: 'cov-2',
      url: 'https://example.com/2.jpg',
      addedAt: new Date('2026-12-02T00:00:00Z'),
    };
    await coverStore.replaceHistory([coverKeep, coverDeleted]);

    const initialHash = await sha256HexString(
      canonicalStringify(sortCoversById([coverKeep, coverDeleted])),
    );
    await CloudVaultMetaService.putItems([
      {
        key: `item:${coverKey}`,
        vaultKey: coverKey,
        kind: 'singleton',
        bookId: null,
        itemId: 'cover_history',
        version: 1,
        seq: 1,
        localHash: initialHash,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const account = {
      key: 'account' as const,
      email: 'cover@example.com',
      userId,
      sessionId: 's-cover',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 1,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 1024,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);
    store.setUnlockedForTesting(dek, 'acc-cover');

    const v2Cipher = await encryptVaultItem(dek, userId, coverKey, 1, [coverKeep]);
    const v3Cipher = await encryptVaultItem(dek, userId, coverKey, 1, []);
    let phase: 'v2' | 'v3' = 'v2';
    const pushedCoverOps: unknown[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (url.includes('/v1/vault/changes')) {
        const version = phase === 'v2' ? 2 : 3;
        const seq = phase === 'v2' ? 2 : 3;
        return Promise.resolve(
          jsonResp({
            latestSeq: seq,
            minRetainedSeq: 0,
            resetRequired: false,
            hasMore: false,
            changes: [
              {
                key: coverKey,
                kind: 'singleton',
                bookId: null,
                itemId: 'cover_history',
                version,
                seq,
                cipherVersion: 1,
                ciphertextSha256: `sha-cov-${version}`,
                sizeBytes: 64,
                deleted: false,
                updatedAt: 2000 + version,
              },
            ],
          }),
        );
      }
      if (url.includes(encodeURIComponent(coverKey)) && init?.method === 'GET') {
        const version = phase === 'v2' ? 2 : 3;
        return Promise.resolve(
          jsonResp({
            item: {
              key: coverKey,
              kind: 'singleton',
              bookId: null,
              itemId: 'cover_history',
              version,
              seq: version,
              cipherVersion: 1,
              ciphertextBase64: phase === 'v2' ? v2Cipher : v3Cipher,
              ciphertextSha256: `sha-cov-${version}`,
              sizeBytes: 64,
              deleted: false,
              updatedAt: 2000 + version,
            },
          }),
        );
      }
      if (url.endsWith('/v1/vault/batch') && init?.method === 'POST') {
        const body = JSON.parse(bodyToString(init.body)) as {
          operations: Array<{ key: string }>;
        };
        for (const op of body.operations) {
          if (op.key === coverKey) pushedCoverOps.push(op);
        }
        return Promise.resolve(
          jsonResp({
            latestSeq: 9,
            storageUsedBytes: 1024,
            applied: body.operations.map((op, i) => ({
              key: op.key,
              kind: 'singleton',
              bookId: null,
              itemId: op.key.split(':').at(-1)!,
              version: 1,
              seq: 10 + i,
              cipherVersion: 1,
              ciphertextSha256: 'sha',
              sizeBytes: 50,
              deleted: false,
              updatedAt: 5000,
            })),
          }),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    // Phase 1: remote deleted cov-2 -> local store must drop cov-2 and NOT re-upload cover_history
    await store.syncNow();
    expect(coverStore.covers.map((c) => c.id)).toEqual(['cov-1']);
    expect(pushedCoverOps).toHaveLength(0);

    // Phase 2: remote deleted all covers ([]) -> local store must become empty and NOT re-upload
    phase = 'v3';
    await store.syncNow();
    expect(coverStore.covers).toEqual([]);
    expect(pushedCoverOps).toHaveLength(0);
  });

  it('hydrates historical book memories on book open and translation selection after bootstrap with offline fallback', async () => {
    const { preloadBookMemoriesFromCloud } =
      await import('src/composables/book-details/useCloudChapterLoader');
    const { selectRelevantMemoriesForChunk } =
      await import('src/services/agent-base/chunk/chunk-memories');
    const { MemoryService } = await import('src/services/memory-service');
    const { encryptVaultItem } = await import('src/services/cloud/cloud-crypto');
    const { cloudBookKey, cloudMemoryKey } = await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    const dek = generateVaultKey();
    const userId = 'u-mem-warm';
    const bookId = 'book-mem-warm';
    const memKey = cloudMemoryKey(bookId, 'm-hist');

    const account = {
      key: 'account' as const,
      email: 'memwarm@example.com',
      userId,
      sessionId: 's-mem-warm',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 10,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 2048,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);
    store.setUnlockedForTesting(dek, 'acc-mem-warm');

    // Simulate post-bootstrap state: book metadata synced, memoriesHydrated = false
    await CloudVaultMetaService.putItems([
      {
        key: `item:${cloudBookKey(bookId)}`,
        vaultKey: cloudBookKey(bookId),
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 10,
        localHash: 'book-hash',
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const remoteMemCipher = await encryptVaultItem(dek, userId, memKey, 1, {
      id: 'm-hist',
      bookId,
      summary: '月咏禁咒设定',
      content: '月咏禁咒只能在满月之夜由巫女咏唱',
      createdAt: 1000,
      lastAccessedAt: 1000,
    });

    let memoryFetchCalls = 0;
    let offline = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (url.endsWith(`/v1/vault/books/${bookId}/memories`) && init?.method === 'GET') {
        memoryFetchCalls += 1;
        if (offline) {
          return Promise.resolve(jsonResp({ error: { code: 'OFFLINE', message: 'offline' } }, 503));
        }
        return Promise.resolve(
          jsonResp({
            memories: [
              {
                key: memKey,
                kind: 'memory',
                bookId,
                itemId: 'm-hist',
                version: 1,
                seq: 3,
                cipherVersion: 1,
                ciphertextBase64: remoteMemCipher,
                ciphertextSha256: 'sha-m-hist',
                sizeBytes: 120,
                deleted: false,
                updatedAt: 1000,
              },
            ],
          }),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    // 1. Offline book open degrades gracefully without throwing or poisoning hydration state
    const offlineCount = await preloadBookMemoriesFromCloud(bookId);
    expect(offlineCount).toBe(0);
    expect(memoryFetchCalls).toBe(1);

    // 2. Once online, translation memory selection hydrates historical memories on first read
    offline = false;
    const selected = await selectRelevantMemoriesForChunk(
      bookId,
      '巫女在满月之夜开始咏唱月咏禁咒',
      [
        {
          id: 't-spell',
          name: '月咏禁咒',
          translation: { id: 'tr-1', translation: '月咏禁咒', aiModelId: 'm1' },
        },
      ],
    );
    expect(memoryFetchCalls).toBe(2);
    expect(selected.totalMemoryCount).toBe(1);
    expect(selected.memories.some((m) => m.id === 'm-hist')).toBe(true);
    const stored = await MemoryService.getAllBookMemories(bookId);
    expect(stored.map((m) => m.id)).toEqual(['m-hist']);

    // 3. Subsequent opens/reads skip redundant network requests once hydrated
    const secondCount = await preloadBookMemoriesFromCloud(bookId);
    expect(secondCount).toBe(0);
    expect(memoryFetchCalls).toBe(2);
  });

  it('fetches uncached and invalidated cloud chapters via shared book-access and background task-queue-runner', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { useAIModelsStore } = await import('src/stores/ai-models');
    const { ChapterContentService } = await import('src/services/chapter-content-service');
    const { encryptVaultItem } = await import('src/services/cloud/cloud-crypto');
    const { cloudChapterKey } = await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const aiModelsStore = useAIModelsStore();
    const dek = generateVaultKey();
    const userId = 'u-bg-task';
    const bookId = 'book-bg';
    const ch1Id = 'ch-bg-1';
    const ch2Id = 'ch-bg-2';

    const account = {
      key: 'account' as const,
      email: 'bgtask@example.com',
      userId,
      sessionId: 's-bg',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 10,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 2048,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);
    store.setUnlockedForTesting(dek, 'acc-bg');

    await booksStore.addBook({
      id: bookId,
      title: 'Bootstrap Book',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            { id: ch1Id, title: 'Ch 1', createdAt: new Date(1000), lastEdited: new Date(1000) },
            { id: ch2Id, title: 'Ch 2', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    });
    await aiModelsStore.addModel({
      id: 'm-bg',
      name: 'Test Model',
      provider: 'openai',
      model: 'gpt-test',
      temperature: 0.3,
      maxInputTokens: 32_000,
      maxOutputTokens: 4096,
      apiKey: 'sk-test',
      baseUrl: 'https://example.com',
      enabled: true,
      lastEdited: new Date(1000),
      isDefault: {
        translation: { enabled: true, temperature: 0.3 },
        proofreading: { enabled: true, temperature: 0.3 },
        termsTranslation: { enabled: false, temperature: 0.3 },
        assistant: { enabled: false, temperature: 0.3 },
      },
    });

    const ch1Key = cloudChapterKey(bookId, ch1Id);
    const ch2Key = cloudChapterKey(bookId, ch2Id);
    const ch1Cipher = await encryptVaultItem(dek, userId, ch1Key, 1, {
      bookId,
      chapterId: ch1Id,
      paragraphs: [
        { id: 'p-bg-1', text: '云端后台正文一', selectedTranslationId: '', translations: [] },
      ],
    });
    const ch2Cipher = await encryptVaultItem(dek, userId, ch2Key, 1, {
      bookId,
      chapterId: ch2Id,
      paragraphs: [
        { id: 'p-bg-2', text: '云端批量翻译正文二', selectedTranslationId: '', translations: [] },
      ],
    });

    // Seed stale previously-synced cached content for ch1 and mark remoteNeedsFetch = true
    const staleCh1Paragraphs = [
      { id: 'p-bg-1', text: '过时本地缓存', selectedTranslationId: '', translations: [] },
    ];
    await ChapterContentService.saveChapterContent(ch1Id, staleCh1Paragraphs, { bookId });
    const storedStaleCh1 = (await ChapterContentService.loadChapterContent(ch1Id)) ?? [];
    const staleCh1Hash = await sha256HexString(
      canonicalStringify({ bookId, chapterId: ch1Id, paragraphs: storedStaleCh1 }),
    );
    await CloudVaultMetaService.putItems([
      {
        key: `item:${ch1Key}`,
        vaultKey: ch1Key,
        kind: 'chapter',
        bookId,
        itemId: ch1Id,
        version: 1,
        remoteVersion: 2,
        seq: 10,
        localHash: staleCh1Hash,
        remoteNeedsFetch: true,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (url.includes(encodeURIComponent(ch1Key)) && init?.method === 'GET') {
        return Promise.resolve(
          jsonResp({
            item: {
              key: ch1Key,
              kind: 'chapter',
              bookId,
              itemId: ch1Id,
              version: 2,
              seq: 11,
              cipherVersion: 1,
              ciphertextBase64: ch1Cipher,
              ciphertextSha256: 'sha-bg-1',
              sizeBytes: 120,
              deleted: false,
              updatedAt: 2000,
            },
          }),
        );
      }
      if (url.includes(encodeURIComponent(ch2Key)) && init?.method === 'GET') {
        return Promise.resolve(
          jsonResp({
            item: {
              key: ch2Key,
              kind: 'chapter',
              bookId,
              itemId: ch2Id,
              version: 1,
              seq: 12,
              cipherVersion: 1,
              ciphertextBase64: ch2Cipher,
              ciphertextSha256: 'sha-bg-2',
              sizeBytes: 120,
              deleted: false,
              updatedAt: 2000,
            },
          }),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    // 1. Shared loader refreshes invalidated chapter and resolves bookId automatically in loadChapterParagraphs
    const refreshed = await loadBookChapterParagraphs(bookId, ch1Id);
    expect(refreshed?.[0]?.text).toBe('云端后台正文一');
    const viaChapter = await loadChapterParagraphs({
      id: ch2Id,
      title: 'Ch 2',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
    });
    expect(viaChapter[0]?.text).toBe('云端批量翻译正文二');

    // Clear ch2 local cache so task-queue-runner must fetch it on demand from cloud
    await ChapterContentService.deleteChapterContent(ch2Id, { bookId });

    const seenTexts: string[] = [];
    vi.spyOn(TranslationService, 'translate').mockImplementation((paragraphs) => {
      seenTexts.push(...paragraphs.map((p) => p.text));
      return Promise.resolve({
        text: '',
        paragraphTranslations: paragraphs.map((p) => ({
          id: p.id,
          translation: `译:${p.text}`,
        })),
        actions: [],
      });
    });

    await runQueueItemWithStores(
      {
        id: 'q-bg-1',
        kind: 'translation',
        mode: 'continue',
        origin: 'batch',
        order: 0,
        bookId,
        chapterId: ch2Id,
        status: 'running',
        targetParagraphIds: [],
        completedParagraphIds: [],
        aiTaskIds: [],
        enqueuedAt: 1000,
      },
      new AbortController().signal,
      { persistItem: () => Promise.resolve() },
    );

    expect(seenTexts).toEqual(['云端批量翻译正文二']);
  });

  it('cancels in-flight syncNow on logout so delayed bootstrap response never imports old books or recreates cloud-sync-meta', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { encryptVaultItem } = await import('src/services/cloud/cloud-crypto');
    const { cloudBookKey } = await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const dek = generateVaultKey();
    const userId = 'u-logout-race';
    const leakedBookKey = cloudBookKey('book-leaked');

    const account = {
      key: 'account' as const,
      email: 'race@example.com',
      userId,
      sessionId: 's-race',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 0,
      lastSyncTime: 0,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 0,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);
    store.setUnlockedForTesting(dek, 'acc-race');

    const leakedCipher = await encryptVaultItem(dek, userId, leakedBookKey, 1, {
      id: 'book-leaked',
      title: 'Old Account Book',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [],
    });

    let resolveBootstrap!: (resp: Response) => void;
    let batchCalled = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (url.endsWith('/v1/vault/bootstrap') && init?.method === 'GET') {
        return new Promise<Response>((resolve) => {
          resolveBootstrap = resolve;
        });
      }
      if (url.endsWith('/v1/auth/logout') && init?.method === 'POST') {
        return Promise.resolve(jsonResp({ ok: true }));
      }
      if (url.endsWith('/v1/vault/batch')) {
        batchCalled = true;
        return Promise.resolve(jsonResp({ latestSeq: 1, applied: [], storageUsedBytes: 0 }));
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    const inflightSync = store.syncNow();
    await Promise.resolve();
    await store.logout();

    // Delayed bootstrap response arrives AFTER logout wiped local session & cloud-sync-meta
    resolveBootstrap(
      jsonResp({
        latestSeq: 10,
        minRetainedSeq: 0,
        storageUsedBytes: 512,
        singletons: [],
        books: [
          {
            key: leakedBookKey,
            kind: 'book',
            bookId: 'book-leaked',
            itemId: 'book-leaked',
            version: 1,
            seq: 10,
            cipherVersion: 1,
            ciphertextBase64: leakedCipher,
            ciphertextSha256: 'sha-leak',
            sizeBytes: 120,
            deleted: false,
            updatedAt: 2000,
          },
        ],
      }),
    );

    await inflightSync;
    expect(booksStore.getBookById('book-leaked')).toBeUndefined();
    expect(await CloudVaultMetaService.listAllItems()).toEqual([]);
    expect(await CloudVaultMetaService.loadAccount()).toBeUndefined();
    expect(batchCalled).toBe(false);
    expect(store.isSyncing).toBe(false);
    expect(store.lastError).toBeNull();
  });

  it('replaces book snapshot when remote clears optional fields (cover/author/description) without re-uploading deleted fields or losing chapters', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { ChapterContentService } = await import('src/services/chapter-content-service');
    const { encryptVaultItem } = await import('src/services/cloud/cloud-crypto');
    const { cloudBookKey } = await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const dek = generateVaultKey();
    const userId = 'u-snap';
    const bookId = 'book-snap';
    const chId = 'ch-snap-1';

    const account = {
      key: 'account' as const,
      email: 'snap@example.com',
      userId,
      sessionId: 's-snap',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 1,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 512,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);
    store.setUnlockedForTesting(dek, 'acc-snap');

    await booksStore.addBook({
      id: bookId,
      title: 'Cover Book',
      author: 'Old Author',
      description: 'Old Desc',
      cover: { url: 'https://example.com/old-cover.png' },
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
    });
    await ChapterContentService.saveChapterContent(
      chId,
      [{ id: 'p1', text: '章节独立正文保留', selectedTranslationId: '', translations: [] }],
      { bookId },
    );

    const bookKey = cloudBookKey(bookId);
    const localStored = booksStore.getBookById(bookId)!;
    const { stripNovelLocalFields } = await import('src/utils/sync-strip');
    const localStripped = stripNovelLocalFields({
      ...localStored,
      volumes: localStored.volumes?.map((v) => ({
        ...v,
        chapters: v.chapters?.map(
          ({ content: _c, contentLoaded: _cl, originalContent: _oc, ...m }) => m,
        ),
      })),
    });
    const prevHash = await sha256HexString(canonicalStringify(localStripped));
    await CloudVaultMetaService.putItems([
      {
        key: `item:${bookKey}`,
        vaultKey: bookKey,
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 1,
        localHash: prevHash,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    // Remote device A cleared cover and description (omitted in remote snapshot)
    const remoteClearedBook = {
      id: bookId,
      title: 'Cover Book',
      author: 'Old Author',
      createdAt: new Date(1000),
      lastEdited: new Date(2000),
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
    const remoteCipher = await encryptVaultItem(dek, userId, bookKey, 1, remoteClearedBook);

    const pushedBookKeys: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (url.includes('/v1/vault/changes')) {
        return Promise.resolve(
          jsonResp({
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
                sizeBytes: 150,
                deleted: false,
                updatedAt: 2000,
              },
            ],
          }),
        );
      }
      if (url.includes(encodeURIComponent(bookKey)) && init?.method === 'GET') {
        return Promise.resolve(
          jsonResp({
            item: {
              key: bookKey,
              kind: 'book',
              bookId,
              itemId: bookId,
              version: 2,
              seq: 2,
              cipherVersion: 1,
              ciphertextBase64: remoteCipher,
              ciphertextSha256: 'sha-clr',
              sizeBytes: 150,
              deleted: false,
              updatedAt: 2000,
            },
          }),
        );
      }
      if (url.endsWith('/v1/vault/batch')) {
        const body = JSON.parse(bodyToString(init?.body)) as { operations: Array<{ key: string }> };
        pushedBookKeys.push(...body.operations.filter((o) => o.key === bookKey).map((o) => o.key));
        return Promise.resolve(
          jsonResp({
            latestSeq: 3,
            storageUsedBytes: 600,
            applied: body.operations.map((o, idx) => ({
              key: o.key,
              kind: o.key.startsWith('chapter:') ? 'chapter' : 'singleton',
              bookId: o.key.startsWith('chapter:') ? bookId : null,
              itemId: o.key.split(':').at(-1) ?? o.key,
              version: 1,
              seq: 3 + idx,
              cipherVersion: 1,
              sizeBytes: 100,
              deleted: false,
              updatedAt: 3000,
            })),
          }),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    await store.syncNow();

    const updated = booksStore.getBookById(bookId);
    expect(updated?.cover).toBeUndefined();
    expect(updated?.description).toBeUndefined();
    expect(updated?.author).toBe('Old Author');
    // Independent chapter content in IndexedDB must stay intact
    const storedCh = await ChapterContentService.loadChapterContent(chId);
    expect(storedCh?.[0]?.text).toBe('章节独立正文保留');
    // Book must NOT be pushed back as dirty after applying remote cleared snapshot
    expect(pushedBookKeys).toEqual([]);
  });

  it('hydrates uncached chapters and historical memories before full backup export and aborts when cloud data is unavailable or locked', async () => {
    const { loadBooksWithContentAndMemories } = await import('src/composables/useElectronSettings');
    const { useBooksStore } = await import('src/stores/books');
    const { encryptVaultItem } = await import('src/services/cloud/cloud-crypto');
    const { cloudBookKey, cloudChapterKey, cloudMemoryKey } = await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const dek = generateVaultKey();
    const userId = 'u-export';
    const bookId = 'book-export';
    const chId = 'ch-export-1';
    const memId = 'm-export-1';

    const account = {
      key: 'account' as const,
      email: 'export@example.com',
      userId,
      sessionId: 's-export',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 10,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 1024,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);

    await booksStore.addBook({
      id: bookId,
      title: 'Export Book',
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
    });

    const bookKey = cloudBookKey(bookId);
    const chKey = cloudChapterKey(bookId, chId);
    const memKey = cloudMemoryKey(bookId, memId);
    await CloudVaultMetaService.putItems([
      {
        key: `item:${bookKey}`,
        vaultKey: bookKey,
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 10,
        memoriesHydrated: false,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    // 1. Locked vault with uncached chapter / unhydrated memories MUST abort export clearly
    store.setUnlockedForTesting(null);
    await expect(loadBooksWithContentAndMemories(booksStore.books)).rejects.toThrow(/解锁/);

    // 2. Unlocked vault + offline/cloud error MUST abort export instead of silently exporting empty []
    store.setUnlockedForTesting(dek, 'acc-export');
    let failCloud = true;
    const chCipher = await encryptVaultItem(dek, userId, chKey, 1, {
      bookId,
      chapterId: chId,
      paragraphs: [
        { id: 'p-exp', text: '云端完整导出正文', selectedTranslationId: '', translations: [] },
      ],
    });
    const memCipher = await encryptVaultItem(dek, userId, memKey, 1, {
      id: memId,
      bookId,
      summary: '云端完整导出记忆',
      content: '完整历史记忆',
      createdAt: 1000,
      lastAccessedAt: 1000,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (failCloud) {
        return Promise.resolve(jsonResp({ error: { code: 'OFFLINE', message: 'offline' } }, 503));
      }
      const url = urlFromInput(input);
      if (url.includes(encodeURIComponent(chKey)) && init?.method === 'GET') {
        return Promise.resolve(
          jsonResp({
            item: {
              key: chKey,
              kind: 'chapter',
              bookId,
              itemId: chId,
              version: 1,
              seq: 10,
              cipherVersion: 1,
              ciphertextBase64: chCipher,
              ciphertextSha256: 'sha-exp-ch',
              sizeBytes: 120,
              deleted: false,
              updatedAt: 1000,
            },
          }),
        );
      }
      if (url.endsWith(`/v1/vault/books/${encodeURIComponent(bookId)}/memories`)) {
        return Promise.resolve(
          jsonResp({
            memories: [
              {
                key: memKey,
                kind: 'memory',
                bookId,
                itemId: memId,
                version: 1,
                seq: 10,
                cipherVersion: 1,
                ciphertextBase64: memCipher,
                ciphertextSha256: 'sha-exp-mem',
                sizeBytes: 120,
                deleted: false,
                updatedAt: 1000,
              },
            ],
          }),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    await expect(loadBooksWithContentAndMemories(booksStore.books)).rejects.toThrow();

    // 3. Unlocked vault + cloud reachable hydrates missing chapter & memories for complete backup
    failCloud = false;
    const exported = await loadBooksWithContentAndMemories(booksStore.books);
    expect(exported.novelsWithContent[0]?.volumes?.[0]?.chapters?.[0]?.content?.[0]?.text).toBe(
      '云端完整导出正文',
    );
    expect(exported.memories.map((m) => m.id)).toEqual([memId]);
  });

  it('survives replayed cloud delete tombstones when user undoes online delete via restoreDeletedBook', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { restoreDeletedBook } = await import('src/services/agent-base/library/library');
    const { cloudBookKey } = await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const dek = generateVaultKey();
    const userId = 'u-restore';
    const bookId = 'book-restore';
    const bookKey = cloudBookKey(bookId);

    const account = {
      key: 'account' as const,
      email: 'restore@example.com',
      userId,
      sessionId: 's-restore',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 5,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 512,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);
    store.setUnlockedForTesting(dek, 'acc-restore');

    const originalBook = {
      id: bookId,
      title: 'Undo Target Book',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [],
    };
    await booksStore.addBook(originalBook);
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
    ]);

    const pushedKeys: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (
        url.endsWith(`/v1/vault/books/${encodeURIComponent(bookId)}`) &&
        init?.method === 'DELETE'
      ) {
        return Promise.resolve(
          jsonResp({ bookId, deletedCount: 1, latestSeq: 7, storageUsedBytes: 0 }),
        );
      }
      if (url.includes('/v1/vault/changes')) {
        return Promise.resolve(
          jsonResp({
            latestSeq: 7,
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
                seq: 7,
                cipherVersion: 1,
                sizeBytes: 0,
                deleted: true,
                updatedAt: 2000,
              },
            ],
          }),
        );
      }
      if (url.endsWith('/v1/vault/batch')) {
        const body = JSON.parse(bodyToString(init?.body)) as {
          operations: Array<{ op: string; key: string; expectedVersion?: number }>;
        };
        pushedKeys.push(...body.operations.filter((o) => o.op === 'put').map((o) => o.key));
        return Promise.resolve(
          jsonResp({
            latestSeq: 8,
            storageUsedBytes: 256,
            applied: body.operations.map((o, idx) => ({
              key: o.key,
              kind: o.key === bookKey ? 'book' : 'singleton',
              bookId: o.key === bookKey ? bookId : null,
              itemId: o.key.split(':').at(-1) ?? o.key,
              version: (o.expectedVersion ?? 0) + 1,
              seq: 8 + idx,
              cipherVersion: 1,
              sizeBytes: 100,
              deleted: false,
              updatedAt: 3000,
            })),
          }),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    await booksStore.deleteBook(bookId);
    expect(booksStore.getBookById(bookId)).toBeUndefined();

    // User clicks Undo in delete toast
    expect(await restoreDeletedBook(originalBook)).toBe(true);
    expect(booksStore.getBookById(bookId)?.title).toBe('Undo Target Book');

    // Subsequent sync replays the confirmed deletion tombstone (seq 7) -> book must survive and re-upload!
    await store.syncNow();
    expect(booksStore.getBookById(bookId)?.title).toBe('Undo Target Book');
    expect(pushedKeys).toContain(bookKey);
  });

  it('updates in-memory booksStore chapter content when a dirty loaded chapter merges remote translations during conflict sync', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { ChapterContentService } = await import('src/services/chapter-content-service');
    const { encryptVaultItem } = await import('src/services/cloud/cloud-crypto');
    const { cloudBookKey, cloudChapterKey } = await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const dek = generateVaultKey();
    const userId = 'u-ch-mem-sync';
    const bookId = 'b-ch-mem';
    const chId = 'ch-mem-1';
    const bookKey = cloudBookKey(bookId);
    const chKey = cloudChapterKey(bookId, chId);

    const account = {
      key: 'account' as const,
      email: 'mem@example.com',
      userId,
      sessionId: 's-mem',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 1,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 200,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);
    store.setUnlockedForTesting(dek, 'acc-mem');

    const localParas = [
      {
        id: 'p1',
        text: '原文第一段',
        selectedTranslationId: 'tr-local',
        translations: [{ id: 'tr-local', translation: '本地新译文', aiModelId: 'm1' }],
      },
    ];
    const remoteParas = [
      {
        id: 'p1',
        text: '原文第一段',
        selectedTranslationId: 'tr-remote',
        translations: [{ id: 'tr-remote', translation: '远端新译文', aiModelId: 'm2' }],
      },
    ];

    await booksStore.addBook({
      id: bookId,
      title: 'Memory Refresh Book',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            {
              id: chId,
              title: 'Ch 1',
              createdAt: new Date(1000),
              lastEdited: new Date(2000),
              content: localParas,
              contentLoaded: true,
            },
          ],
        },
      ],
    });
    await ChapterContentService.saveChapterContent(chId, localParas, { bookId });
    const chapterRefBefore = booksStore.getBookById(bookId)?.volumes?.[0]?.chapters?.[0];

    await CloudVaultMetaService.putItems([
      {
        key: `item:${bookKey}`,
        vaultKey: bookKey,
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 1,
        localHash: 'stale-book-hash',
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
        seq: 1,
        localHash: 'old-baseline-hash',
        remoteNeedsFetch: false,
        dirty: true,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const remoteChapterCipher = await encryptVaultItem(dek, userId, chKey, 1, {
      bookId,
      chapterId: chId,
      paragraphs: remoteParas,
    });

    let batchCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (url.includes('/v1/vault/changes')) {
        return Promise.resolve(
          jsonResp({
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
                ciphertextSha256: 'sha-ch-v2',
                sizeBytes: 120,
                deleted: false,
                updatedAt: 2000,
              },
            ],
          }),
        );
      }
      if (url.endsWith('/v1/vault/batch')) {
        batchCalls += 1;
        const body = JSON.parse(bodyToString(init?.body)) as {
          operations: Array<{ op: string; key: string; expectedVersion?: number }>;
        };
        const chIdx = body.operations.findIndex((o) => o.key === chKey);
        if (batchCalls === 1 && chIdx >= 0) {
          return Promise.resolve(
            jsonResp(
              {
                error: { code: 'CONFLICT', message: 'version conflict' },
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
                    ciphertextBase64: remoteChapterCipher,
                    ciphertextSha256: 'sha-ch-v2',
                    sizeBytes: 120,
                    deleted: false,
                    updatedAt: 2000,
                  },
                },
              },
              409,
            ),
          );
        }
        return Promise.resolve(
          jsonResp({
            latestSeq: 3,
            storageUsedBytes: 300,
            applied: body.operations.map((o, idx) => ({
              key: o.key,
              kind: o.key.startsWith('chapter:')
                ? 'chapter'
                : o.key.startsWith('book:')
                  ? 'book'
                  : 'singleton',
              bookId: o.key.startsWith('singleton:') ? null : bookId,
              itemId: o.key.split(':').at(-1) ?? o.key,
              version: (o.expectedVersion ?? 0) + 1,
              seq: 3 + idx,
              cipherVersion: 1,
              ciphertextSha256: `sha-applied-${idx}`,
              sizeBytes: 120,
              deleted: false,
              updatedAt: 3000,
            })),
          }),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    await store.syncNow();

    const chapterAfter = booksStore.getBookById(bookId)?.volumes?.[0]?.chapters?.[0];
    expect(chapterAfter).not.toBe(chapterRefBefore);
    const inMemoryTransIds = chapterAfter?.content?.[0]?.translations.map((t) => t.id) ?? [];
    expect(inMemoryTransIds).toEqual(expect.arrayContaining(['tr-local', 'tr-remote']));

    // Returning to reading view passes booksStore's in-memory content into loadBookChapterParagraphs
    const loadedForReader = await loadBookChapterParagraphs(bookId, chId, chapterAfter?.content);
    expect(loadedForReader?.[0]?.translations.map((t) => t.id)).toEqual(
      expect.arrayContaining(['tr-local', 'tr-remote']),
    );
  });

  it('re-reads committed chapter content after cloud hydration even when the export caller passed stale inline chapter.content', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { loadBooksWithContentAndMemories } = await import('src/composables/useElectronSettings');
    const { ChapterContentService } = await import('src/services/chapter-content-service');
    const { encryptVaultItem } = await import('src/services/cloud/cloud-crypto');
    const { cloudBookKey, cloudChapterKey } = await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const dek = generateVaultKey();
    const userId = 'u-exp-stale-ref';
    const bookId = 'b-exp-stale-ref';
    const chId = 'ch-exp-stale-ref';
    const bookKey = cloudBookKey(bookId);
    const chKey = cloudChapterKey(bookId, chId);

    const account = {
      key: 'account' as const,
      email: 'exp-stale@example.com',
      userId,
      sessionId: 's-exp-stale',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 2,
      lastSyncTime: 2000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 200,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);
    store.setUnlockedForTesting(dek, 'acc-exp-stale');

    const staleLocalParas = [
      {
        id: 'p1',
        text: '原文段落',
        selectedTranslationId: 'tr-local',
        translations: [{ id: 'tr-local', translation: '旧本地译文', aiModelId: 'm1' }],
      },
    ];
    const remoteParas = [
      {
        id: 'p1',
        text: '原文段落',
        selectedTranslationId: 'tr-remote',
        translations: [{ id: 'tr-remote', translation: '远端最新译文', aiModelId: 'm2' }],
      },
    ];

    await booksStore.addBook({
      id: bookId,
      title: 'Stale Ref Export Book',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            {
              id: chId,
              title: 'Ch 1',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
              content: staleLocalParas,
              contentLoaded: true,
            },
          ],
        },
      ],
    });
    await ChapterContentService.saveChapterContent(chId, staleLocalParas, { bookId });
    await CloudVaultMetaService.putItems([
      {
        key: `item:${bookKey}`,
        vaultKey: bookKey,
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 1,
        memoriesHydrated: true,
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
        remoteVersion: 2,
        seq: 2,
        remoteNeedsFetch: true,
        dirty: true,
        deletedLocally: false,
        updatedAt: 2000,
      },
    ]);

    const remoteCipher = await encryptVaultItem(dek, userId, chKey, 1, {
      bookId,
      chapterId: chId,
      paragraphs: remoteParas,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = urlFromInput(input);
      if (url.includes(encodeURIComponent(chKey))) {
        return Promise.resolve(
          jsonResp({
            item: {
              key: chKey,
              kind: 'chapter',
              bookId,
              itemId: chId,
              version: 2,
              seq: 2,
              cipherVersion: 1,
              ciphertextBase64: remoteCipher,
              ciphertextSha256: 'sha-exp-v2',
              sizeBytes: 120,
              deleted: false,
              updatedAt: 2000,
            },
          }),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    // Capture the books array with stale inline chapter.content before hydration runs
    const capturedBooks = [...booksStore.books];
    const { novelsWithContent } = await loadBooksWithContentAndMemories(capturedBooks);
    const exportedTransIds =
      novelsWithContent[0]?.volumes?.[0]?.chapters?.[0]?.content?.[0]?.translations.map(
        (t) => t.id,
      ) ?? [];
    expect(exportedTransIds).toEqual(expect.arrayContaining(['tr-local', 'tr-remote']));
  });

  it('hydrates uncached cloud chapters and memories before Gist upload and aborts when cloud vault is locked', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { useSettingsStore } = await import('src/stores/settings');
    const { useSyncExecutor } = await import('src/composables/useSyncExecutor');
    const { GistSyncService } = await import('src/services/gist-sync-service');
    const { SyncType } = await import('src/models/sync');
    const { encryptVaultItem } = await import('src/services/cloud/cloud-crypto');
    const { cloudBookKey, cloudChapterKey, cloudMemoryKey } = await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const settingsStore = useSettingsStore();
    const dek = generateVaultKey();
    const userId = 'u-gist-hydrate';
    const bookId = 'b-gist-hydrate';
    const chId = 'ch-gist-1';
    const memId = 'm-gist-1';
    const bookKey = cloudBookKey(bookId);
    const chKey = cloudChapterKey(bookId, chId);
    const memKey = cloudMemoryKey(bookId, memId);

    const account = {
      key: 'account' as const,
      email: 'gist-hydrate@example.com',
      userId,
      sessionId: 's-gist-hydrate',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 1,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 200,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);

    // Book metadata exists locally after metadata-only bootstrap, but chapter body & memory are NOT cached locally
    await booksStore.addBook({
      id: bookId,
      title: 'Gist Hydrate Book',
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
        memoriesHydrated: false,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    await settingsStore.loadSettings();
    const gistConfig = {
      enabled: true,
      lastSyncTime: 0,
      syncInterval: 0,
      syncType: SyncType.Gist,
      syncParams: { username: 'rozx', gistId: '' },
      secret: 'ghp_test',
      apiEndpoint: '',
    };
    await settingsStore.updateGistSync(gistConfig);

    const uploadedBundles: Array<{ novels: unknown[]; memories: unknown[] }> = [];
    const uploadSpy = vi
      .spyOn(GistSyncService.prototype, 'uploadToGist')
      .mockImplementation((_cfg, data) => {
        uploadedBundles.push({
          novels: data.novels,
          memories: data.memories ?? [],
        });
        return Promise.resolve({
          success: true,
          gistId: 'gist-new-1',
          remoteETag: '"etag-1"',
          entries: {},
        });
      });

    const executor = useSyncExecutor();
    const lockedErrors: string[] = [];

    // 1. Vault is locked -> Gist upload MUST abort without calling uploadToGist
    store.lockVault();
    const lockedRes = await executor.executeSync({
      messagePrefix: '',
      isManualRetrieval: false,
      configOverride: settingsStore.gistSync,
      onError: (_title, detail) => {
        lockedErrors.push(detail);
      },
    });
    expect(lockedRes.success).toBe(false);
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(lockedErrors.length).toBeGreaterThan(0);

    // 2. Unlock vault -> Gist upload hydrates uncached chapter & memory before uploading
    store.setUnlockedForTesting(dek, 'acc-gist-hydrate');
    const chCipher = await encryptVaultItem(dek, userId, chKey, 1, {
      bookId,
      chapterId: chId,
      paragraphs: [
        {
          id: 'p-cloud-1',
          text: '云端未缓存正文',
          selectedTranslationId: 't1',
          translations: [{ id: 't1', translation: '云端未缓存译文', aiModelId: 'm1' }],
        },
      ],
    });
    const memCipher = await encryptVaultItem(dek, userId, memKey, 1, {
      id: memId,
      bookId,
      summary: '云端历史记忆',
      content: '完整记忆内容',
      createdAt: 1000,
      lastAccessedAt: 1000,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = urlFromInput(input);
      if (url.includes(encodeURIComponent(chKey))) {
        return Promise.resolve(
          jsonResp({
            item: {
              key: chKey,
              kind: 'chapter',
              bookId,
              itemId: chId,
              version: 1,
              seq: 2,
              cipherVersion: 1,
              ciphertextBase64: chCipher,
              ciphertextSha256: 'sha-gh-ch',
              sizeBytes: 120,
              deleted: false,
              updatedAt: 1000,
            },
          }),
        );
      }
      if (url.includes(`/v1/vault/books/${encodeURIComponent(bookId)}/memories`)) {
        return Promise.resolve(
          jsonResp({
            memories: [
              {
                key: memKey,
                kind: 'memory',
                bookId,
                itemId: memId,
                version: 1,
                seq: 3,
                cipherVersion: 1,
                ciphertextBase64: memCipher,
                ciphertextSha256: 'sha-gh-mem',
                sizeBytes: 120,
                deleted: false,
                updatedAt: 1000,
              },
            ],
          }),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    const unlockedRes = await executor.executeSync({
      messagePrefix: '',
      isManualRetrieval: false,
      configOverride: settingsStore.gistSync,
      onError: (_title, detail) => {
        throw new Error(`Unexpected Gist sync error: ${detail}`);
      },
    });
    expect(unlockedRes.success).toBe(true);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    const uploadedNovel = uploadedBundles[0]?.novels[0] as
      { volumes?: Array<{ chapters?: Array<{ content?: Array<{ text: string }> }> }> } | undefined;
    expect(uploadedNovel?.volumes?.[0]?.chapters?.[0]?.content?.[0]?.text).toBe('云端未缓存正文');
    expect((uploadedBundles[0]?.memories as Array<{ id: string }>).map((m) => m.id)).toContain(
      memId,
    );
  });

  it('preserves memoriesHydrated=false when book push fails so subsequent snapshot export still hydrates cloud memories', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { ChapterContentService } = await import('src/services/chapter-content-service');
    const { encryptVaultItem } = await import('src/services/cloud/cloud-crypto');
    const { cloudBookKey, cloudChapterKey, cloudMemoryKey, cloudMetaItemStoreKey } =
      await import('src/models/cloud-sync');
    const { loadBooksWithContentAndMemories } = await import('src/composables/useElectronSettings');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const dek = generateVaultKey();
    const userId = 'u-dirty-mem-flag';
    const bookId = 'b-dirty-mem-flag';
    const chId = 'c-dirty-mem-flag';
    const memId = 'm-dirty-mem-flag';
    const bookKey = cloudBookKey(bookId);
    const chKey = cloudChapterKey(bookId, chId);
    const memKey = cloudMemoryKey(bookId, memId);

    store.account = {
      key: 'account',
      email: 'dirty-mem@example.com',
      userId,
      sessionId: 'sess-dirty-mem',
      enabled: true,
      useCookie: false,
      refreshToken: 'rt-dirty-mem',
      lastSyncedSeq: 1,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 50_000_000,
      storageUsedBytes: 1024,
      storageDriver: 'durable-object',
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256',
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    await CloudVaultMetaService.saveAccount(store.account);
    store.setUnlockedForTesting(dek, 'acc-dirty-mem');

    const book = {
      id: bookId,
      title: '书库改名后的标题',
      author: '作者',
      createdAt: new Date(1000),
      lastEdited: new Date(2000),
      volumes: [
        {
          id: 'v1',
          title: '第一卷',
          chapters: [
            { id: chId, title: '第一章', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    };
    await booksStore.addBook(book);
    await ChapterContentService.saveChapterContent(
      chId,
      [{ id: 'p1', text: '已有正文', selectedTranslationId: '', translations: [] }],
      { bookId },
    );

    // 模拟刚完成 bootstrap 的书籍状态：memoriesHydrated 仍为 false，书名改动导致 localHash 变化
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(bookKey),
        vaultKey: bookKey,
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 1,
        localHash: 'stale-hash-before-rename',
        bookVolumeIds: ['v1'],
        bookChapterIds: [chId],
        remoteNeedsFetch: false,
        memoriesHydrated: false,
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
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const memCipher = await encryptVaultItem(dek, userId, memKey, 1, {
      id: memId,
      bookId,
      summary: '远端历史记忆',
      content: '上传失败后仍需补齐的记忆内容',
      createdAt: 1000,
      lastAccessedAt: 1000,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = urlFromInput(input);
      if (url.includes('/v1/vault/changes')) {
        return Promise.resolve(
          jsonResp({
            latestSeq: 1,
            minRetainedSeq: 0,
            resetRequired: false,
            hasMore: false,
            changes: [],
          }),
        );
      }
      if (url.includes('/v1/vault/batch')) {
        return Promise.resolve(
          jsonResp({ error: { code: 'QUOTA_EXCEEDED', message: 'quota exceeded' } }, 402),
        );
      }
      if (url.includes(`/v1/vault/books/${encodeURIComponent(bookId)}/memories`)) {
        return Promise.resolve(
          jsonResp({
            memories: [
              {
                key: memKey,
                kind: 'memory',
                bookId,
                itemId: memId,
                version: 1,
                seq: 1,
                cipherVersion: 1,
                ciphertextBase64: memCipher,
                ciphertextSha256: 'sha-dirty-mem',
                sizeBytes: 120,
                deleted: false,
                updatedAt: 1000,
              },
            ],
          }),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    // 1. 推送改名后的书籍元数据失败（模拟配额/网络错误）
    await expect(store.syncNow()).rejects.toThrow();

    // 2. 已落盘的脏书籍状态必须保留 memoriesHydrated = false
    const persistedBookMeta = await CloudVaultMetaService.getItem(bookKey);
    expect(persistedBookMeta?.dirty).toBe(true);
    expect(persistedBookMeta?.memoriesHydrated).toBe(false);

    // 3. 随后构建完整导出快照仍会从云端补齐该书历史记忆
    const exported = await loadBooksWithContentAndMemories([book]);
    expect(exported.memories.map((m) => m.id)).toContain(memId);
  });

  it('preserves local incompleteness markers across logout so export and Gist upload abort for uncached books until re-logged-in and hydrated', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { useSettingsStore } = await import('src/stores/settings');
    const { ChapterContentService } = await import('src/services/chapter-content-service');
    const { encryptVaultItem } = await import('src/services/cloud/cloud-crypto');
    const { cloudBookKey, cloudChapterKey, cloudMemoryKey, cloudMetaItemStoreKey } =
      await import('src/models/cloud-sync');
    const { loadBooksWithContentAndMemories } = await import('src/composables/useElectronSettings');
    const { loadHydratedNovelForSnapshot } =
      await import('src/composables/useCloudSnapshotHydration');
    const { useSyncExecutor } = await import('src/composables/useSyncExecutor');
    const { GistSyncService } = await import('src/services/gist-sync-service');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const settingsStore = useSettingsStore();
    const dek = generateVaultKey();
    const userId = 'u-logout-incomplete';
    const incompleteBookId = 'b-logout-incomplete';
    const completeBookId = 'b-logout-complete';
    const chIncompleteId = 'c-logout-incomplete';
    const chCompleteId = 'c-logout-complete';
    const memId = 'm-logout-incomplete';

    const incompleteBookKey = cloudBookKey(incompleteBookId);
    const completeBookKey = cloudBookKey(completeBookId);
    const chIncompleteKey = cloudChapterKey(incompleteBookId, chIncompleteId);
    const chCompleteKey = cloudChapterKey(completeBookId, chCompleteId);
    const memKey = cloudMemoryKey(incompleteBookId, memId);

    const account = {
      key: 'account' as const,
      email: 'logout-incomplete@example.com',
      userId,
      sessionId: 'sess-logout-inc',
      enabled: true,
      useCookie: false,
      refreshToken: 'rt-logout-inc',
      lastSyncedSeq: 2,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 50_000_000,
      storageUsedBytes: 1024,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);
    store.setUnlockedForTesting(dek, 'acc-logout-inc');

    const incompleteBook = {
      id: incompleteBookId,
      title: '未缓存完整书',
      author: '作者A',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: '第一卷',
          chapters: [
            {
              id: chIncompleteId,
              title: '未缓存章',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
          ],
        },
      ],
    };
    const completeBook = {
      id: completeBookId,
      title: '已完整缓存书',
      author: '作者B',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v2',
          title: '第一卷',
          chapters: [
            {
              id: chCompleteId,
              title: '已缓存章',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
          ],
        },
      ],
    };
    await booksStore.addBook(incompleteBook);
    await booksStore.addBook(completeBook);
    await ChapterContentService.saveChapterContent(
      chCompleteId,
      [{ id: 'p-complete', text: '完整本地正文', selectedTranslationId: '', translations: [] }],
      { bookId: completeBookId },
    );

    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(incompleteBookKey),
        vaultKey: incompleteBookKey,
        kind: 'book',
        bookId: incompleteBookId,
        itemId: incompleteBookId,
        version: 1,
        seq: 1,
        bookVolumeIds: ['v1'],
        bookChapterIds: [chIncompleteId],
        remoteNeedsFetch: false,
        memoriesHydrated: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: cloudMetaItemStoreKey(completeBookKey),
        vaultKey: completeBookKey,
        kind: 'book',
        bookId: completeBookId,
        itemId: completeBookId,
        version: 1,
        seq: 1,
        bookVolumeIds: ['v2'],
        bookChapterIds: [chCompleteId],
        remoteNeedsFetch: false,
        memoriesHydrated: true,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: cloudMetaItemStoreKey(chCompleteKey),
        vaultKey: chCompleteKey,
        kind: 'chapter',
        bookId: completeBookId,
        itemId: chCompleteId,
        version: 1,
        seq: 1,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = urlFromInput(input);
      if (url.endsWith('/v1/auth/logout')) {
        return Promise.resolve(jsonResp({ ok: true }));
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    // 1. 登出云同步：账号与条目游标应被清空，但未缓存书籍的本地完整性标记必须保留
    await store.logout(false);
    expect(await CloudVaultMetaService.loadAccount()).toBeUndefined();
    expect(await CloudVaultMetaService.listAllItems()).toEqual([]);

    // 2. 登出后对未缓存书籍执行完整备份、单书导出、Gist 上传均必须明确中止
    await expect(loadBooksWithContentAndMemories([incompleteBook])).rejects.toThrow();
    await expect(loadHydratedNovelForSnapshot(incompleteBook)).rejects.toThrow();

    const uploadSpy = vi
      .spyOn(GistSyncService.prototype, 'uploadToGist')
      .mockResolvedValue({ success: true, gistId: 'g1' });
    await settingsStore.updateGistSync({
      enabled: true,
      secret: 'ghp_test',
      syncParams: {},
    });
    const executor = useSyncExecutor();
    const gistErrors: string[] = [];
    const gistRes = await executor.executeSync({
      messagePrefix: '',
      isManualRetrieval: false,
      configOverride: settingsStore.gistSync,
      onError: (_t, detail) => {
        gistErrors.push(detail);
      },
    });
    expect(gistRes.success).toBe(false);
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(gistErrors.length).toBeGreaterThan(0);

    // 3. 已完整缓存的书单独导出不受影响
    const completeSnapshot = await loadHydratedNovelForSnapshot(completeBook);
    expect(completeSnapshot.volumes?.[0]?.chapters?.[0]?.content?.[0]?.text).toBe('完整本地正文');

    // 4. 重新登录并解锁后（即使尚未再次 syncNow），快照补齐可拉齐缺章与历史记忆并清除标记
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);
    store.setUnlockedForTesting(dek, 'acc-logout-relogin');

    const chCipher = await encryptVaultItem(dek, userId, chIncompleteKey, 1, {
      bookId: incompleteBookId,
      chapterId: chIncompleteId,
      paragraphs: [
        {
          id: 'p-relogin',
          text: '重登补齐正文',
          selectedTranslationId: '',
          translations: [],
        },
      ],
    });
    const memCipher = await encryptVaultItem(dek, userId, memKey, 1, {
      id: memId,
      bookId: incompleteBookId,
      summary: '重登补齐记忆',
      content: '重登补齐记忆正文',
      createdAt: 1000,
      lastAccessedAt: 1000,
    });
    fetchSpy.mockImplementation((input) => {
      const url = urlFromInput(input);
      if (url.includes(encodeURIComponent(chIncompleteKey))) {
        return Promise.resolve(
          jsonResp({
            item: {
              key: chIncompleteKey,
              kind: 'chapter',
              bookId: incompleteBookId,
              itemId: chIncompleteId,
              version: 1,
              seq: 2,
              cipherVersion: 1,
              ciphertextBase64: chCipher,
              ciphertextSha256: 'sha-relogin-ch',
              sizeBytes: 120,
              deleted: false,
              updatedAt: 1000,
            },
          }),
        );
      }
      if (url.includes(`/v1/vault/books/${encodeURIComponent(incompleteBookId)}/memories`)) {
        return Promise.resolve(
          jsonResp({
            memories: [
              {
                key: memKey,
                kind: 'memory',
                bookId: incompleteBookId,
                itemId: memId,
                version: 1,
                seq: 3,
                cipherVersion: 1,
                ciphertextBase64: memCipher,
                ciphertextSha256: 'sha-relogin-mem',
                sizeBytes: 120,
                deleted: false,
                updatedAt: 1000,
              },
            ],
          }),
        );
      }
      if (url.endsWith('/v1/auth/logout')) {
        return Promise.resolve(jsonResp({ ok: true }));
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    const hydratedExport = await loadBooksWithContentAndMemories([incompleteBook]);
    expect(
      hydratedExport.novelsWithContent[0]?.volumes?.[0]?.chapters?.[0]?.content?.[0]?.text,
    ).toBe('重登补齐正文');
    expect(hydratedExport.memories.map((m) => m.id)).toContain(memId);

    // 5. 补齐完成后再次登出，因全部章节与记忆均已落地，导出应当放行
    await store.logout(false);
    const offlineExport = await loadBooksWithContentAndMemories([incompleteBook]);
    expect(
      offlineExport.novelsWithContent[0]?.volumes?.[0]?.chapters?.[0]?.content?.[0]?.text,
    ).toBe('重登补齐正文');
  });

  it('keeps incomplete markers and aborts export when switching to another account or when chapter fetch returns 404', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { encryptVaultItem } = await import('src/services/cloud/cloud-crypto');
    const { cloudBookKey, cloudChapterKey, cloudMemoryKey, cloudMetaItemStoreKey } =
      await import('src/models/cloud-sync');
    const { loadBooksWithContentAndMemories } = await import('src/composables/useElectronSettings');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const dekA = generateVaultKey();
    const dekB = generateVaultKey();
    const userA = 'u-owner-a';
    const userB = 'u-owner-b';
    const bookId = 'b-owner-a';
    const chId = 'c-owner-a';
    const memId = 'm-owner-a';
    const bookKey = cloudBookKey(bookId);
    const chKey = cloudChapterKey(bookId, chId);
    const memKey = cloudMemoryKey(bookId, memId);

    const makeAccount = (userId: string, email: string) => ({
      key: 'account' as const,
      email,
      userId,
      sessionId: `sess-${userId}`,
      enabled: true,
      useCookie: false,
      refreshToken: `rt-${userId}`,
      lastSyncedSeq: 1,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 50_000_000,
      storageUsedBytes: 1024,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    });

    const accountA = makeAccount(userA, 'a@example.com');
    const accountB = makeAccount(userB, 'b@example.com');
    store.account = accountA;
    await CloudVaultMetaService.saveAccount(accountA);
    store.setUnlockedForTesting(dekA, 'acc-a');

    const book = {
      id: bookId,
      title: '账号A的未缓存书',
      author: '作者A',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: '第一卷',
          chapters: [
            { id: chId, title: '第一章', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    };
    await booksStore.addBook(book);
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(bookKey),
        vaultKey: bookKey,
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 1,
        bookVolumeIds: ['v1'],
        bookChapterIds: [chId],
        remoteNeedsFetch: false,
        memoriesHydrated: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = urlFromInput(input);
      if (url.endsWith('/v1/auth/logout')) {
        return Promise.resolve(jsonResp({ ok: true }));
      }
      if (url.includes(`/v1/vault/books/${encodeURIComponent(bookId)}/memories`)) {
        return Promise.resolve(jsonResp({ memories: [] }));
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    // 1. 账号 A 登出：保留归属账号 A 的不完整标记
    await store.logout(false);

    // 2. 登录不含该书的账号 B 并尝试导出：必须直接拒绝且保留原标记（不得把 B 的 404 当作补齐成功）
    store.account = accountB;
    await CloudVaultMetaService.saveAccount(accountB);
    store.setUnlockedForTesting(dekB, 'acc-b');

    await expect(loadBooksWithContentAndMemories([book])).rejects.toThrow();
    // 即使账号 B 直接按需拉取章节或记忆，也不得清除账号 A 的不完整标记
    await store.fetchChapterOnDemand(bookId, chId);
    await store.ensureBookMemoriesHydrated(bookId);
    const markersUnderB = await CloudVaultMetaService.listIncompleteBooks();
    expect(markersUnderB).toHaveLength(1);
    expect(markersUnderB[0]?.bookId).toBe(bookId);
    expect(markersUnderB[0]?.ownerUserId).toBe(userA);
    expect(markersUnderB[0]?.memoriesMissing).toBe(true);
    expect(markersUnderB[0]?.pendingChapterIds).toContain(chId);

    // 账号 B 登出后原归属标记仍保持账号 A
    await store.logout(false);
    const markersAfterBLogout = await CloudVaultMetaService.listIncompleteBooks();
    expect(markersAfterBLogout[0]?.ownerUserId).toBe(userA);

    // 3. 切回账号 A 但章节在远端返回 404：必须中止导出并保留缺章标记，不得输出空正文
    store.account = accountA;
    await CloudVaultMetaService.saveAccount(accountA);
    store.setUnlockedForTesting(dekA, 'acc-a-2');

    await expect(loadBooksWithContentAndMemories([book])).rejects.toThrow();
    const markersAfter404 = await CloudVaultMetaService.listIncompleteBooks();
    expect(markersAfter404).toHaveLength(1);
    expect(markersAfter404[0]?.pendingChapterIds).toContain(chId);

    // 4. 账号 A 远端正文与记忆均可正常拉取时，导出成功并清除不完整标记
    const chCipher = await encryptVaultItem(dekA, userA, chKey, 1, {
      bookId,
      chapterId: chId,
      paragraphs: [
        { id: 'p-a1', text: '账号A完整正文', selectedTranslationId: '', translations: [] },
      ],
    });
    const memCipher = await encryptVaultItem(dekA, userA, memKey, 1, {
      id: memId,
      bookId,
      summary: '账号A记忆',
      content: '账号A历史记忆',
      createdAt: 1000,
      lastAccessedAt: 1000,
    });
    fetchSpy.mockImplementation((input) => {
      const url = urlFromInput(input);
      if (url.includes(encodeURIComponent(chKey))) {
        return Promise.resolve(
          jsonResp({
            item: {
              key: chKey,
              kind: 'chapter',
              bookId,
              itemId: chId,
              version: 1,
              seq: 2,
              cipherVersion: 1,
              ciphertextBase64: chCipher,
              ciphertextSha256: 'sha-a-ch',
              sizeBytes: 120,
              deleted: false,
              updatedAt: 1000,
            },
          }),
        );
      }
      if (url.includes(`/v1/vault/books/${encodeURIComponent(bookId)}/memories`)) {
        return Promise.resolve(
          jsonResp({
            memories: [
              {
                key: memKey,
                kind: 'memory',
                bookId,
                itemId: memId,
                version: 1,
                seq: 3,
                cipherVersion: 1,
                ciphertextBase64: memCipher,
                ciphertextSha256: 'sha-a-mem',
                sizeBytes: 120,
                deleted: false,
                updatedAt: 1000,
              },
            ],
          }),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    const exported = await loadBooksWithContentAndMemories([book]);
    expect(exported.novelsWithContent[0]?.volumes?.[0]?.chapters?.[0]?.content?.[0]?.text).toBe(
      '账号A完整正文',
    );
    expect(await CloudVaultMetaService.listIncompleteBooks()).toEqual([]);
  });

  it('enforces master password strength on register, changeMasterPassword, and recoverWithRecoveryKey without blocking legacy login/unlock', async () => {
    const store = useCloudSyncStore();
    store.setKdfIterationsForTesting(10_000);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // 1. Weak passwords on register must fail BEFORE any network call
    await expect(
      store.register({
        email: 'weak@example.com',
        otpCode: '123456',
        masterPassword: 'short',
      }),
    ).rejects.toThrow(/至少/);
    await expect(
      store.register({
        email: 'weak@example.com',
        otpCode: '123456',
        masterPassword: 'password123',
      }),
    ).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Weak password on recoverWithRecoveryKey must fail BEFORE any network call
    const rec = generateRecoveryKey();
    await expect(
      store.recoverWithRecoveryKey({
        email: 'weak@example.com',
        recoveryKey: rec.formatted,
        newMasterPassword: 'abcdefghij',
      }),
    ).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();

    // 3. Legacy short password MUST still be allowed for login and local unlock
    const dek = generateVaultKey();
    const salt = new Uint8Array(16).fill(7);
    const legacyMaster = await deriveMasterKey(
      'oldpass1',
      'pbkdf2-sha256',
      { iterations: 10_000 },
      salt,
    );
    const { wrappingKey } = await splitMasterKey(legacyMaster);
    const wrappedDek = await wrapVaultKey(dek, wrappingKey);
    const kdfSalt = bytesToBase64(salt);

    fetchSpy.mockImplementation((input) => {
      const url = urlFromInput(input);
      if (url.endsWith('/v1/auth/kdf-params')) {
        return Promise.resolve(
          jsonResp({
            kdfAlg: 'pbkdf2-sha256',
            kdfParams: { iterations: 10_000 },
            kdfSalt,
          }),
        );
      }
      if (url.endsWith('/v1/auth/login')) {
        return Promise.resolve(
          jsonResp({
            accessToken: 'acc-legacy',
            accessTokenExpiresIn: 900,
            refreshToken: 'ref-legacy',
            refreshTokenExpiresAt: Date.now() + 86400_000,
            sessionId: 'sess-legacy',
            user: {
              id: 'u-legacy',
              email: 'legacy@example.com',
              role: 'user',
              planId: 'free',
              quotaBytes: 20_000_000,
              storageUsedBytes: 0,
            },
            vaultCrypto: {
              kdfAlg: 'pbkdf2-sha256',
              kdfParams: { iterations: 10_000 },
              kdfSalt,
              wrappedVaultKey: wrappedDek,
              keyVersion: 1,
            },
          }),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    await store.login({ email: 'legacy@example.com', masterPassword: 'oldpass1' });
    expect(store.isUnlocked).toBe(true);
    store.lockVault();
    await store.unlockLocally('oldpass1');
    expect(store.isUnlocked).toBe(true);

    // 4. Weak newMasterPassword on changeMasterPassword fails BEFORE calling API
    const callsBeforeChange = fetchSpy.mock.calls.length;
    await expect(
      store.changeMasterPassword({
        currentMasterPassword: 'oldpass1',
        newMasterPassword: '1234567890',
      }),
    ).rejects.toThrow();
    expect(fetchSpy.mock.calls.length).toBe(callsBeforeChange);
  });

  it('fetches and caches Turnstile config from /v1/status and forwards turnstileToken on auth requests', async () => {
    const store = useCloudSyncStore();
    store.setKdfIterationsForTesting(10_000);

    const capturedBodies: Record<string, Record<string, unknown>> = {};
    let statusCalls = 0;

    const dek = generateVaultKey();
    const salt = new Uint8Array(16).fill(3);
    const loginMaster = await deriveMasterKey(
      'StrongPass1!',
      'pbkdf2-sha256',
      { iterations: 10_000 },
      salt,
    );
    const { wrappingKey } = await splitMasterKey(loginMaster);
    const wrappedDek = await wrapVaultKey(dek, wrappingKey);
    const kdfSalt = bytesToBase64(salt);

    const rec = generateRecoveryKey();
    const recSplit = await splitRecoveryKey(rec.rawBytes);
    const recWrappedDek = await wrapVaultKey(dek, recSplit.recoveryWrappingKey);

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (url.endsWith('/v1/status')) {
        statusCalls += 1;
        return Promise.resolve(
          jsonResp({
            ok: true,
            service: 'tsukuyomi-backend',
            turnstile: { enabled: true, siteKey: '0x4AAAAAAG2_qOvh7ZP-m0dm' },
          }),
        );
      }
      if (url.endsWith('/v1/auth/otp/send')) {
        capturedBodies.otp = JSON.parse(bodyToString(init?.body)) as Record<string, unknown>;
        return Promise.resolve(
          jsonResp({ sent: true, cooldownSeconds: 60, expiresInSeconds: 600 }),
        );
      }
      if (url.endsWith('/v1/auth/register')) {
        const body = JSON.parse(bodyToString(init?.body)) as Record<string, unknown>;
        capturedBodies.register = body;
        return Promise.resolve(
          jsonResp(
            {
              accessToken: 'acc-ts',
              accessTokenExpiresIn: 900,
              refreshToken: 'ref-ts',
              refreshTokenExpiresAt: Date.now() + 86400_000,
              sessionId: 'sess-ts',
              user: {
                id: 'u-ts',
                email: 'ts@example.com',
                role: 'user',
                planId: 'free',
                quotaBytes: 20_000_000,
                storageUsedBytes: 0,
              },
              vaultCrypto: {
                kdfAlg: body.kdfAlg,
                kdfParams: body.kdfParams,
                kdfSalt: body.kdfSalt,
                wrappedVaultKey: body.wrappedVaultKey,
                keyVersion: 1,
              },
            },
            201,
          ),
        );
      }
      if (url.endsWith('/v1/auth/kdf-params')) {
        return Promise.resolve(
          jsonResp({ kdfAlg: 'pbkdf2-sha256', kdfParams: { iterations: 10_000 }, kdfSalt }),
        );
      }
      if (url.endsWith('/v1/auth/login')) {
        capturedBodies.login = JSON.parse(bodyToString(init?.body)) as Record<string, unknown>;
        return Promise.resolve(
          jsonResp({
            accessToken: 'acc-ts-2',
            accessTokenExpiresIn: 900,
            refreshToken: 'ref-ts-2',
            refreshTokenExpiresAt: Date.now() + 86400_000,
            sessionId: 'sess-ts-2',
            user: {
              id: 'u-ts',
              email: 'ts@example.com',
              role: 'user',
              planId: 'free',
              quotaBytes: 20_000_000,
              storageUsedBytes: 0,
            },
            vaultCrypto: {
              kdfAlg: 'pbkdf2-sha256',
              kdfParams: { iterations: 10_000 },
              kdfSalt,
              wrappedVaultKey: wrappedDek,
              keyVersion: 1,
            },
          }),
        );
      }
      if (url.endsWith('/v1/auth/recovery/verify')) {
        capturedBodies.recoveryVerify = JSON.parse(bodyToString(init?.body)) as Record<
          string,
          unknown
        >;
        return Promise.resolve(
          jsonResp({
            recoveryToken: 'rtok-ts',
            expiresInSeconds: 300,
            recoveryWrappedVaultKey: recWrappedDek,
            keyVersion: 1,
          }),
        );
      }
      if (url.endsWith('/v1/auth/recovery/complete')) {
        const body = JSON.parse(bodyToString(init?.body)) as Record<string, unknown>;
        return Promise.resolve(
          jsonResp({
            accessToken: 'acc-ts-3',
            accessTokenExpiresIn: 900,
            refreshToken: 'ref-ts-3',
            refreshTokenExpiresAt: Date.now() + 86400_000,
            sessionId: 'sess-ts-3',
            user: {
              id: 'u-ts',
              email: 'ts@example.com',
              role: 'user',
              planId: 'free',
              quotaBytes: 20_000_000,
              storageUsedBytes: 0,
            },
            vaultCrypto: {
              kdfAlg: body.kdfAlg,
              kdfParams: body.kdfParams,
              kdfSalt: body.newKdfSalt,
              wrappedVaultKey: body.newWrappedVaultKey,
              keyVersion: 2,
            },
          }),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    const cfg1 = await store.fetchServerStatus();
    expect(cfg1).toEqual({ enabled: true, siteKey: '0x4AAAAAAG2_qOvh7ZP-m0dm' });
    // Second call uses cache
    await store.fetchServerStatus();
    expect(statusCalls).toBe(1);

    // Forced refresh re-fetches /v1/status
    await store.fetchServerStatus(true);
    expect(statusCalls).toBe(2);

    await store.sendOtp('ts@example.com', 'register', 'zh-CN', 'tok-otp');
    expect(capturedBodies.otp?.turnstileToken).toBe('tok-otp');

    await store.register({
      email: 'ts@example.com',
      otpCode: '123456',
      masterPassword: 'StrongPassword1!',
      turnstileToken: 'tok-register',
    });
    expect(capturedBodies.register?.turnstileToken).toBe('tok-register');

    await store.login({
      email: 'ts@example.com',
      masterPassword: 'StrongPass1!',
      turnstileToken: 'tok-login',
    });
    expect(capturedBodies.login?.turnstileToken).toBe('tok-login');

    await store.recoverWithRecoveryKey({
      email: 'ts@example.com',
      recoveryKey: rec.formatted,
      newMasterPassword: 'RecoveredPass2!',
      turnstileToken: 'tok-recovery',
    });
    expect(capturedBodies.recoveryVerify?.turnstileToken).toBe('tok-recovery');
  });

  it('defaults syncApiKeys to true, persists opt-out, purges remote API keys while keeping local keys, and supports clearRemoteVault & deleteAccount', async () => {
    const { useAIModelsStore } = await import('src/stores/ai-models');
    const { useSettingsStore } = await import('src/stores/settings');
    const { useBooksStore } = await import('src/stores/books');
    const { decryptVaultItem } = await import('src/services/cloud/cloud-crypto');
    const { cloudBookKey, cloudMetaItemStoreKey, cloudSingletonKey } =
      await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    const aiModelsStore = useAIModelsStore();
    const settingsStore = useSettingsStore();
    const booksStore = useBooksStore();
    store.setKdfIterationsForTesting(10_000);

    const dek = generateVaultKey();
    const userId = 'u-privacy';
    const salt = new Uint8Array(16).fill(9);
    const pwd = 'MyPrivacyPassword1!';
    const masterKey = await deriveMasterKey(pwd, 'pbkdf2-sha256', { iterations: 10_000 }, salt);
    const { authKeyBase64, wrappingKey } = await splitMasterKey(masterKey);
    const wrappedVaultKey = await wrapVaultKey(dek, wrappingKey);

    const account = {
      key: 'account' as const,
      email: 'privacy@example.com',
      userId,
      sessionId: 's-priv',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 5,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 4096,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: bytesToBase64(salt),
        wrappedVaultKey,
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);
    store.setUnlockedForTesting(dek, 'acc-priv');

    // Seed local API keys + customHeaders + book
    await aiModelsStore.addModel({
      id: 'm-priv',
      name: 'OpenAI',
      provider: 'openai',
      model: 'gpt-4o',
      temperature: 0.7,
      maxInputTokens: 128000,
      maxOutputTokens: 4096,
      apiKey: 'sk-local-secret',
      baseUrl: 'https://api.openai.com/v1',
      customHeaders: { Authorization: 'Bearer gateway-keep' },
      enabled: true,
      isDefault: {
        translation: { enabled: true, temperature: 0.7 },
        proofreading: { enabled: false, temperature: 0.7 },
        termsTranslation: { enabled: false, temperature: 0.7 },
        assistant: { enabled: false, temperature: 0.7 },
      },
      lastEdited: new Date(2000),
    });
    await settingsStore.importSettings({
      ...settingsStore.settings,
      tavilyApiKey: 'tvly-secret',
      firecrawlApiKey: 'fc-secret',
      apiKeysUpdatedAt: { tavilyApiKey: 2000, firecrawlApiKey: 2000 },
    });
    await booksStore.addBook({
      id: 'b-keep',
      title: 'Local Book Kept',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [],
    });
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(cloudBookKey('b-keep')),
        vaultKey: cloudBookKey('b-keep'),
        kind: 'book',
        bookId: 'b-keep',
        itemId: 'b-keep',
        version: 1,
        seq: 5,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    // Default syncApiKeys is true
    expect(store.syncApiKeys).toBe(true);
    await store.setSyncApiKeys(false);
    expect(store.syncApiKeys).toBe(false);
    expect((await CloudVaultMetaService.loadAccount())?.syncApiKeys).toBe(false);
    await store.setSyncApiKeys(true);
    expect(store.syncApiKeys).toBe(true);

    const purgedOps: Array<{ key: string; ciphertextBase64?: string }> = [];
    let clearAuthKeyReceived = '';
    let deleteAuthKeyReceived = '';

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (url.includes('/v1/vault/items/') && init?.method === 'GET') {
        return Promise.resolve(
          jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404),
        );
      }
      if (url.endsWith('/v1/vault/batch') && init?.method === 'POST') {
        const body = JSON.parse(bodyToString(init.body)) as {
          operations: Array<{ key: string; ciphertextBase64?: string }>;
        };
        purgedOps.push(...body.operations);
        return Promise.resolve(
          jsonResp({
            latestSeq: 12,
            storageUsedBytes: 2048,
            applied: body.operations.map((op, i) => ({
              key: op.key,
              kind: 'singleton',
              bookId: null,
              itemId: op.key.split(':').at(-1)!,
              version: 1,
              seq: 11 + i,
              cipherVersion: 1,
              ciphertextSha256: `sha-${i}`,
              sizeBytes: 100,
              deleted: false,
              updatedAt: 5000,
            })),
          }),
        );
      }
      if (url.endsWith('/v1/me/vault/clear') && init?.method === 'POST') {
        const body = JSON.parse(bodyToString(init.body)) as { currentAuthKey: string };
        clearAuthKeyReceived = body.currentAuthKey;
        return Promise.resolve(jsonResp({ ok: true, cleared: true, storageUsedBytes: 0 }));
      }
      if (url.endsWith('/v1/me') && init?.method === 'DELETE') {
        const body = JSON.parse(bodyToString(init.body)) as { currentAuthKey: string };
        deleteAuthKeyReceived = body.currentAuthKey;
        return Promise.resolve(jsonResp({ ok: true, deleted: true }));
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    // 1. purgeRemoteApiKeys strips remote secrets, disables syncApiKeys, keeps lastSyncedSeq=5 & local keys intact
    const purgeRes = await store.purgeRemoteApiKeys();
    expect(purgeRes.purged).toBe(true);
    expect(store.syncApiKeys).toBe(false);
    expect(store.account?.storageUsedBytes).toBe(2048);
    expect(store.account?.lastSyncedSeq).toBe(5);

    const settingsOp = purgedOps.find((o) => o.key === cloudSingletonKey('settings'));
    const modelsOp = purgedOps.find((o) => o.key === cloudSingletonKey('ai_models'));
    expect(settingsOp?.ciphertextBase64).toBeTruthy();
    expect(modelsOp?.ciphertextBase64).toBeTruthy();

    const remoteSettings = await decryptVaultItem<Record<string, unknown>>(
      dek,
      userId,
      cloudSingletonKey('settings'),
      1,
      settingsOp!.ciphertextBase64!,
    );
    expect(remoteSettings.tavilyApiKey).toBeUndefined();
    expect(remoteSettings.firecrawlApiKey).toBeUndefined();
    expect(remoteSettings.apiKeysUpdatedAt).toBeUndefined();
    expect((remoteSettings.__cloudSyncPolicy as { syncApiKeys: boolean }).syncApiKeys).toBe(false);

    const remoteModels = await decryptVaultItem<
      Array<{ apiKey: string; customHeaders?: Record<string, string> }>
    >(dek, userId, cloudSingletonKey('ai_models'), 1, modelsOp!.ciphertextBase64!);
    expect(remoteModels[0]?.apiKey).toBe('');
    expect(remoteModels[0]?.customHeaders).toEqual({ Authorization: 'Bearer gateway-keep' });

    // Local keys MUST remain intact
    expect(aiModelsStore.models.find((m) => m.id === 'm-priv')?.apiKey).toBe('sk-local-secret');
    expect(settingsStore.settings.tavilyApiKey).toBe('tvly-secret');
    expect(settingsStore.settings.firecrawlApiKey).toBe('fc-secret');

    // 2. clearRemoteVault verifies password, clears item meta, keeps session & local book
    await store.clearRemoteVault(pwd);
    expect(clearAuthKeyReceived).toBe(authKeyBase64);
    expect(store.isLoggedIn).toBe(true);
    expect(store.isUnlocked).toBe(true);
    expect(store.account?.lastSyncedSeq).toBe(0);
    expect(store.account?.storageUsedBytes).toBe(0);
    expect(await CloudVaultMetaService.listAllItems()).toEqual([]);
    expect(booksStore.getBookById('b-keep')?.title).toBe('Local Book Kept');

    // 3. deleteAccount verifies password, logs out cleanly, resets isBusy/isSyncing, and preserves local book
    await store.deleteAccount(pwd);
    expect(deleteAuthKeyReceived).toBe(authKeyBase64);
    expect(store.isLoggedIn).toBe(false);
    expect(store.isUnlocked).toBe(false);
    expect(store.isBusy).toBe(false);
    expect(store.isSyncing).toBe(false);
    expect(await CloudVaultMetaService.loadAccount()).toBeUndefined();
    expect(booksStore.getBookById('b-keep')?.title).toBe('Local Book Kept');
  });

  it('snapshots incomplete books and shares the sync mutex during clearRemoteVault, and retries /v1/status after transient failures', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { cloudBookKey, cloudMetaItemStoreKey } = await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    store.setKdfIterationsForTesting(10_000);

    // 1. Transient /v1/status failure MUST NOT cache turnstileStatusLoaded=true
    let statusCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = urlFromInput(input);
      if (url.endsWith('/v1/status')) {
        statusCalls += 1;
        if (statusCalls === 1) {
          return Promise.reject(new Error('network down'));
        }
        return Promise.resolve(
          jsonResp({
            ok: true,
            service: 'tsukuyomi-backend',
            turnstile: { enabled: true, siteKey: '0x4AAAAAAG2_qOvh7ZP-m0dm' },
          }),
        );
      }
      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    const firstStatus = await store.fetchServerStatus();
    expect(firstStatus).toEqual({ enabled: false, siteKey: null });
    expect(store.turnstileStatusLoaded).toBe(false);

    const recoveredStatus = await store.fetchServerStatus();
    expect(recoveredStatus).toEqual({ enabled: true, siteKey: '0x4AAAAAAG2_qOvh7ZP-m0dm' });
    expect(store.turnstileStatusLoaded).toBe(true);
    expect(statusCalls).toBe(2);

    // 2. clearRemoteVault shares sync mutex with syncNow and preserves incomplete book markers
    const userId = 'u-clear-mutex';
    const pwd = 'StrongPassword1!';
    const salt = new Uint8Array(16).fill(9);
    const dek = generateVaultKey();
    const masterKey = await deriveMasterKey(pwd, 'pbkdf2-sha256', { iterations: 10_000 }, salt);
    const { wrappingKey } = await splitMasterKey(masterKey);
    const wrappedVaultKey = await wrapVaultKey(dek, wrappingKey);

    store.account = {
      key: 'account',
      email: 'mutex@rozx.moe',
      userId,
      sessionId: 'sess-mutex',
      enabled: true,
      useCookie: false,
      refreshToken: 'rt-mutex',
      lastSyncedSeq: 10,
      lastSyncTime: 2000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 4096,
      storageDriver: 'durable-object',
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256',
        kdfParams: { iterations: 10_000 },
        kdfSalt: bytesToBase64(salt),
        wrappedVaultKey,
        keyVersion: 1,
      },
    };
    store.isInitialized = true;
    store.setUnlockedForTesting(dek, 'acc-mutex');

    const booksStore = useBooksStore();
    await booksStore.addBook({
      id: 'b-incomp',
      title: 'Uncached Cloud Book',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: { original: 'V1', translation: { id: 't1', translation: '', aiModelId: '' } },
          chapters: [
            {
              id: 'ch-uncached',
              title: { original: 'C1', translation: { id: 't2', translation: '', aiModelId: '' } },
              lastUpdated: new Date(1000),
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
          ],
        },
      ],
    });
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(cloudBookKey('b-incomp')),
        vaultKey: cloudBookKey('b-incomp'),
        kind: 'book',
        bookId: 'b-incomp',
        itemId: 'b-incomp',
        version: 2,
        seq: 10,
        bookChapterIds: ['ch-uncached'],
        memoriesHydrated: false,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 2000,
      },
    ]);

    let releaseClearRequest: (() => void) | null = null;
    const clearRequestReached = new Promise<void>((resolve) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        const url = urlFromInput(input);
        if (url.endsWith('/v1/me/vault/clear') && init?.method === 'POST') {
          resolve();
          return new Promise<Response>((resolveResp) => {
            releaseClearRequest = () => {
              resolveResp(jsonResp({ ok: true, cleared: true, storageUsedBytes: 0 }));
            };
          });
        }
        return Promise.resolve(
          jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404),
        );
      });
    });

    const clearPromise = store.clearRemoteVault(pwd);
    await clearRequestReached;

    // While clearRemoteVault is in flight, isSyncing MUST be true and concurrent syncNow MUST be blocked
    expect(store.isSyncing).toBe(true);
    expect(store.isBusy).toBe(true);
    await expect(store.syncNow()).rejects.toThrow('云同步正在进行中');

    releaseClearRequest!();
    await clearPromise;

    expect(store.isSyncing).toBe(false);
    expect(store.isBusy).toBe(false);
    expect(await CloudVaultMetaService.listAllItems()).toEqual([]);

    // Incomplete book marker MUST survive clearItemsOnly so exports/Gist do not silently output missing content
    const incomplete = await CloudVaultMetaService.listIncompleteBooks();
    expect(incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          bookId: 'b-incomp',
          ownerUserId: userId,
          memoriesMissing: true,
          pendingChapterIds: ['ch-uncached'],
        }),
      ]),
    );
  });

  it('releases isBusy on lockVault during clearRemoteVault and aborts post-snapshot cleanup on logout', async () => {
    const { deriveMasterKey, splitMasterKey, wrapVaultKey, bytesToBase64 } =
      await import('src/services/cloud/cloud-crypto');
    const { BookService } = await import('src/services/book-service');

    const store = useCloudSyncStore();
    store.setKdfIterationsForTesting(10_000);
    const pwd = 'Correct-Password-1234';
    const dek = generateVaultKey();
    const saltBytes = new Uint8Array(16).fill(11);
    const masterKey = await deriveMasterKey(
      pwd,
      'pbkdf2-sha256',
      { iterations: 10_000 },
      saltBytes,
    );
    const { wrappingKey } = await splitMasterKey(masterKey);
    const wrappedVaultKey = await wrapVaultKey(dek, wrappingKey);

    const makeTestAccount = (userId: string) => ({
      key: 'account' as const,
      email: `${userId}@example.com`,
      userId,
      sessionId: `s-${userId}`,
      enabled: true,
      useCookie: false,
      refreshToken: `rt-${userId}`,
      lastSyncedSeq: 5,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 4096,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: bytesToBase64(saltBytes),
        wrappedVaultKey,
        keyVersion: 1,
      },
    });

    // 1) Locking vault while clearRemoteVault is in flight MUST immediately reset isBusy to false
    store.account = makeTestAccount('u-lock-busy');
    store.isInitialized = true;
    store.setUnlockedForTesting(dek, 'acc-lock-busy');

    let releaseClear!: () => void;
    const clearReached = new Promise<void>((resolve) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        const url = urlFromInput(input);
        if (url.endsWith('/v1/me/vault/clear') && init?.method === 'POST') {
          resolve();
          return new Promise<Response>((resolveResp) => {
            releaseClear = () => {
              resolveResp(jsonResp({ ok: true, cleared: true, storageUsedBytes: 0 }));
            };
          });
        }
        return Promise.resolve(
          jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404),
        );
      });
    });

    const clearWhileLocking = store.clearRemoteVault(pwd);
    await clearReached;
    expect(store.isBusy).toBe(true);
    store.lockVault();
    expect(store.isUnlocked).toBe(false);
    expect(store.isBusy).toBe(false);
    expect(store.isSyncing).toBe(false);
    releaseClear();
    await clearWhileLocking;
    expect(store.isBusy).toBe(false);

    // 2) Logging out while snapshotIncompleteBooksBeforeClear is awaiting MUST NOT recreate account or clear items
    vi.restoreAllMocks();
    store.account = makeTestAccount('u-logout-clear');
    await CloudVaultMetaService.saveAccount(store.account);
    store.setUnlockedForTesting(dek, 'acc-logout-clear');

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResp({ ok: true, cleared: true, storageUsedBytes: 0 }),
    );
    const origGetAllBooks = BookService.getAllBooks.bind(BookService);
    let loggedOutDuringSnapshot = false;
    vi.spyOn(BookService, 'getAllBooks').mockImplementation(async () => {
      if (!loggedOutDuringSnapshot) {
        loggedOutDuringSnapshot = true;
        await store.clearLocalSession();
      }
      return origGetAllBooks();
    });

    await store.clearRemoteVault(pwd);
    expect(store.account).toBeNull();
    expect(await CloudVaultMetaService.loadAccount()).toBeUndefined();
  });

  it('checkpoints lastSyncedSeq right after pull completes so an interrupted push resumes via delta changes instead of re-bootstrapping', async () => {
    const store = useCloudSyncStore();
    const dek = generateVaultKey();
    const userId = 'u-checkpoint-pull';

    store.account = {
      key: 'account',
      email: 'checkpoint@example.com',
      userId,
      sessionId: 's-cp',
      enabled: true,
      useCookie: false,
      refreshToken: 'rt-cp',
      lastSyncedSeq: 0,
      lastSyncTime: 0,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 0,
      storageDriver: 'durable-object',
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256',
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    await CloudVaultMetaService.saveAccount(store.account);
    store.isInitialized = true;
    store.setUnlockedForTesting(dek, 'acc-cp');

    let bootstrapCount = 0;
    let changesSinceArg: string | null = null;
    let failPush = true;
    let tickDuringPush: number | null = null;
    let seqDuringPush: number | null = null;
    const initialTick = store.memoryBootstrapTick;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (url.endsWith('/v1/vault/bootstrap')) {
        bootstrapCount += 1;
        return Promise.resolve(
          jsonResp({
            latestSeq: 42,
            minRetainedSeq: 0,
            storageUsedBytes: 1024,
            singletons: [],
            books: [],
            bookTombstones: [],
          }),
        );
      }
      if (url.includes('/v1/vault/changes')) {
        changesSinceArg = new URL(url).searchParams.get('since');
        return Promise.resolve(
          jsonResp({
            latestSeq: 42,
            minRetainedSeq: 0,
            resetRequired: false,
            hasMore: false,
            changes: [],
          }),
        );
      }
      if (url.endsWith('/v1/vault/batch') && init?.method === 'POST') {
        if (tickDuringPush === null) {
          tickDuringPush = store.memoryBootstrapTick;
          seqDuringPush = store.account?.lastSyncedSeq ?? null;
        }
        if (failPush) {
          return Promise.resolve(
            jsonResp({ error: { code: 'INTERNAL_ERROR', message: 'transient push error' } }, 503),
          );
        }
        const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as {
          operations: Array<{ key: string }>;
        };
        return Promise.resolve(
          jsonResp({
            latestSeq: 45,
            storageUsedBytes: 2048,
            applied: body.operations.map((o, idx) => ({
              key: o.key,
              kind: 'singleton',
              bookId: null,
              itemId: o.key.split(':').at(-1) ?? o.key,
              version: 1,
              seq: 43 + idx,
              cipherVersion: 1,
              ciphertextSha256: `sha-${idx}`,
              sizeBytes: 64,
              deleted: false,
              updatedAt: Date.now(),
            })),
          }),
        );
      }
      return Promise.resolve(jsonResp({}, 404));
    });

    await expect(store.syncNow()).rejects.toThrow();
    expect(bootstrapCount).toBe(1);
    // Pull cursor is already persisted BEFORE push runs, while memoryBootstrapTick MUST NOT fire during push!
    expect(seqDuringPush).toBe(42);
    expect(tickDuringPush).toBe(initialTick);
    // Once push unwinds, memoryBootstrapTick advances once so open book details can safely preload memories
    expect(store.memoryBootstrapTick).toBe(initialTick + 1);
    expect(store.account.lastSyncedSeq).toBe(42);
    expect((await CloudVaultMetaService.loadAccount())?.lastSyncedSeq).toBe(42);

    // Retry after transient push failure MUST use /v1/vault/changes?since=42 instead of /v1/vault/bootstrap
    failPush = false;
    await store.syncNow();
    expect(bootstrapCount).toBe(1);
    expect(changesSinceArg).toBe('42');
    expect(store.memoryBootstrapTick).toBe(initialTick + 1);
  });

  it('deduplicates concurrent fetchChapterOnDemand calls (single-flight), suppresses repeated 404s within a sync cycle, and avoids 404s on repeated local translation reads', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { ChapterContentService } = await import('src/services/chapter-content-service');
    const { cloudBookKey, cloudChapterKey, cloudMetaItemStoreKey } =
      await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const dek = generateVaultKey();
    const userId = 'u-single-flight';
    const bookId = 'book-sf-1';
    const localNewChId = 'ch-local-new';
    const remoteEmptyChId = 'ch-remote-empty';

    store.account = {
      key: 'account',
      email: 'sf@example.com',
      userId,
      sessionId: 'sess-sf',
      enabled: true,
      useCookie: false,
      refreshToken: 'rt-sf',
      lastSyncedSeq: 10,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 50_000_000,
      storageUsedBytes: 1024,
      storageDriver: 'durable-object',
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256',
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    await CloudVaultMetaService.saveAccount(store.account);
    store.setUnlockedForTesting(dek, 'acc-sf');

    await booksStore.addBook({
      id: bookId,
      title: 'Translation Book',
      createdAt: new Date(1000),
      lastEdited: new Date(2000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            {
              id: remoteEmptyChId,
              title: 'Prev Empty',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
            {
              id: localNewChId,
              title: 'New Local',
              createdAt: new Date(2000),
              lastEdited: new Date(2000),
            },
          ],
        },
      ],
    });
    const localNewParas = [
      { id: 'p1', text: '翻译中的新章节段落', selectedTranslationId: '', translations: [] },
    ];
    await ChapterContentService.saveChapterContent(localNewChId, localNewParas, { bookId });

    // 书籍已完成冷启动对账，远端目录只有 remoteEmptyChId，不含刚新建的 localNewChId
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(cloudBookKey(bookId)),
        vaultKey: cloudBookKey(bookId),
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 2,
        seq: 10,
        bookVolumeIds: ['v1'],
        bookChapterIds: [remoteEmptyChId],
        chaptersReconciled: true,
        memoriesHydrated: true,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    let chapterGetCount = 0;
    let releaseFirstGet: (() => void) | null = null;
    const firstGetGate = new Promise<void>((resolve) => {
      releaseFirstGet = resolve;
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlFromInput(input);
      if (url.includes('/v1/vault/items/chapter') && init?.method === 'GET') {
        chapterGetCount += 1;
        if (chapterGetCount === 1) {
          await firstGetGate;
        }
        return jsonResp(
          {
            error: {
              code: 'NOT_FOUND',
              message: 'Vault item not found',
              details: { key: cloudChapterKey(bookId, remoteEmptyChId) },
            },
          },
          404,
        );
      }
      if (url.includes('/v1/vault/changes')) {
        return jsonResp({
          latestSeq: 10,
          minRetainedSeq: 0,
          resetRequired: false,
          hasMore: false,
          changes: [],
        });
      }
      if (url.endsWith('/v1/vault/batch') && init?.method === 'POST') {
        const body = JSON.parse(bodyToString(init.body)) as { operations: Array<{ key: string }> };
        return jsonResp({
          latestSeq: 12,
          storageUsedBytes: 2048,
          applied: body.operations.map((o, idx) => ({
            key: o.key,
            kind: o.key.startsWith('chapter:')
              ? 'chapter'
              : o.key.startsWith('book:')
                ? 'book'
                : 'singleton',
            bookId: o.key.startsWith('singleton:') ? null : bookId,
            itemId: o.key.split(':').at(-1) ?? o.key,
            version: 1,
            seq: 11 + idx,
            cipherVersion: 1,
            ciphertextSha256: `sha-${idx}`,
            sizeBytes: 128,
            deleted: false,
            updatedAt: Date.now(),
          })),
        });
      }
      return jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404);
    });

    // 1. 翻译热路径连续多次读尚未推云的本地新增章：零次远端 GET 404
    for (let i = 0; i < 5; i += 1) {
      const paras = await loadBookChapterParagraphs(bookId, localNewChId);
      expect(paras?.[0]?.text).toBe('翻译中的新章节段落');
    }
    expect(chapterGetCount).toBe(0);

    // 2. 同一缺失正文章节并发发起 3 次按需拉取：单飞合并为 1 次 GET
    const p1 = store.fetchChapterOnDemand(bookId, remoteEmptyChId);
    const p2 = store.fetchChapterOnDemand(bookId, remoteEmptyChId);
    const p3 = store.fetchChapterOnDemand(bookId, remoteEmptyChId);
    releaseFirstGet!();
    expect(await Promise.all([p1, p2, p3])).toEqual([undefined, undefined, undefined]);
    expect(chapterGetCount).toBe(1);

    // 3. 同一同步周期内再次读取该缺失章：直接命中内存缺失缓存，不再重复 404
    expect(await loadBookChapterParagraphs(bookId, remoteEmptyChId)).toBeUndefined();
    expect(chapterGetCount).toBe(1);

    // 4. syncNow() 拉取完成后清空缺失缓存，下次读取重新向远端核验
    await store.syncNow();
    expect(await store.fetchChapterOnDemand(bookId, remoteEmptyChId)).toBeUndefined();
    expect(chapterGetCount).toBe(2);
  });

  it('tracks access token expiry across login, refresh, changeMasterPassword, and logout to proactively refresh before 401', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const baseTime = 1_700_100_000_000;
    vi.setSystemTime(baseTime);
    try {
      const store = useCloudSyncStore();
      store.setKdfIterationsForTesting(10_000);

      const saltBytes = new Uint8Array(16).fill(9);
      const saltB64 = bytesToBase64(saltBytes);
      const dek = generateVaultKey();
      const masterKey = await deriveMasterKey(
        'StrongPass123!',
        'pbkdf2-sha256',
        { iterations: 10_000 },
        saltBytes,
      );
      const { wrappingKey } = await splitMasterKey(masterKey);
      let currentWrappedVaultKey = await wrapVaultKey(dek, wrappingKey);
      let currentKdfSalt = saltB64;
      let currentKeyVersion = 1;

      let refreshCount = 0;
      let business401Count = 0;
      const businessAuthHistory: string[] = [];
      const logoutCalls: Array<{ auth: string | null; all: boolean | undefined }> = [];

      vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        const url = urlFromInput(input);
        const auth = new Headers(init?.headers).get('Authorization');

        if (url.endsWith('/v1/auth/kdf-params')) {
          return Promise.resolve(
            jsonResp({
              kdfAlg: 'pbkdf2-sha256',
              kdfParams: { iterations: 10_000 },
              kdfSalt: currentKdfSalt,
            }),
          );
        }

        if (url.endsWith('/v1/auth/login')) {
          return Promise.resolve(
            jsonResp({
              accessToken: 'acc-login',
              accessTokenExpiresIn: 900,
              refreshToken: 'rt-login',
              refreshTokenExpiresAt: Date.now() + 86400_000,
              sessionId: 'sess-login',
              user: {
                id: 'u-proactive',
                email: 'proactive@example.com',
                role: 'user',
                planId: 'free',
                quotaBytes: 20_000_000,
                storageUsedBytes: 0,
              },
              vaultCrypto: {
                kdfAlg: 'pbkdf2-sha256',
                kdfParams: { iterations: 10_000 },
                kdfSalt: currentKdfSalt,
                wrappedVaultKey: currentWrappedVaultKey,
                keyVersion: currentKeyVersion,
              },
            }),
          );
        }

        if (url.endsWith('/v1/auth/refresh')) {
          refreshCount += 1;
          return Promise.resolve(
            jsonResp({
              accessToken: `acc-refreshed-${refreshCount}`,
              accessTokenExpiresIn: 900,
              refreshToken: `rt-refreshed-${refreshCount}`,
              refreshTokenExpiresAt: Date.now() + 86400_000,
              sessionId: `sess-refreshed-${refreshCount}`,
              user: {
                id: 'u-proactive',
                email: 'proactive@example.com',
                role: 'user',
                planId: 'free',
                quotaBytes: 20_000_000,
                storageUsedBytes: 0,
              },
              vaultCrypto: {
                kdfAlg: 'pbkdf2-sha256',
                kdfParams: { iterations: 10_000 },
                kdfSalt: currentKdfSalt,
                wrappedVaultKey: currentWrappedVaultKey,
                keyVersion: currentKeyVersion,
              },
            }),
          );
        }

        if (url.endsWith('/v1/auth/password/change')) {
          const body = JSON.parse(bodyToString(init?.body)) as {
            newKdfSalt: string;
            newWrappedVaultKey: string;
          };
          currentKdfSalt = body.newKdfSalt;
          currentWrappedVaultKey = body.newWrappedVaultKey;
          currentKeyVersion += 1;
          return Promise.resolve(
            jsonResp({
              keyVersion: currentKeyVersion,
              accessToken: 'acc-pwd-changed',
              accessTokenExpiresIn: 900,
            }),
          );
        }

        if (url.endsWith('/v1/auth/logout')) {
          const body = JSON.parse(bodyToString(init?.body)) as { all?: boolean };
          logoutCalls.push({ auth, all: body.all });
          return Promise.resolve(jsonResp({ ok: true }));
        }

        if (url.endsWith('/v1/me')) {
          businessAuthHistory.push(auth ?? 'none');
          if (auth === 'Bearer acc-login' && Date.now() >= baseTime + 900_000) {
            business401Count += 1;
            return Promise.resolve(
              jsonResp(
                { error: { code: 'TOKEN_EXPIRED', message: 'Access token has expired' } },
                401,
              ),
            );
          }
          return Promise.resolve(
            jsonResp({
              user: {
                id: 'u-proactive',
                email: 'proactive@example.com',
                role: 'user',
                status: 'active',
              },
              plan: { id: 'free', name: 'Free', quotaBytes: 20_000_000 },
              storage: { usedBytes: 0, driver: 'durable-object' },
              system: { storageWritePaused: false },
            }),
          );
        }

        if (url.endsWith('/v1/vault/bootstrap')) {
          businessAuthHistory.push(auth ?? 'none');
          if (auth === 'Bearer acc-login' && Date.now() >= baseTime + 900_000) {
            business401Count += 1;
            return Promise.resolve(
              jsonResp(
                { error: { code: 'TOKEN_EXPIRED', message: 'Access token has expired' } },
                401,
              ),
            );
          }
          return Promise.resolve(
            jsonResp({
              latestSeq: 1,
              minRetainedSeq: 0,
              storageUsedBytes: 0,
              singletons: [],
              books: [],
            }),
          );
        }

        if (url.endsWith('/v1/vault/changes') || url.includes('/v1/vault/changes?')) {
          businessAuthHistory.push(auth ?? 'none');
          return Promise.resolve(
            jsonResp({
              latestSeq: 1,
              minRetainedSeq: 0,
              resetRequired: false,
              hasMore: false,
              changes: [],
            }),
          );
        }

        if (url.endsWith('/v1/vault/batch')) {
          const body = JSON.parse(bodyToString(init?.body)) as {
            operations: Array<{ key: string }>;
          };
          return Promise.resolve(
            jsonResp({
              latestSeq: 2,
              storageUsedBytes: 128,
              applied: body.operations.map((o, idx) => ({
                key: o.key,
                kind: 'singleton',
                bookId: null,
                itemId: o.key.split(':').at(-1) ?? o.key,
                version: 1,
                seq: 2 + idx,
                cipherVersion: 1,
                ciphertextSha256: `sha-${idx}`,
                sizeBytes: 64,
                deleted: false,
                updatedAt: Date.now(),
              })),
            }),
          );
        }

        if (url.endsWith('/v1/me/sessions')) {
          return Promise.resolve(jsonResp({ sessions: [] }));
        }

        return Promise.resolve(
          jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404),
        );
      });

      // 1. 登录并记录 900s 过期时间
      await store.login({
        email: 'proactive@example.com',
        masterPassword: 'StrongPass123!',
      });

      // 2. 5 分钟时直接复用 acc-login，不刷新
      vi.setSystemTime(baseTime + 5 * 60_000);
      await store.refreshAccountOverview();
      expect(refreshCount).toBe(0);
      expect(businessAuthHistory.at(-1)).toBe('Bearer acc-login');

      // 3. 14 分 10 秒（距过期仅剩 50s）时，并发触发 syncNow + refreshAccountOverview：单飞预刷新 1 次且 0 次 401
      vi.setSystemTime(baseTime + 14 * 60_000 + 10_000);
      await Promise.all([store.syncNow(), store.refreshAccountOverview()]);
      expect(refreshCount).toBe(1);
      expect(business401Count).toBe(0);
      expect(businessAuthHistory.at(-1)).toBe('Bearer acc-refreshed-1');
      expect(store.account?.refreshToken).toBe('rt-refreshed-1');

      // 4. 修改主密码后记录新令牌 acc-pwd-changed 及新的 900s 过期时间
      const pwdChangeTime = baseTime + 18 * 60_000;
      vi.setSystemTime(pwdChangeTime);
      await store.changeMasterPassword({
        currentMasterPassword: 'StrongPass123!',
        newMasterPassword: 'NewStrongPass456!',
      });

      // 改密后 10 分钟（仍在 900s 内）直接用 acc-pwd-changed，不触发刷新
      vi.setSystemTime(pwdChangeTime + 10 * 60_000);
      await store.refreshAccountOverview();
      expect(refreshCount).toBe(1);
      expect(businessAuthHistory.at(-1)).toBe('Bearer acc-pwd-changed');

      // 改密后 14 分 10 秒进入预刷新窗口，自动刷新为 acc-refreshed-2
      const secondRefreshTime = pwdChangeTime + 14 * 60_000 + 10_000;
      vi.setSystemTime(secondRefreshTime);
      await store.refreshAccountOverview();
      expect(refreshCount).toBe(2);
      expect(businessAuthHistory.at(-1)).toBe('Bearer acc-refreshed-2');

      // 5. 切走同步方式（deactivateForProviderSwitch）应清空内存令牌与过期状态；切回后本地解锁重新走缺失预刷新
      await store.deactivateForProviderSwitch();
      await store.activateForProviderSwitch();
      await store.unlockLocally('NewStrongPass456!');
      await store.refreshAccountOverview();
      expect(refreshCount).toBe(3);
      expect(businessAuthHistory.at(-1)).toBe('Bearer acc-refreshed-3');

      // 6. 推进 14 分 30 秒至临期，单设备 logout(false) 不刷新也不携带过期 Bearer
      vi.setSystemTime(secondRefreshTime + 14 * 60_000 + 30_000);
      await store.logout(false);
      expect(refreshCount).toBe(3);
      expect(logoutCalls.at(-1)).toEqual({ auth: null, all: false });

      // 7. 重新登录并推进至过期后执行全设备 logout(true)：先预刷新拿新 Bearer 再登出
      const reloginTime = secondRefreshTime + 20 * 60_000;
      vi.setSystemTime(reloginTime);
      await store.login({
        email: 'proactive@example.com',
        masterPassword: 'NewStrongPass456!',
      });
      vi.setSystemTime(reloginTime + 14 * 60_000 + 30_000);
      await store.logout(true);
      expect(refreshCount).toBe(4);
      expect(logoutCalls.at(-1)).toEqual({ auth: 'Bearer acc-refreshed-4', all: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('records token expiry on register and recoverWithRecoveryKey for proactive pre-flight refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const baseTime = 1_700_200_000_000;
    vi.setSystemTime(baseTime);
    try {
      const store = useCloudSyncStore();
      store.setKdfIterationsForTesting(10_000);

      let refreshCount = 0;
      let savedRecoveryWrapped = '';
      const seenMeAuth: Array<string | null> = [];

      vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        const url = urlFromInput(input);
        const auth = new Headers(init?.headers).get('Authorization');

        if (url.endsWith('/v1/auth/register')) {
          const body = JSON.parse(bodyToString(init?.body)) as Record<string, unknown>;
          savedRecoveryWrapped =
            typeof body.recoveryWrappedVaultKey === 'string' ? body.recoveryWrappedVaultKey : '';
          return Promise.resolve(
            jsonResp(
              {
                accessToken: 'acc-reg',
                accessTokenExpiresIn: 900,
                refreshToken: 'rt-reg',
                refreshTokenExpiresAt: Date.now() + 86400_000,
                sessionId: 'sess-reg',
                user: {
                  id: 'u-reg',
                  email: 'reg@example.com',
                  role: 'user',
                  planId: 'free',
                  quotaBytes: 20_000_000,
                  storageUsedBytes: 0,
                },
                vaultCrypto: {
                  kdfAlg: body.kdfAlg,
                  kdfParams: body.kdfParams,
                  kdfSalt: body.kdfSalt,
                  wrappedVaultKey: body.wrappedVaultKey,
                  keyVersion: 1,
                },
              },
              201,
            ),
          );
        }

        if (url.endsWith('/v1/auth/recovery/verify')) {
          return Promise.resolve(
            jsonResp({
              recoveryToken: 'rec-tok',
              expiresInSeconds: 300,
              recoveryWrappedVaultKey: savedRecoveryWrapped,
              keyVersion: 1,
            }),
          );
        }

        if (url.endsWith('/v1/auth/recovery/complete')) {
          const body = JSON.parse(bodyToString(init?.body)) as Record<string, unknown>;
          return Promise.resolve(
            jsonResp({
              accessToken: 'acc-rec-new',
              accessTokenExpiresIn: 900,
              refreshToken: 'rt-rec-new',
              refreshTokenExpiresAt: Date.now() + 86400_000,
              sessionId: 'sess-rec-new',
              user: {
                id: 'u-reg',
                email: 'reg@example.com',
                role: 'user',
                planId: 'free',
                quotaBytes: 20_000_000,
                storageUsedBytes: 0,
              },
              vaultCrypto: {
                kdfAlg: body.kdfAlg,
                kdfParams: body.kdfParams,
                kdfSalt: body.newKdfSalt,
                wrappedVaultKey: body.newWrappedVaultKey,
                keyVersion: 2,
              },
            }),
          );
        }

        if (url.endsWith('/v1/auth/refresh')) {
          refreshCount += 1;
          return Promise.resolve(
            jsonResp({
              accessToken: `acc-post-refresh-${refreshCount}`,
              accessTokenExpiresIn: 900,
              refreshToken: `rt-post-refresh-${refreshCount}`,
              refreshTokenExpiresAt: Date.now() + 86400_000,
              sessionId: `sess-r-${refreshCount}`,
              user: {
                id: 'u-reg',
                email: 'reg@example.com',
                role: 'user',
                planId: 'free',
                quotaBytes: 20_000_000,
                storageUsedBytes: 0,
              },
              vaultCrypto: {
                kdfAlg: 'pbkdf2-sha256',
                kdfParams: { iterations: 10_000 },
                kdfSalt: 'AAAA',
                wrappedVaultKey: 'BBBB',
                keyVersion: 1,
              },
            }),
          );
        }

        if (url.endsWith('/v1/me')) {
          seenMeAuth.push(auth);
          return Promise.resolve(
            jsonResp({
              user: { id: 'u-reg', email: 'reg@example.com', role: 'user', status: 'active' },
              plan: { id: 'free', name: 'Free', quotaBytes: 20_000_000 },
              storage: { usedBytes: 0, driver: 'durable-object' },
              system: { storageWritePaused: false },
            }),
          );
        }

        if (url.endsWith('/v1/me/sessions')) {
          return Promise.resolve(jsonResp({ sessions: [] }));
        }

        return Promise.resolve(jsonResp({}, 404));
      });

      const { recoveryKey } = await store.register({
        email: 'reg@example.com',
        otpCode: '123456',
        masterPassword: 'InitialStrongPassword1!',
      });

      // 注册后 14 分 10 秒触发预刷新
      vi.setSystemTime(baseTime + 14 * 60_000 + 10_000);
      await store.refreshAccountOverview();
      expect(refreshCount).toBe(1);
      expect(seenMeAuth.at(-1)).toBe('Bearer acc-post-refresh-1');

      // Recovery Key 恢复后重置为新 900s 过期时间
      const recoveryTime = baseTime + 20 * 60_000;
      vi.setSystemTime(recoveryTime);
      await store.recoverWithRecoveryKey({
        email: 'reg@example.com',
        recoveryKey,
        newMasterPassword: 'RecoveredStrongPassword2!',
      });

      vi.setSystemTime(recoveryTime + 10 * 60_000);
      await store.refreshAccountOverview();
      expect(refreshCount).toBe(1);
      expect(seenMeAuth.at(-1)).toBe('Bearer acc-rec-new');

      vi.setSystemTime(recoveryTime + 14 * 60_000 + 10_000);
      await store.refreshAccountOverview();
      expect(refreshCount).toBe(2);
      expect(seenMeAuth.at(-1)).toBe('Bearer acc-post-refresh-2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not mark unfetched blank chapters as incomplete when switching to Gist after pushing local book', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { ChapterContentService } = await import('src/services/chapter-content-service');
    const { loadBooksWithContentAndMemories } = await import('src/composables/useElectronSettings');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const dek = generateVaultKey();
    const userId = 'u-blank-chapter';
    const bookId = 'b-blank-chapter';
    const chFilledId = 'c-filled';
    const chBlankId = 'c-blank-unfetched';

    const account = {
      key: 'account' as const,
      email: 'blank@example.com',
      userId,
      sessionId: 's-blank',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 1,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 0,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);
    store.setUnlockedForTesting(dek, 'acc-blank');

    await booksStore.addBook({
      id: bookId,
      title: '含未抓目录章节的书',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: '第一卷',
          chapters: [
            {
              id: chFilledId,
              title: '已抓章',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
            {
              id: chBlankId,
              title: '未抓目录章',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
          ],
        },
      ],
    });
    await ChapterContentService.saveChapterContent(
      chFilledId,
      [{ id: 'p1', text: '正文内容', selectedTranslationId: '', translations: [] }],
      { bookId },
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (url.includes('/v1/vault/changes')) {
        return Promise.resolve(
          jsonResp({
            latestSeq: 1,
            minRetainedSeq: 0,
            resetRequired: false,
            hasMore: false,
            changes: [],
          }),
        );
      }
      if (url.endsWith('/v1/vault/batch') && init?.method === 'POST') {
        const body = JSON.parse(bodyToString(init?.body)) as {
          operations: Array<{ op: string; key: string }>;
        };
        let seq = 1;
        return Promise.resolve(
          jsonResp({
            latestSeq: seq + body.operations.length,
            storageUsedBytes: 512,
            applied: body.operations.map((op) => {
              seq += 1;
              const parts = op.key.split(':');
              const kind = parts[0] as 'singleton' | 'book' | 'chapter' | 'memory';
              return {
                key: op.key,
                kind,
                bookId: kind === 'singleton' ? null : (parts[1] ?? null),
                itemId:
                  kind === 'chapter' || kind === 'memory' ? (parts[2] ?? '') : (parts[1] ?? ''),
                version: 1,
                seq,
                cipherVersion: 1,
                ciphertextSha256: `sha-blank-${seq}`,
                sizeBytes: 128,
                deleted: false,
                updatedAt: 2000,
              };
            }),
          }),
        );
      }
      return Promise.resolve(jsonResp({}, 404));
    });

    await store.syncNow();

    // 切离 Cloud 到 Gist 时，chBlankId 从未入云，绝不能误判为未完整
    const switchRes = await store.deactivateForProviderSwitch();
    expect(switchRes.hadUncachedCloudData).toBe(false);
    expect(await CloudVaultMetaService.listIncompleteBooks()).toEqual([]);

    // 停用 Cloud 后导出必须直接放行
    const exported = await loadBooksWithContentAndMemories(booksStore.books);
    expect(exported.novelsWithContent[0]?.volumes?.[0]?.chapters?.[0]?.content?.[0]?.text).toBe(
      '正文内容',
    );
  });

  it('prunes resolved same-account incomplete markers on deactivate while preserving foreign-account markers', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { ChapterContentService } = await import('src/services/chapter-content-service');
    const { cloudBookKey, cloudChapterKey, cloudMetaItemStoreKey } =
      await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const dek = generateVaultKey();
    const userA = 'u-prune-a';
    const userB = 'u-prune-b';
    const bookResolvedId = 'b-resolved';
    const bookForeignId = 'b-foreign';
    const chResolvedId = 'c-resolved';

    const accountA = {
      key: 'account' as const,
      email: 'prune-a@example.com',
      userId: userA,
      sessionId: 's-prune',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 5,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 100,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = accountA;
    await CloudVaultMetaService.saveAccount(accountA);
    store.setUnlockedForTesting(dek, 'acc-prune');

    await booksStore.addBook({
      id: bookResolvedId,
      title: '已补齐的书',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            {
              id: chResolvedId,
              title: 'C1',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
          ],
        },
      ],
    });
    await booksStore.addBook({
      id: bookForeignId,
      title: '他账号未完整书',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v2',
          title: 'V2',
          chapters: [
            { id: 'c-foreign', title: 'CF', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    });
    await ChapterContentService.saveChapterContent(
      chResolvedId,
      [{ id: 'p1', text: '完整正文', selectedTranslationId: '', translations: [] }],
      { bookId: bookResolvedId },
    );

    // 写入旧 incomplete 标记（A 的书实际已完整；B 的书属于他账号必须保留）
    await CloudVaultMetaService.putIncompleteBooks([
      {
        key: `incomplete:${bookResolvedId}`,
        bookId: bookResolvedId,
        ownerUserId: userA,
        memoriesMissing: true,
        pendingChapterIds: [chResolvedId],
        updatedAt: 500,
      },
      {
        key: `incomplete:${bookForeignId}`,
        bookId: bookForeignId,
        ownerUserId: userB,
        memoriesMissing: true,
        pendingChapterIds: ['c-foreign'],
        updatedAt: 500,
      },
    ]);
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(cloudBookKey(bookResolvedId)),
        vaultKey: cloudBookKey(bookResolvedId),
        kind: 'book',
        bookId: bookResolvedId,
        itemId: bookResolvedId,
        version: 1,
        seq: 1,
        bookChapterIds: [chResolvedId],
        remoteChapterIds: [chResolvedId],
        memoriesHydrated: true,
        chaptersReconciled: true,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: cloudMetaItemStoreKey(cloudChapterKey(bookResolvedId, chResolvedId)),
        vaultKey: cloudChapterKey(bookResolvedId, chResolvedId),
        kind: 'chapter',
        bookId: bookResolvedId,
        itemId: chResolvedId,
        version: 1,
        seq: 2,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    await store.deactivateForProviderSwitch();
    const remaining = await CloudVaultMetaService.listIncompleteBooks();
    expect(remaining.map((r) => r.bookId)).toEqual([bookForeignId]);
    expect(remaining[0]?.ownerUserId).toBe(userB);
  });

  it('throws structured CloudIncompleteDataError and supports allowLocalOnly, clearIncompleteMarkers, switch inspection, and batch hydration', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { encryptVaultItem } = await import('src/services/cloud/cloud-crypto');
    const { CloudIncompleteDataError, cloudBookKey, cloudChapterKey, cloudMetaItemStoreKey } =
      await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const dek = generateVaultKey();
    const userId = 'u-switch-batch';
    const bookId = 'b-switch-batch';
    const chRemoteId = 'c-remote-only';
    const chBlankId = 'c-blank-only';
    const chRemoteKey = cloudChapterKey(bookId, chRemoteId);

    const account = {
      key: 'account' as const,
      email: 'switch@example.com',
      userId,
      sessionId: 's-switch',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 10,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 1024,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);
    store.setUnlockedForTesting(dek, 'acc-switch');

    await booksStore.addBook({
      id: bookId,
      title: '切源核验书籍',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            {
              id: chRemoteId,
              title: '云端章',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
            {
              id: chBlankId,
              title: '未抓空章',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
          ],
        },
      ],
    });
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(cloudBookKey(bookId)),
        vaultKey: cloudBookKey(bookId),
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 10,
        bookChapterIds: [chRemoteId, chBlankId],
        memoriesHydrated: true,
        chaptersReconciled: false,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const chCipher = await encryptVaultItem(dek, userId, chRemoteKey, 1, {
      bookId,
      chapterId: chRemoteId,
      paragraphs: [
        { id: 'p-r', text: '云端批量补齐正文', selectedTranslationId: '', translations: [] },
      ],
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (url.endsWith(`/v1/vault/books/${encodeURIComponent(bookId)}/chapters`)) {
        return Promise.resolve(
          jsonResp({
            bookId,
            chapters: [
              {
                key: chRemoteKey,
                kind: 'chapter',
                bookId,
                itemId: chRemoteId,
                version: 1,
                seq: 10,
                cipherVersion: 1,
                ciphertextSha256: 'sha-remote-only-1234',
                sizeBytes: 120,
                deleted: false,
                updatedAt: 1000,
              },
            ],
          }),
        );
      }
      if (url.endsWith('/v1/vault/batch-get') && init?.method === 'POST') {
        return Promise.resolve(
          jsonResp({
            items: [
              {
                key: chRemoteKey,
                kind: 'chapter',
                bookId,
                itemId: chRemoteId,
                version: 1,
                seq: 10,
                cipherVersion: 1,
                ciphertextBase64: chCipher,
                ciphertextSha256: 'sha-remote-only-1234',
                sizeBytes: 120,
                deleted: false,
                updatedAt: 1000,
              },
            ],
            missingKeys: [],
          }),
        );
      }
      return Promise.resolve(jsonResp({}, 404));
    });

    // 1. 切换前在线核验：只把真实存在于云端的 1 章计入缺章，不计未抓空章
    const summary = await store.inspectUncachedCloudDataForSwitch(booksStore.books);
    expect(summary.bookCount).toBe(1);
    expect(summary.chapterCount).toBe(1);
    expect(summary.memoryBookCount).toBe(0);

    // 2. 如果用户选择直接切走，离线导出默认抛结构化 CloudIncompleteDataError，允许 allowLocalOnly 确认继续
    await store.deactivateForProviderSwitch();
    let caught: unknown;
    try {
      await store.ensureFullLocalDataForExport(booksStore.books);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CloudIncompleteDataError);
    expect((caught as InstanceType<typeof CloudIncompleteDataError>).reason).toBe('cloud_disabled');
    expect((caught as InstanceType<typeof CloudIncompleteDataError>).summary.chapterCount).toBe(1);

    // 确认仅使用本机数据但不清除标记
    await expect(
      store.ensureFullLocalDataForExport(booksStore.books, {
        allowLocalOnly: true,
        clearIncompleteMarkers: false,
      }),
    ).resolves.toBeDefined();
    expect(await CloudVaultMetaService.listIncompleteBooks()).toHaveLength(1);

    // 确认仅使用本机数据并清除残留标记
    await expect(
      store.ensureFullLocalDataForExport(booksStore.books, {
        allowLocalOnly: true,
        clearIncompleteMarkers: true,
      }),
    ).resolves.toBeDefined();
    expect(await CloudVaultMetaService.listIncompleteBooks()).toEqual([]);

    // 3. 切回 Cloud 解锁并调用 hydrateAllCloudDataToLocal 批量补齐后再切走，0 缺章
    await store.activateForProviderSwitch();
    store.setUnlockedForTesting(dek, 'acc-switch-2');
    const progressLog: Array<{ phase: string; completed: number; total: number }> = [];
    await store.hydrateAllCloudDataToLocal(booksStore.books, (p) => progressLog.push(p));
    expect(
      progressLog.some((p) => p.phase === 'chapters' && p.completed === 1 && p.total === 1),
    ).toBe(true);
    const cleanSwitch = await store.deactivateForProviderSwitch();
    expect(cleanSwitch.hadUncachedCloudData).toBe(false);
  });

  it('clears stale incomplete markers after importing a settings snapshot with novels', async () => {
    const { SyncDataService } = await import('src/services/sync-data-service');
    await CloudVaultMetaService.putIncompleteBooks([
      {
        key: 'incomplete:b-stale-import',
        bookId: 'b-stale-import',
        ownerUserId: 'u-old',
        memoriesMissing: true,
        pendingChapterIds: ['c-old'],
        updatedAt: 500,
      },
    ]);
    expect(await CloudVaultMetaService.listIncompleteBooks()).toHaveLength(1);

    await SyncDataService.importSettingsSnapshot(
      {
        novels: [
          {
            id: 'b-imported',
            title: '从备份导入的书',
            createdAt: new Date(1000),
            lastEdited: new Date(1000),
            volumes: [],
          },
        ],
      },
      'op-clear-incomplete-test',
    );

    expect(await CloudVaultMetaService.listIncompleteBooks()).toEqual([]);
  });

  it('supports manual Gist sync fallback confirmation and silent cancel via onIncompleteCloudData without double prompting', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { useSettingsStore } = await import('src/stores/settings');
    const { useSyncExecutor } = await import('src/composables/useSyncExecutor');
    const { GistSyncService } = await import('src/services/gist-sync-service');
    const { SyncType } = await import('src/models/sync');

    const booksStore = useBooksStore();
    const settingsStore = useSettingsStore();
    await settingsStore.loadSettings();
    await settingsStore.updateGistSync({
      enabled: true,
      syncType: SyncType.Gist,
      syncParams: { username: 'tester', gistId: '' },
      secret: 'ghp_test',
    });

    const bookId = 'b-gist-fallback';
    await booksStore.addBook({
      id: bookId,
      title: 'Gist 降级同步书',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            { id: 'c1', title: 'C1', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    });
    await CloudVaultMetaService.putIncompleteBooks([
      {
        key: `incomplete:${bookId}`,
        bookId,
        ownerUserId: 'u-prev',
        memoriesMissing: true,
        pendingChapterIds: ['c1'],
        updatedAt: 500,
      },
    ]);

    const uploadSpy = vi
      .spyOn(GistSyncService.prototype, 'uploadToGist')
      .mockResolvedValue({ success: true, gistId: 'gist-new-1' });
    const onError = vi.fn();
    const { executeSync } = useSyncExecutor();

    // 1. 用户取消：静默结束，不报错误提示，不上传，保留标记
    const cancelPrompt = vi.fn().mockResolvedValue({ proceed: false, clearMarkers: false });
    const cancelled = await executeSync({
      messagePrefix: '',
      isManualRetrieval: true,
      onError,
      onIncompleteCloudData: cancelPrompt,
    });
    expect(cancelled.success).toBe(false);
    expect(cancelPrompt).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(await CloudVaultMetaService.listIncompleteBooks()).toHaveLength(1);

    // 2. 用户确认继续并清除残留标记：仅弹窗一次，清除标记并成功上传
    const confirmPrompt = vi.fn().mockResolvedValue({ proceed: true, clearMarkers: true });
    const succeeded = await executeSync({
      messagePrefix: '',
      isManualRetrieval: true,
      onError,
      onIncompleteCloudData: confirmPrompt,
    });
    expect(succeeded.success).toBe(true);
    expect(confirmPrompt).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(await CloudVaultMetaService.listIncompleteBooks()).toEqual([]);
  });

  it('treats empty or corrupt chapter-contents records as unreadable during export (blocks when locked, re-hydrates and repairs when unlocked)', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { ChapterContentService } = await import('src/services/chapter-content-service');
    const { loadHydratedNovelsForSnapshot } =
      await import('src/composables/useCloudSnapshotHydration');
    const { encryptVaultItem } = await import('src/services/cloud/cloud-crypto');
    const { getDB } = await import('src/utils/indexed-db');
    const { CloudIncompleteDataError, cloudBookKey, cloudChapterKey, cloudMetaItemStoreKey } =
      await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const dek = generateVaultKey();
    const userId = 'u-corrupt-export';
    const bookId = 'b-corrupt-export';
    const chCorruptId = 'c-corrupt-json';
    const chEmptyId = 'c-empty-content';

    const account = {
      key: 'account' as const,
      email: 'corrupt@example.com',
      userId,
      sessionId: 's-corrupt',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 2,
      lastSyncTime: 2000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 256,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);

    await booksStore.addBook({
      id: bookId,
      title: '含损坏本地缓存的书',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            {
              id: chCorruptId,
              title: '损坏 JSON 章',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
            {
              id: chEmptyId,
              title: '空字符串章',
              createdAt: new Date(1000),
              lastEdited: new Date(1000),
            },
          ],
        },
      ],
    });

    // 元数据均显示 remoteNeedsFetch: false，但 chapter-contents 存有损坏 JSON 与空内容
    const chCorruptKey = cloudChapterKey(bookId, chCorruptId);
    const chEmptyKey = cloudChapterKey(bookId, chEmptyId);
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(cloudBookKey(bookId)),
        vaultKey: cloudBookKey(bookId),
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 1,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        memoriesHydrated: true,
        chaptersReconciled: true,
        remoteChapterIds: [chCorruptId, chEmptyId],
        updatedAt: 1000,
      },
      {
        key: cloudMetaItemStoreKey(chCorruptKey),
        vaultKey: chCorruptKey,
        kind: 'chapter',
        bookId,
        itemId: chCorruptId,
        version: 1,
        seq: 2,
        ciphertextSha256: 'sha-corrupt-1',
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
      {
        key: cloudMetaItemStoreKey(chEmptyKey),
        vaultKey: chEmptyKey,
        kind: 'chapter',
        bookId,
        itemId: chEmptyId,
        version: 1,
        seq: 2,
        ciphertextSha256: 'sha-empty-1',
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: 1000,
      },
    ]);

    const db = await getDB();
    const tx = db.transaction('chapter-contents', 'readwrite');
    await tx.store.put({
      bookId,
      chapterId: chCorruptId,
      content: '{broken-json',
      lastModified: new Date().toISOString(),
    });
    await tx.store.put({
      bookId,
      chapterId: chEmptyId,
      content: '',
      lastModified: new Date().toISOString(),
    });
    await tx.done;
    ChapterContentService.clearAllCache();

    // 1. 锁库态下不得视为已完整缓存，必须抛出 CloudIncompleteDataError
    let lockedErr: unknown;
    try {
      await store.ensureFullLocalDataForExport(booksStore.books);
    } catch (err) {
      lockedErr = err;
    }
    expect(lockedErr).toBeInstanceOf(CloudIncompleteDataError);
    expect((lockedErr as InstanceType<typeof CloudIncompleteDataError>).reason).toBe(
      'cloud_locked',
    );
    expect((lockedErr as InstanceType<typeof CloudIncompleteDataError>).summary.chapterCount).toBe(
      2,
    );

    // 2. 解锁后应从云端 batch-get 拉取并修复损坏记录，最终导出含完整正文
    store.setUnlockedForTesting(dek, 'acc-corrupt');
    const repairedCorruptCipher = await encryptVaultItem(dek, userId, chCorruptKey, 1, {
      bookId,
      chapterId: chCorruptId,
      paragraphs: [
        { id: 'p-repaired-1', text: '云端修复正文1', selectedTranslationId: '', translations: [] },
      ],
    });
    const repairedEmptyCipher = await encryptVaultItem(dek, userId, chEmptyKey, 1, {
      bookId,
      chapterId: chEmptyId,
      paragraphs: [
        { id: 'p-repaired-2', text: '云端修复正文2', selectedTranslationId: '', translations: [] },
      ],
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = urlFromInput(input);
      if (url.endsWith(`/v1/vault/books/${bookId}/chapters`)) {
        return Promise.resolve(
          jsonResp({
            chapters: [
              {
                key: chCorruptKey,
                kind: 'chapter',
                bookId,
                itemId: chCorruptId,
                version: 1,
                seq: 2,
                cipherVersion: 1,
                ciphertextSha256: 'sha-corrupt-1',
                sizeBytes: 64,
                deleted: false,
                updatedAt: 2000,
              },
              {
                key: chEmptyKey,
                kind: 'chapter',
                bookId,
                itemId: chEmptyId,
                version: 1,
                seq: 2,
                cipherVersion: 1,
                ciphertextSha256: 'sha-empty-1',
                sizeBytes: 64,
                deleted: false,
                updatedAt: 2000,
              },
            ],
          }),
        );
      }
      if (url.endsWith('/v1/vault/batch-get') && init?.method === 'POST') {
        return Promise.resolve(
          jsonResp({
            items: [
              {
                key: chCorruptKey,
                kind: 'chapter',
                bookId,
                itemId: chCorruptId,
                version: 1,
                seq: 2,
                cipherVersion: 1,
                ciphertextBase64: repairedCorruptCipher,
                ciphertextSha256: 'sha-corrupt-1',
                sizeBytes: 64,
                deleted: false,
                updatedAt: 2000,
              },
              {
                key: chEmptyKey,
                kind: 'chapter',
                bookId,
                itemId: chEmptyId,
                version: 1,
                seq: 2,
                cipherVersion: 1,
                ciphertextBase64: repairedEmptyCipher,
                ciphertextSha256: 'sha-empty-1',
                sizeBytes: 64,
                deleted: false,
                updatedAt: 2000,
              },
            ],
            missingKeys: [],
          }),
        );
      }
      return Promise.resolve(jsonResp({}, 404));
    });

    const exported = await loadHydratedNovelsForSnapshot(booksStore.books);
    const chapters = exported[0]?.volumes?.[0]?.chapters ?? [];
    expect(chapters[0]?.content?.[0]?.text).toBe('云端修复正文1');
    expect(chapters[1]?.content?.[0]?.text).toBe('云端修复正文2');
  });

  it('preserves memoriesMissing incomplete markers for retained books when importing a settings snapshot without memories', async () => {
    const { SyncDataService } = await import('src/services/sync-data-service');
    const { useBooksStore } = await import('src/stores/books');
    const { CloudIncompleteDataError } = await import('src/models/cloud-sync');

    await CloudVaultMetaService.putIncompleteBooks([
      {
        key: 'incomplete:b-keep-mem',
        bookId: 'b-keep-mem',
        ownerUserId: 'u-old',
        memoriesMissing: true,
        pendingChapterIds: ['c-1'],
        updatedAt: 500,
      },
      {
        key: 'incomplete:b-keep-ch-only',
        bookId: 'b-keep-ch-only',
        ownerUserId: 'u-old',
        memoriesMissing: false,
        pendingChapterIds: ['c-2'],
        updatedAt: 500,
      },
      {
        key: 'incomplete:b-removed',
        bookId: 'b-removed',
        ownerUserId: 'u-old',
        memoriesMissing: true,
        pendingChapterIds: [],
        updatedAt: 500,
      },
    ]);

    // 导入仅含 novels（省略 memories）的快照：
    // - b-removed 已从书库移除 -> 删除标记
    // - b-keep-ch-only 仅缺章节且已随 novels 恢复 -> 删除标记
    // - b-keep-mem 仍留在书库且 memories 未恢复 -> 清空 pendingChapterIds，但必须保留 memoriesMissing: true
    await SyncDataService.importSettingsSnapshot(
      {
        novels: [
          {
            id: 'b-keep-mem',
            title: '保留记忆缺失标记的书',
            createdAt: new Date(1000),
            lastEdited: new Date(1000),
            volumes: [],
          },
          {
            id: 'b-keep-ch-only',
            title: '仅缺章节已恢复的书',
            createdAt: new Date(1000),
            lastEdited: new Date(1000),
            volumes: [],
          },
        ],
      },
      'op-novels-without-memories',
    );

    const remaining = await CloudVaultMetaService.listIncompleteBooks();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.bookId).toBe('b-keep-mem');
    expect(remaining[0]?.ownerUserId).toBe('u-old');
    expect(remaining[0]?.memoriesMissing).toBe(true);
    expect(remaining[0]?.pendingChapterIds).toEqual([]);

    // 停用 Cloud 态下导出仍须阻断并提示记忆未完整
    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    await expect(store.ensureFullLocalDataForExport(booksStore.books)).rejects.toBeInstanceOf(
      CloudIncompleteDataError,
    );

    // 后续导入包含 memories 分区的快照后，memoriesMissing 才应被清理
    await SyncDataService.importSettingsSnapshot({ memories: [] }, 'op-memories-only');
    expect(await CloudVaultMetaService.listIncompleteBooks()).toEqual([]);
  });

  it('shares the sync mutex between export hydration and syncNow so neither can run concurrently', async () => {
    const { useBooksStore } = await import('src/stores/books');
    const { encryptVaultItem } = await import('src/services/cloud/cloud-crypto');
    const { cloudBookKey, cloudChapterKey, cloudMetaItemStoreKey } =
      await import('src/models/cloud-sync');

    const store = useCloudSyncStore();
    const booksStore = useBooksStore();
    const dek = generateVaultKey();
    const userId = 'u-mutex-export';
    const bookId = 'b-mutex-export';
    const chId = 'c-mutex-1';
    const chKey = cloudChapterKey(bookId, chId);

    const account = {
      key: 'account' as const,
      email: 'mutex@example.com',
      userId,
      sessionId: 's-mutex',
      enabled: true,
      useCookie: false,
      lastSyncedSeq: 1,
      lastSyncTime: 1000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 128,
      storageDriver: 'durable-object' as const,
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256' as const,
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAA',
        wrappedVaultKey: 'BBBB',
        keyVersion: 1,
      },
    };
    store.account = account;
    await CloudVaultMetaService.saveAccount(account);
    store.setUnlockedForTesting(dek, 'acc-mutex');

    await booksStore.addBook({
      id: bookId,
      title: '互斥测试书',
      createdAt: new Date(1000),
      lastEdited: new Date(1000),
      volumes: [
        {
          id: 'v1',
          title: 'V1',
          chapters: [
            { id: chId, title: 'C1', createdAt: new Date(1000), lastEdited: new Date(1000) },
          ],
        },
      ],
    });
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(cloudBookKey(bookId)),
        vaultKey: cloudBookKey(bookId),
        kind: 'book',
        bookId,
        itemId: bookId,
        version: 1,
        seq: 1,
        remoteNeedsFetch: false,
        dirty: false,
        deletedLocally: false,
        memoriesHydrated: true,
        chaptersReconciled: true,
        remoteChapterIds: [chId],
        updatedAt: 1000,
      },
    ]);

    const chCipher = await encryptVaultItem(dek, userId, chKey, 1, {
      bookId,
      chapterId: chId,
      paragraphs: [{ id: 'p-m1', text: '正文', selectedTranslationId: '', translations: [] }],
    });

    let releaseHydrationFetch!: () => void;
    const hydrationFetchGate = new Promise<void>((resolve) => {
      releaseHydrationFetch = resolve;
    });
    let hydrationFetchEntered!: () => void;
    const hydrationFetchStarted = new Promise<void>((resolve) => {
      hydrationFetchEntered = resolve;
    });

    let releaseSyncChanges!: () => void;
    const syncChangesGate = new Promise<void>((resolve) => {
      releaseSyncChanges = resolve;
    });
    let syncChangesEntered!: () => void;
    const syncChangesStarted = new Promise<void>((resolve) => {
      syncChangesEntered = resolve;
    });

    let changesCallCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlFromInput(input);
      if (url.endsWith(`/v1/vault/books/${bookId}/chapters`)) {
        hydrationFetchEntered();
        await hydrationFetchGate;
        return jsonResp({
          chapters: [
            {
              key: chKey,
              kind: 'chapter',
              bookId,
              itemId: chId,
              version: 1,
              seq: 2,
              cipherVersion: 1,
              ciphertextSha256: 'sha-mutex-1',
              sizeBytes: 64,
              deleted: false,
              updatedAt: 2000,
            },
          ],
        });
      }
      if (url.endsWith('/v1/vault/batch-get') && init?.method === 'POST') {
        return jsonResp({
          items: [
            {
              key: chKey,
              kind: 'chapter',
              bookId,
              itemId: chId,
              version: 1,
              seq: 2,
              cipherVersion: 1,
              ciphertextBase64: chCipher,
              ciphertextSha256: 'sha-mutex-1',
              sizeBytes: 64,
              deleted: false,
              updatedAt: 2000,
            },
          ],
          missingKeys: [],
        });
      }
      if (url.includes('/v1/vault/changes')) {
        changesCallCount += 1;
        syncChangesEntered();
        await syncChangesGate;
        return jsonResp({
          latestSeq: 1,
          minRetainedSeq: 0,
          resetRequired: false,
          hasMore: false,
          changes: [],
        });
      }
      if (url.endsWith('/v1/vault/batch') && init?.method === 'POST') {
        return jsonResp({ latestSeq: 2, storageUsedBytes: 128, applied: [] });
      }
      return jsonResp({}, 404);
    });

    // 1. 批量补齐进行中：isSyncing 与 isHydratingExport 均为 true，阻止并发 syncNow 与二次补齐
    const hydratePromise = store.hydrateAllCloudDataToLocal(booksStore.books);
    await hydrationFetchStarted;
    expect(store.isHydratingExport).toBe(true);
    expect(store.isSyncing).toBe(true);
    await expect(store.syncNow()).rejects.toMatchObject({ code: 'CLOUD_SYNC_IN_PROGRESS' });
    await expect(store.ensureFullLocalDataForExport(booksStore.books)).rejects.toMatchObject({
      code: 'CLOUD_SYNC_IN_PROGRESS',
    });
    expect(changesCallCount).toBe(0);

    releaseHydrationFetch();
    await hydratePromise;
    expect(store.isHydratingExport).toBe(false);
    expect(store.isSyncing).toBe(false);

    // 2. syncNow 进行中：阻止并发导出补齐
    const syncPromise = store.syncNow();
    await syncChangesStarted;
    expect(store.isSyncing).toBe(true);
    await expect(store.ensureFullLocalDataForExport(booksStore.books)).rejects.toMatchObject({
      code: 'CLOUD_SYNC_IN_PROGRESS',
    });

    releaseSyncChanges();
    await syncPromise;
    expect(store.isSyncing).toBe(false);
    expect(store.isHydratingExport).toBe(false);
  });
});
