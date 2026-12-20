import { describe, expect, it, vi } from 'vitest';
import {
  CloudApiClient,
  CloudApiError,
  DEFAULT_ACCESS_TOKEN_REFRESH_BUFFER_MS,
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

  it('proactively refreshes expiring access tokens via single-flight before sending business requests (zero 401s)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const baseTime = 1_700_000_000_000;
    vi.setSystemTime(baseTime);
    try {
      const requestLog: Array<{ url: string; auth: string | null }> = [];
      let refreshCount = 0;
      const onRefreshed = vi.fn();

      const mockFetch = vi.fn<CloudFetchFn>((input, init) => {
        const url = urlFromInput(input);
        const auth = new Headers(init?.headers).get('Authorization');
        requestLog.push({ url, auth });

        if (url.endsWith('/v1/auth/refresh')) {
          refreshCount += 1;
          return Promise.resolve(
            jsonResp({
              accessToken: `fresh-token-${refreshCount}`,
              accessTokenExpiresIn: 900,
              refreshToken: `rotated-rt-${refreshCount}`,
              refreshTokenExpiresAt: Date.now() + 86400_000,
              sessionId: `s-${refreshCount}`,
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

        if (auth === 'Bearer near-expiry-token') {
          return Promise.resolve(
            jsonResp(
              {
                error: {
                  code: 'TOKEN_EXPIRED',
                  message: 'should not hit business with stale token',
                },
              },
              401,
            ),
          );
        }

        return Promise.resolve(
          jsonResp({
            latestSeq: 10,
            minRetainedSeq: 0,
            resetRequired: false,
            hasMore: false,
            changes: [],
          }),
        );
      });

      const client = new CloudApiClient({
        baseUrl: 'https://api.tsukuyomi.rozx.moe',
        accessToken: 'near-expiry-token',
        accessTokenExpiresAt: baseTime + 30_000, // 仅剩 30s，落入默认 60s 预刷新窗口
        refreshToken: 'rt-0',
        useCookie: false,
        fetchImpl: mockFetch,
        onSessionRefreshed: onRefreshed,
      });

      const [r1, r2] = await Promise.all([client.getChanges(0), client.getChanges(1)]);
      expect(r1.latestSeq).toBe(10);
      expect(r2.latestSeq).toBe(10);
      expect(refreshCount).toBe(1);
      expect(onRefreshed).toHaveBeenCalledTimes(1);
      // 首次请求必须是 /v1/auth/refresh，业务接口全程 0 次携带过期 token
      expect(requestLog[0]?.url.endsWith('/v1/auth/refresh')).toBe(true);
      expect(requestLog.filter((r) => r.url.includes('/v1/vault/changes'))).toEqual([
        {
          url: 'https://api.tsukuyomi.rozx.moe/v1/vault/changes?since=0&limit=500',
          auth: 'Bearer fresh-token-1',
        },
        {
          url: 'https://api.tsukuyomi.rozx.moe/v1/vault/changes?since=1&limit=500',
          auth: 'Bearer fresh-token-1',
        },
      ]);

      // 推进 10 分钟（距 900s 过期还剩 5 分钟），不触发预刷新
      vi.setSystemTime(baseTime + 10 * 60_000);
      await client.getChanges(2);
      expect(refreshCount).toBe(1);

      // 推进到 14 分 05 秒（剩 55s，再次进入 60s 预刷新窗口），触发第二次静默预刷新
      vi.setSystemTime(baseTime + 14 * 60_000 + 5_000);
      await client.getChanges(3);
      expect(refreshCount).toBe(2);
      expect(requestLog.at(-1)?.auth).toBe('Bearer fresh-token-2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to parsing JWT exp/iat claims when accessTokenExpiresAt is omitted and leaves opaque tokens untouched', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const baseTime = 1_700_000_000_000;
    vi.setSystemTime(baseTime);
    try {
      const encodeBase64Url = (obj: Record<string, unknown>) =>
        btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const iatSec = Math.floor(baseTime / 1000);
      const jwtToken = `${encodeBase64Url({ alg: 'HS256', typ: 'JWT' })}.${encodeBase64Url({
        sub: 'u1',
        iat: iatSec,
        exp: iatSec + 900,
      })}.sig`;

      let refreshCount = 0;
      const seenAuth: Array<string | null> = [];
      const mockFetch = vi.fn<CloudFetchFn>((input, init) => {
        const url = urlFromInput(input);
        const auth = new Headers(init?.headers).get('Authorization');
        if (url.endsWith('/v1/auth/refresh')) {
          refreshCount += 1;
          return Promise.resolve(
            jsonResp({
              accessToken: 'refreshed-from-jwt',
              accessTokenExpiresIn: 900,
              refreshToken: 'rt-next',
              refreshTokenExpiresAt: Date.now() + 86400_000,
              sessionId: 's-jwt',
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
        seenAuth.push(auth);
        return Promise.resolve(
          jsonResp({
            latestSeq: 1,
            minRetainedSeq: 0,
            resetRequired: false,
            hasMore: false,
            changes: [],
          }),
        );
      });

      const jwtClient = new CloudApiClient({
        baseUrl: 'https://api.tsukuyomi.rozx.moe',
        accessToken: jwtToken,
        refreshToken: 'rt-jwt',
        fetchImpl: mockFetch,
      });

      // 13 分钟时还剩 120s，不刷新
      vi.setSystemTime(baseTime + 13 * 60_000);
      await jwtClient.getChanges(0);
      expect(refreshCount).toBe(0);
      expect(seenAuth.at(-1)).toBe(`Bearer ${jwtToken}`);

      // 14 分 10 秒时仅剩 50s，通过解析 JWT exp 触发预刷新
      vi.setSystemTime(baseTime + 14 * 60_000 + 10_000);
      await jwtClient.getChanges(1);
      expect(refreshCount).toBe(1);
      expect(seenAuth.at(-1)).toBe('Bearer refreshed-from-jwt');

      // 非 JWT 不透明字符串不误判过期，不触发预刷新
      const opaqueClient = new CloudApiClient({
        baseUrl: 'https://api.tsukuyomi.rozx.moe',
        accessToken: 'opaque-non-jwt-token',
        refreshToken: 'rt-opaque',
        fetchImpl: mockFetch,
      });
      await opaqueClient.getChanges(2);
      expect(refreshCount).toBe(1);
      expect(seenAuth.at(-1)).toBe('Bearer opaque-non-jwt-token');
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps proactive refresh buffer to half of token TTL so short-lived tokens do not loop', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const baseTime = 1_700_000_000_000;
    vi.setSystemTime(baseTime);
    try {
      let refreshCount = 0;
      const mockFetch = vi.fn<CloudFetchFn>((input) => {
        const url = urlFromInput(input);
        if (url.endsWith('/v1/auth/refresh')) {
          refreshCount += 1;
          return Promise.resolve(
            jsonResp({
              accessToken: `short-tok-${refreshCount}`,
              accessTokenExpiresIn: 30, // 30s < 默认 60s 缓冲，半衰期上限应为 15s
              refreshToken: `rt-${refreshCount}`,
              refreshTokenExpiresAt: Date.now() + 86400_000,
              sessionId: 's-short',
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
        return Promise.resolve(
          jsonResp({
            latestSeq: 1,
            minRetainedSeq: 0,
            resetRequired: false,
            hasMore: false,
            changes: [],
          }),
        );
      });

      const client = new CloudApiClient({
        baseUrl: 'https://api.tsukuyomi.rozx.moe',
        accessToken: null,
        refreshToken: 'rt-0',
        fetchImpl: mockFetch,
      });

      // 首次请求缺失 token -> 刷新 1 次获得 30s TTL
      await client.getChanges(0);
      expect(refreshCount).toBe(1);

      // 刚刷完后 10s 内不应死循环再刷
      vi.setSystemTime(baseTime + 10_000);
      await client.getChanges(1);
      expect(refreshCount).toBe(1);

      // 超过 15s 半衰期后，再次请求才预刷新
      vi.setSystemTime(baseTime + 16_000);
      await client.getChanges(2);
      expect(refreshCount).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips proactive refresh when no refreshToken and useCookie is false', async () => {
    const now = Date.now();
    const calledUrls: string[] = [];
    const mockFetch = vi.fn<CloudFetchFn>((input) => {
      const url = urlFromInput(input);
      calledUrls.push(url);
      return Promise.resolve(
        jsonResp({
          latestSeq: 2,
          minRetainedSeq: 0,
          resetRequired: false,
          hasMore: false,
          changes: [],
        }),
      );
    });

    const client = new CloudApiClient({
      baseUrl: 'https://api.tsukuyomi.rozx.moe',
      accessToken: 'soon-expiring-no-rt',
      accessTokenExpiresAt: now + 5_000,
      refreshToken: null,
      useCookie: false,
      fetchImpl: mockFetch,
    });

    const res = await client.getChanges(0);
    expect(res.latestSeq).toBe(2);
    expect(calledUrls.some((u) => u.endsWith('/v1/auth/refresh'))).toBe(false);
  });

  it('preserves session and falls back to still-valid token on transient refresh errors, but invalidates on 401/403', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const baseTime = 1_700_000_000_000;
    vi.setSystemTime(baseTime);
    try {
      // Case 1: 临期（剩 30s）但刷新遇 503 -> 不清空会话，继续用仍有效的 accessToken 成功请求
      let businessCalls = 0;
      const onInvalidatedTransient = vi.fn();
      const clientTransient = new CloudApiClient({
        baseUrl: 'https://api.tsukuyomi.rozx.moe',
        accessToken: 'still-valid-30s',
        accessTokenExpiresAt: baseTime + 30_000,
        refreshToken: 'rt-1',
        onAuthInvalidated: onInvalidatedTransient,
        fetchImpl: vi.fn<CloudFetchFn>((input, init) => {
          const url = urlFromInput(input);
          if (url.endsWith('/v1/auth/refresh')) {
            return Promise.resolve(
              jsonResp({ error: { code: 'SERVICE_UNAVAILABLE', message: 'maintenance' } }, 503),
            );
          }
          businessCalls += 1;
          expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer still-valid-30s');
          return Promise.resolve(
            jsonResp({
              latestSeq: 5,
              minRetainedSeq: 0,
              resetRequired: false,
              hasMore: false,
              changes: [],
            }),
          );
        }),
      });

      const okRes = await clientTransient.getChanges(0);
      expect(okRes.latestSeq).toBe(5);
      expect(businessCalls).toBe(1);
      expect(onInvalidatedTransient).not.toHaveBeenCalled();

      // Case 2: 已彻底过期（baseTime - 1s）且刷新遇 503 -> 不清空会话，但抛出 503 且不打业务接口
      let expiredBusinessCalls = 0;
      const onInvalidatedExpired503 = vi.fn();
      const clientExpired503 = new CloudApiClient({
        baseUrl: 'https://api.tsukuyomi.rozx.moe',
        accessToken: 'already-expired',
        accessTokenExpiresAt: baseTime - 1_000,
        refreshToken: 'rt-2',
        onAuthInvalidated: onInvalidatedExpired503,
        fetchImpl: vi.fn<CloudFetchFn>((input) => {
          const url = urlFromInput(input);
          if (url.endsWith('/v1/auth/refresh')) {
            return Promise.resolve(
              jsonResp({ error: { code: 'SERVICE_UNAVAILABLE', message: 'backend down' } }, 503),
            );
          }
          expiredBusinessCalls += 1;
          return Promise.resolve(jsonResp({}, 200));
        }),
      });

      await expect(clientExpired503.getChanges(0)).rejects.toSatisfy(
        (err: unknown) => err instanceof CloudApiError && err.status === 503,
      );
      expect(onInvalidatedExpired503).not.toHaveBeenCalled();
      expect(expiredBusinessCalls).toBe(0);

      // Case 3: 临期（剩 30s）刷新遇 401 TOKEN_REUSE_DETECTED -> 立即触发会话失效且不打业务接口
      let revokedBusinessCalls = 0;
      const onInvalidated401 = vi.fn();
      const clientRevoked = new CloudApiClient({
        baseUrl: 'https://api.tsukuyomi.rozx.moe',
        accessToken: 'still-valid-but-revoked-family',
        accessTokenExpiresAt: baseTime + 30_000,
        refreshToken: 'rt-reused',
        onAuthInvalidated: onInvalidated401,
        fetchImpl: vi.fn<CloudFetchFn>((input) => {
          const url = urlFromInput(input);
          if (url.endsWith('/v1/auth/refresh')) {
            return Promise.resolve(
              jsonResp({ error: { code: 'TOKEN_REUSE_DETECTED', message: 'revoked' } }, 401),
            );
          }
          revokedBusinessCalls += 1;
          return Promise.resolve(jsonResp({}, 200));
        }),
      });

      await expect(clientRevoked.getChanges(0)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof CloudApiError && err.status === 401 && err.code === 'TOKEN_REUSE_DETECTED',
      );
      expect(onInvalidated401).toHaveBeenCalledTimes(1);
      expect(revokedBusinessCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reuses an already-refreshed token when a staggered in-flight request receives 401 TOKEN_EXPIRED', async () => {
    let refreshCount = 0;
    let releaseSecondInitial401: (() => void) | null = null;
    const second401Gate = new Promise<void>((resolve) => {
      releaseSecondInitial401 = resolve;
    });
    let initial401Count = 0;

    const mockFetch = vi.fn<CloudFetchFn>(async (input, init) => {
      const url = urlFromInput(input);
      const auth = new Headers(init?.headers).get('Authorization');

      if (url.endsWith('/v1/auth/refresh')) {
        refreshCount += 1;
        return jsonResp({
          accessToken: `fresh-${refreshCount}`,
          accessTokenExpiresIn: 900,
          refreshToken: `rt-${refreshCount}`,
          refreshTokenExpiresAt: Date.now() + 86400_000,
          sessionId: `s-${refreshCount}`,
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
        });
      }

      if (auth === 'Bearer stale-opaque') {
        initial401Count += 1;
        if (initial401Count === 2) {
          await second401Gate;
        }
        return jsonResp({ error: { code: 'TOKEN_EXPIRED', message: 'expired' } }, 401);
      }

      if (auth === 'Bearer fresh-1') {
        return jsonResp({
          latestSeq: 8,
          minRetainedSeq: 0,
          resetRequired: false,
          hasMore: false,
          changes: [],
        });
      }

      return jsonResp({ error: { code: 'UNAUTHORIZED', message: 'unexpected token' } }, 401);
    });

    const client = new CloudApiClient({
      baseUrl: 'https://api.tsukuyomi.rozx.moe',
      accessToken: 'stale-opaque',
      refreshToken: 'rt-0',
      fetchImpl: mockFetch,
    });

    const p1 = client.getChanges(0);
    const p2 = client.getChanges(1);
    // 等第一个请求完成 401 -> refresh -> replay 后，再放行第二个请求的迟到 401
    const r1 = await p1;
    expect(r1.latestSeq).toBe(8);
    expect(refreshCount).toBe(1);

    releaseSecondInitial401!();
    const r2 = await p2;
    expect(r2.latestSeq).toBe(8);
    // 第二个请求应直接复用 fresh-1 重放，绝不再调用第二次 /v1/auth/refresh
    expect(refreshCount).toBe(1);
  });

  it('updates internal accessToken and expiry after changePassword', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const baseTime = 1_700_000_000_000;
    vi.setSystemTime(baseTime);
    try {
      let refreshCount = 0;
      const meAuthHeaders: Array<string | null> = [];
      const mockFetch = vi.fn<CloudFetchFn>((input, init) => {
        const url = urlFromInput(input);
        const auth = new Headers(init?.headers).get('Authorization');

        if (url.endsWith('/v1/auth/password/change')) {
          return Promise.resolve(
            jsonResp({
              keyVersion: 2,
              accessToken: 'pwd-changed-tok',
              accessTokenExpiresIn: 900,
            }),
          );
        }
        if (url.endsWith('/v1/auth/refresh')) {
          refreshCount += 1;
          return Promise.resolve(
            jsonResp({
              accessToken: 'after-pwd-refresh-tok',
              accessTokenExpiresIn: 900,
              refreshToken: 'rt-new',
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
                keyVersion: 2,
              },
            }),
          );
        }
        if (url.endsWith('/v1/me')) {
          meAuthHeaders.push(auth);
          return Promise.resolve(
            jsonResp({
              user: { id: 'u1', email: 'a@b.c', role: 'user', status: 'active' },
              plan: { id: 'free', name: 'Free', quotaBytes: 20_000_000 },
              storage: { usedBytes: 0, driver: 'durable-object' },
              system: { storageWritePaused: false },
            }),
          );
        }
        return Promise.resolve(jsonResp({}, 404));
      });

      const client = new CloudApiClient({
        baseUrl: 'https://api.tsukuyomi.rozx.moe',
        accessToken: 'initial-tok',
        accessTokenExpiresAt: baseTime + 600_000,
        refreshToken: 'rt-0',
        fetchImpl: mockFetch,
      });

      await client.changePassword({
        currentAuthKey: 'old',
        kdfAlg: 'pbkdf2-sha256',
        kdfParams: { iterations: 600_000 },
        newKdfSalt: 'salt',
        newAuthKey: 'new',
        newWrappedVaultKey: 'wrap',
      });

      // 改密后 10 分钟内复用新签发的 pwd-changed-tok（不会用旧 initial-tok 或过早刷新）
      vi.setSystemTime(baseTime + 10 * 60_000);
      await client.getMe();
      expect(refreshCount).toBe(0);
      expect(meAuthHeaders.at(-1)).toBe('Bearer pwd-changed-tok');

      // 改密后 14 分 10 秒进入预刷新窗口，自动刷新
      vi.setSystemTime(baseTime + 14 * 60_000 + 10_000);
      await client.getMe();
      expect(refreshCount).toBe(1);
      expect(meAuthHeaders.at(-1)).toBe('Bearer after-pwd-refresh-tok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('omits expiring Bearer and skips refresh on single-device logout, but proactively refreshes for logout(all: true)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const baseTime = 1_700_000_000_000;
    vi.setSystemTime(baseTime);
    try {
      // Case 1: 单设备登出 + 临期 token + 有 refreshToken -> 不刷新、不附带 Authorization
      let singleRefreshCalls = 0;
      let singleLogoutAuth: string | null = 'unset';
      const singleClient = new CloudApiClient({
        baseUrl: 'https://api.tsukuyomi.rozx.moe',
        accessToken: 'expiring-tok',
        accessTokenExpiresAt: baseTime + 10_000,
        refreshToken: 'rt-single',
        fetchImpl: vi.fn<CloudFetchFn>((input, init) => {
          const url = urlFromInput(input);
          if (url.endsWith('/v1/auth/refresh')) {
            singleRefreshCalls += 1;
            return Promise.resolve(jsonResp({}, 500));
          }
          if (url.endsWith('/v1/auth/logout')) {
            singleLogoutAuth = new Headers(init?.headers).get('Authorization');
            return Promise.resolve(jsonResp({ ok: true }));
          }
          return Promise.resolve(jsonResp({}, 404));
        }),
      });

      await singleClient.logout({ refreshToken: 'rt-single', all: false });
      expect(singleRefreshCalls).toBe(0);
      expect(singleLogoutAuth).toBeNull();

      // Case 2: 全设备登出 (all: true) + 缺失/临期 token -> 先预刷新拿到有效 Bearer 再登出
      let allRefreshCalls = 0;
      let allLogoutAuth: string | null = null;
      const allClient = new CloudApiClient({
        baseUrl: 'https://api.tsukuyomi.rozx.moe',
        accessToken: null,
        refreshToken: 'rt-all',
        fetchImpl: vi.fn<CloudFetchFn>((input, init) => {
          const url = urlFromInput(input);
          if (url.endsWith('/v1/auth/refresh')) {
            allRefreshCalls += 1;
            return Promise.resolve(
              jsonResp({
                accessToken: 'fresh-for-logout-all',
                accessTokenExpiresIn: 900,
                refreshToken: 'rt-all-rotated',
                refreshTokenExpiresAt: Date.now() + 86400_000,
                sessionId: 's-all',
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
          if (url.endsWith('/v1/auth/logout')) {
            allLogoutAuth = new Headers(init?.headers).get('Authorization');
            return Promise.resolve(jsonResp({ ok: true }));
          }
          return Promise.resolve(jsonResp({}, 404));
        }),
      });

      await allClient.logout({ refreshToken: 'rt-all', all: true });
      expect(allRefreshCalls).toBe(1);
      expect(allLogoutAuth).toBe('Bearer fresh-for-logout-all');

      // Case 3: 单设备登出 + 仍在有效期内的未临期 token -> 附带有效 Bearer 且不刷新
      let freshSingleRefreshCalls = 0;
      let freshSingleLogoutAuth: string | null = null;
      const freshSingleClient = new CloudApiClient({
        baseUrl: 'https://api.tsukuyomi.rozx.moe',
        accessToken: 'fresh-tok',
        accessTokenExpiresAt: baseTime + 500_000,
        refreshToken: 'rt-fresh',
        fetchImpl: vi.fn<CloudFetchFn>((input, init) => {
          const url = urlFromInput(input);
          if (url.endsWith('/v1/auth/refresh')) {
            freshSingleRefreshCalls += 1;
          }
          if (url.endsWith('/v1/auth/logout')) {
            freshSingleLogoutAuth = new Headers(init?.headers).get('Authorization');
            return Promise.resolve(jsonResp({ ok: true }));
          }
          return Promise.resolve(jsonResp({}, 404));
        }),
      });
      await freshSingleClient.logout({ refreshToken: 'rt-fresh', all: false });
      expect(freshSingleRefreshCalls).toBe(0);
      expect(freshSingleLogoutAuth).toBe('Bearer fresh-tok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('respects custom refreshBufferMs, supports cookie-mode proactive refresh, falls back on network errors, and invalidates on 403', async () => {
    expect(DEFAULT_ACCESS_TOKEN_REFRESH_BUFFER_MS).toBe(60_000);
    vi.useFakeTimers({ toFake: ['Date'] });
    const baseTime = 1_700_000_000_000;
    vi.setSystemTime(baseTime);
    try {
      // 1. Cookie 模式 + 自定义 120s 缓冲窗口
      let cookieRefreshCount = 0;
      let lastCookieCredentials: RequestCredentials | undefined;
      const cookieClient = new CloudApiClient({
        baseUrl: 'https://api.tsukuyomi.rozx.moe',
        accessToken: 'cookie-expiring-90s',
        accessTokenExpiresAt: baseTime + 90_000,
        refreshBufferMs: 120_000,
        refreshToken: null,
        useCookie: true,
        fetchImpl: vi.fn<CloudFetchFn>((input, init) => {
          const url = urlFromInput(input);
          if (url.endsWith('/v1/auth/refresh')) {
            cookieRefreshCount += 1;
            lastCookieCredentials = init?.credentials;
            return Promise.resolve(
              jsonResp({
                accessToken: 'cookie-fresh-tok',
                accessTokenExpiresIn: 900,
                refreshTokenExpiresAt: Date.now() + 86400_000,
                sessionId: 's-cookie',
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
          expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer cookie-fresh-tok');
          return Promise.resolve(
            jsonResp({
              latestSeq: 3,
              minRetainedSeq: 0,
              resetRequired: false,
              hasMore: false,
              changes: [],
            }),
          );
        }),
      });
      await cookieClient.getChanges(0);
      expect(cookieRefreshCount).toBe(1);
      expect(lastCookieCredentials).toBe('include');

      // 2. 临期刷新遇网络异常（非 CloudApiError）且令牌尚未过期 -> 不清空会话、回退使用当前令牌
      const onNetInvalidated = vi.fn();
      const netFallbackClient = new CloudApiClient({
        baseUrl: 'https://api.tsukuyomi.rozx.moe',
        accessToken: 'still-valid-net-err',
        accessTokenExpiresAt: baseTime + 20_000,
        refreshToken: 'rt-net',
        onAuthInvalidated: onNetInvalidated,
        fetchImpl: vi.fn<CloudFetchFn>((input, init) => {
          const url = urlFromInput(input);
          if (url.endsWith('/v1/auth/refresh')) {
            return Promise.reject(new TypeError('Failed to fetch'));
          }
          expect(new Headers(init?.headers).get('Authorization')).toBe(
            'Bearer still-valid-net-err',
          );
          return Promise.resolve(
            jsonResp({
              latestSeq: 6,
              minRetainedSeq: 0,
              resetRequired: false,
              hasMore: false,
              changes: [],
            }),
          );
        }),
      });
      const netRes = await netFallbackClient.getChanges(0);
      expect(netRes.latestSeq).toBe(6);
      expect(onNetInvalidated).not.toHaveBeenCalled();

      // 3. 临期刷新遇 403 FORBIDDEN -> 视为终端鉴权错误，触发 onAuthInvalidated 且不发业务请求
      const on403Invalidated = vi.fn();
      let forbiddenBusinessCalls = 0;
      const forbiddenClient = new CloudApiClient({
        baseUrl: 'https://api.tsukuyomi.rozx.moe',
        accessToken: 'still-valid-disabled-acct',
        accessTokenExpiresAt: baseTime + 20_000,
        refreshToken: 'rt-403',
        onAuthInvalidated: on403Invalidated,
        fetchImpl: vi.fn<CloudFetchFn>((input) => {
          const url = urlFromInput(input);
          if (url.endsWith('/v1/auth/refresh')) {
            return Promise.resolve(
              jsonResp({ error: { code: 'FORBIDDEN', message: 'Account is not active' } }, 403),
            );
          }
          forbiddenBusinessCalls += 1;
          return Promise.resolve(jsonResp({}, 200));
        }),
      });
      await expect(forbiddenClient.getChanges(0)).rejects.toSatisfy(
        (err: unknown) => err instanceof CloudApiError && err.status === 403,
      );
      expect(on403Invalidated).toHaveBeenCalledTimes(1);
      expect(forbiddenBusinessCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
