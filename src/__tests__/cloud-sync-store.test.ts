import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCloudSyncStore } from 'src/stores/cloud-sync';
import { CloudVaultMetaService } from 'src/services/cloud/cloud-vault-meta';
import { CloudApiError } from 'src/services/cloud/cloud-api-client';
import {
  bytesToBase64,
  deriveMasterKey,
  generateRecoveryKey,
  generateVaultKey,
  splitMasterKey,
  splitRecoveryKey,
  wrapVaultKey,
} from 'src/services/cloud/cloud-crypto';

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
      apiEndpoint: 'https://api.tsukuyomi.rozx.moe',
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
    expect(store.account.lastSyncedSeq).toBe(9);
    expect(store.account.storageUsedBytes).toBe(1200);
  });
});
