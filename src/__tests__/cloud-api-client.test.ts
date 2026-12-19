import { describe, expect, it, vi } from 'vitest';
import {
  CloudApiClient,
  CloudApiError,
  type CloudFetchFn,
} from 'src/services/cloud/cloud-api-client';

function jsonResp(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function urlFromInput(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

describe('CloudApiClient', () => {
  it('coalesces concurrent 401 TOKEN_EXPIRED responses into a single refresh call and replays requests', async () => {
    let refreshCount = 0;
    const onRefreshed = vi.fn();

    const mockFetch = vi.fn<CloudFetchFn>((input, init) => {
      const url = urlFromInput(input);
      const headers = new Headers(init?.headers);
      const auth = headers.get('Authorization');

      if (url.endsWith('/v1/auth/refresh')) {
        refreshCount += 1;
        return Promise.resolve(
          jsonResp({
            accessToken: 'fresh-access-token',
            accessTokenExpiresIn: 900,
            refreshToken: 'fresh-refresh-token',
            refreshTokenExpiresAt: Date.now() + 86400_000,
            sessionId: 's-new',
            user: {
              id: 'u1',
              email: 'a@b.c',
              role: 'user',
              planId: 'free',
              quotaBytes: 20_000_000,
              storageUsedBytes: 0,
            },
            vaultCrypto: {
              kdfAlg: 'pbkdf2-sha256',
              kdfParams: { iterations: 600_000 },
              kdfSalt: 'AAAA',
              wrappedVaultKey: 'BBBB',
              keyVersion: 1,
            },
          }),
        );
      }

      if (auth === 'Bearer expired-access-token') {
        return Promise.resolve(
          jsonResp({ error: { code: 'TOKEN_EXPIRED', message: 'Access token has expired' } }, 401),
        );
      }

      if (auth === 'Bearer fresh-access-token') {
        return Promise.resolve(
          jsonResp({
            latestSeq: 4,
            minRetainedSeq: 0,
            resetRequired: false,
            hasMore: false,
            changes: [],
          }),
        );
      }

      return Promise.resolve(
        jsonResp({ error: { code: 'UNAUTHORIZED', message: 'bad auth' } }, 401),
      );
    });

    const client = new CloudApiClient({
      baseUrl: 'https://api.tsukuyomi.rozx.moe',
      accessToken: 'expired-access-token',
      refreshToken: 'old-refresh-token',
      useCookie: false,
      fetchImpl: mockFetch,
      onSessionRefreshed: onRefreshed,
    });

    const [r1, r2] = await Promise.all([client.getChanges(0), client.getChanges(1)]);
    expect(r1.latestSeq).toBe(4);
    expect(r2.latestSeq).toBe(4);
    expect(refreshCount).toBe(1);
    expect(onRefreshed).toHaveBeenCalledTimes(1);
  });

  it('handles 304 Not Modified on getItem, 409 CONFLICT with remote body, and 507 circuit breaker errors', async () => {
    const mockFetch = vi.fn<CloudFetchFn>((input, init) => {
      const url = urlFromInput(input);
      const headers = new Headers(init?.headers);

      if (url.includes('/items/chapter%3Ab1%3Ac1') && init?.method === 'GET') {
        if (headers.get('If-None-Match') === '"v1-abc"') {
          return Promise.resolve(new Response(null, { status: 304 }));
        }
      }

      if (url.includes('/items/chapter%3Ab1%3Ac1') && init?.method === 'PUT') {
        return Promise.resolve(
          jsonResp(
            {
              error: { code: 'CONFLICT', message: 'Version conflict' },
              current: {
                key: 'chapter:b1:c1',
                kind: 'chapter',
                bookId: 'b1',
                itemId: 'c1',
                version: 3,
                seq: 9,
                cipherVersion: 1,
                ciphertextBase64: 'cmVtb3Rl',
                ciphertextSha256: 'abc',
                sizeBytes: 6,
                deleted: false,
                updatedAt: 1000,
              },
            },
            409,
          ),
        );
      }

      if (url.endsWith('/v1/vault/batch')) {
        return Promise.resolve(
          jsonResp(
            { error: { code: 'GLOBAL_STORAGE_LIMIT_REACHED', message: 'Breaker tripped' } },
            507,
          ),
        );
      }

      return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
    });

    const client = new CloudApiClient({
      baseUrl: 'https://api.tsukuyomi.rozx.moe',
      accessToken: 'valid-token',
      fetchImpl: mockFetch,
    });

    const notMod = await client.getItem('chapter:b1:c1', '"v1-abc"');
    expect(notMod).toEqual({ status: 'not_modified' });

    const putRes = await client.putItem('chapter:b1:c1', {
      ciphertextBase64: 'bG9jYWw=',
      cipherVersion: 1,
      expectedVersion: 1,
    });
    expect(putRes.status).toBe('conflict');
    if (putRes.status === 'conflict') {
      expect(putRes.current?.version).toBe(3);
    }

    await expect(
      client.batchOps([
        {
          op: 'put',
          key: 'book:b1',
          ciphertextBase64: 'bG9jYWw=',
          cipherVersion: 1,
          expectedVersion: 0,
        },
      ]),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof CloudApiError &&
        err.code === 'GLOBAL_STORAGE_LIMIT_REACHED' &&
        err.status === 507,
    );
  });

  it('proactively restores a missing access token via single-flight refresh before authenticated requests', async () => {
    let refreshCount = 0;
    const mockFetch = vi.fn<CloudFetchFn>((input, init) => {
      const url = urlFromInput(input);
      const auth = new Headers(init?.headers).get('Authorization');

      if (url.endsWith('/v1/auth/refresh')) {
        refreshCount += 1;
        return Promise.resolve(
          jsonResp({
            accessToken: 'restored-access-token',
            accessTokenExpiresIn: 900,
            refreshToken: 'rotated-refresh-token',
            refreshTokenExpiresAt: Date.now() + 86400_000,
            sessionId: 's-1',
            user: {
              id: 'u1',
              email: 'a@b.c',
              role: 'user',
              planId: 'free',
              quotaBytes: 20_000_000,
              storageUsedBytes: 0,
            },
            vaultCrypto: {
              kdfAlg: 'pbkdf2-sha256',
              kdfParams: { iterations: 600_000 },
              kdfSalt: 'AAAA',
              wrappedVaultKey: 'BBBB',
              keyVersion: 1,
            },
          }),
        );
      }

      if (auth === 'Bearer restored-access-token') {
        return Promise.resolve(
          jsonResp({
            latestSeq: 7,
            minRetainedSeq: 0,
            resetRequired: false,
            hasMore: false,
            changes: [],
          }),
        );
      }

      return Promise.resolve(
        jsonResp({ error: { code: 'UNAUTHORIZED', message: 'missing token' } }, 401),
      );
    });

    const client = new CloudApiClient({
      baseUrl: 'https://api.tsukuyomi.rozx.moe',
      accessToken: null,
      refreshToken: 'persisted-refresh-token',
      useCookie: false,
      fetchImpl: mockFetch,
    });

    const [a, b] = await Promise.all([client.getChanges(0), client.getChanges(1)]);
    expect(a.latestSeq).toBe(7);
    expect(b.latestSeq).toBe(7);
    expect(refreshCount).toBe(1);
  });

  it('fetches public server status including Turnstile config, forwards turnstileToken, and calls clearRemoteVault / deleteAccount', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const mockFetch = vi.fn<CloudFetchFn>((input, init) => {
      const url = urlFromInput(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body });

      if (url.endsWith('/v1/status')) {
        return Promise.resolve(
          jsonResp({
            registrationOpen: true,
            storageWritePaused: false,
            supportedKdfAlgs: ['pbkdf2-sha256', 'argon2id'],
            defaultKdf: { kdfAlg: 'pbkdf2-sha256', kdfParams: { iterations: 600_000 } },
            turnstile: { enabled: true, siteKey: '0x4AAAAAAG2_test' },
          }),
        );
      }
      if (url.endsWith('/v1/auth/otp/send')) {
        return Promise.resolve(
          jsonResp({ sent: true, cooldownSeconds: 60, expiresInSeconds: 600 }),
        );
      }
      if (url.endsWith('/v1/me/vault/clear')) {
        return Promise.resolve(jsonResp({ ok: true, storageUsedBytes: 0 }));
      }
      if (url.endsWith('/v1/me') && method === 'DELETE') {
        return Promise.resolve(jsonResp({ ok: true, deleted: true }));
      }
      return Promise.resolve(jsonResp({}, 404));
    });

    const client = new CloudApiClient({
      baseUrl: 'https://api.tsukuyomi.rozx.moe',
      accessToken: 'acc-1',
      fetchImpl: mockFetch,
    });

    const status = await client.getStatus();
    expect(status.turnstile).toEqual({ enabled: true, siteKey: '0x4AAAAAAG2_test' });

    await client.sendOtp({
      email: 'user@rozx.moe',
      purpose: 'register',
      turnstileToken: 'cf-token-123',
    });
    expect(calls.find((c) => c.url.endsWith('/v1/auth/otp/send'))?.body).toMatchObject({
      email: 'user@rozx.moe',
      turnstileToken: 'cf-token-123',
    });

    const cleared = await client.clearRemoteVault('auth-key-b64');
    expect(cleared.storageUsedBytes).toBe(0);
    expect(calls.find((c) => c.url.endsWith('/v1/me/vault/clear'))?.body).toEqual({
      currentAuthKey: 'auth-key-b64',
    });

    await client.deleteAccount('auth-key-b64');
    expect(calls.find((c) => c.url.endsWith('/v1/me') && c.method === 'DELETE')?.body).toEqual({
      currentAuthKey: 'auth-key-b64',
    });
  });

  it('supports listBookChapters, batchGetItems (including 404 fallback), and multi-conflict batchOps responses', async () => {
    let batchGetSupported = true;
    const mockFetch = vi.fn<CloudFetchFn>((input, init) => {
      const url = urlFromInput(input);
      if (url.endsWith('/v1/vault/books/book-1/chapters')) {
        return Promise.resolve(
          jsonResp({
            bookId: 'book-1',
            chapters: [
              {
                key: 'chapter:book-1:ch-1',
                kind: 'chapter',
                bookId: 'book-1',
                itemId: 'ch-1',
                version: 3,
                seq: 12,
                cipherVersion: 1,
                ciphertextSha256: 'sha-1',
                sizeBytes: 128,
                deleted: false,
                updatedAt: 5000,
              },
            ],
          }),
        );
      }

      if (url.endsWith('/v1/vault/batch-get') && init?.method === 'POST') {
        if (!batchGetSupported) {
          return Promise.resolve(jsonResp({ error: { code: 'NOT_FOUND', message: '404' } }, 404));
        }
        return Promise.resolve(
          jsonResp({
            items: [
              {
                key: 'chapter:book-1:ch-1',
                kind: 'chapter',
                bookId: 'book-1',
                itemId: 'ch-1',
                version: 3,
                seq: 12,
                cipherVersion: 1,
                ciphertextBase64: 'Y2lwaGVy',
                ciphertextSha256: 'sha-1',
                sizeBytes: 128,
                deleted: false,
                updatedAt: 5000,
              },
            ],
            missingKeys: ['chapter:book-1:ch-2'],
            truncatedKeys: ['chapter:book-1:ch-3'],
          }),
        );
      }

      if (url.endsWith('/v1/vault/batch') && init?.method === 'POST') {
        const c0 = {
          index: 0,
          key: 'chapter:book-1:ch-1',
          current: {
            key: 'chapter:book-1:ch-1',
            kind: 'chapter',
            bookId: 'book-1',
            itemId: 'ch-1',
            version: 3,
            seq: 12,
            cipherVersion: 1,
            ciphertextBase64: 'Y2lwaGVy',
            ciphertextSha256: 'sha-1',
            sizeBytes: 128,
            deleted: false,
            updatedAt: 5000,
          },
        };
        const c1 = {
          index: 1,
          key: 'chapter:book-1:ch-2',
          current: null,
        };
        return Promise.resolve(
          jsonResp(
            {
              error: { code: 'CONFLICT', message: 'Batch aborted due to version conflict' },
              latestSeq: 12,
              conflict: c0,
              conflicts: [c0, c1],
            },
            409,
          ),
        );
      }

      return Promise.resolve(jsonResp({}, 404));
    });

    const client = new CloudApiClient({
      baseUrl: 'https://api.tsukuyomi.rozx.moe',
      accessToken: 'acc-batch',
      fetchImpl: mockFetch,
    });

    const chapters = await client.listBookChapters('book-1');
    expect(chapters).toHaveLength(1);
    expect(chapters[0]?.key).toBe('chapter:book-1:ch-1');

    const batchGetOk = await client.batchGetItems([
      'chapter:book-1:ch-1',
      'chapter:book-1:ch-2',
      'chapter:book-1:ch-3',
    ]);
    expect(batchGetOk).toEqual({
      supported: true,
      items: [expect.objectContaining({ key: 'chapter:book-1:ch-1', version: 3 })],
      missingKeys: ['chapter:book-1:ch-2'],
      truncatedKeys: ['chapter:book-1:ch-3'],
    });

    batchGetSupported = false;
    const batchGetUnsupported = await client.batchGetItems(['chapter:book-1:ch-1']);
    expect(batchGetUnsupported).toEqual({ supported: false });

    const batchRes = await client.batchOps([
      {
        op: 'put',
        key: 'chapter:book-1:ch-1',
        ciphertextBase64: 'bG9jYWw=',
        cipherVersion: 1,
        expectedVersion: 0,
      },
      {
        op: 'put',
        key: 'chapter:book-1:ch-2',
        ciphertextBase64: 'bG9jYWw=',
        cipherVersion: 1,
        expectedVersion: 2,
      },
    ]);
    expect(batchRes.status).toBe('conflict');
    if (batchRes.status === 'conflict') {
      expect(batchRes.conflicts).toHaveLength(2);
      expect(batchRes.conflicts?.map((c) => c.key)).toEqual([
        'chapter:book-1:ch-1',
        'chapter:book-1:ch-2',
      ]);
      expect(batchRes.conflict?.key).toBe('chapter:book-1:ch-1');
    }
  });
});
