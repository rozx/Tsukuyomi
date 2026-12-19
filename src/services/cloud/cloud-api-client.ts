import type { AppLocale } from 'src/models/locale';
import type {
  CloudAccountOverview,
  CloudAuthSessionResponse,
  CloudBatchConflict,
  CloudBatchGetResponse,
  CloudBatchOperation,
  CloudBatchResponse,
  CloudBootstrapResponse,
  CloudChangesResponse,
  CloudConflictErrorBody,
  CloudKdfAlg,
  CloudKdfDescriptor,
  CloudKdfParams,
  CloudOtpPurpose,
  CloudPlatform,
  CloudServerStatusResponse,
  CloudSessionInfo,
  CloudVaultItemMeta,
  CloudVaultItemRecord,
} from 'src/models/cloud-sync';

export type CloudFetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export class CloudApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown> | undefined;
  readonly requestId?: string | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
    requestId?: string,
  ) {
    super(message);
    this.name = 'CloudApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.requestId = requestId;
  }
}

export interface CloudApiClientOptions {
  baseUrl: string;
  accessToken?: string | null;
  refreshToken?: string | null;
  useCookie?: boolean;
  signal?: AbortSignal;
  fetchImpl?: CloudFetchFn;
  onSessionRefreshed?: (session: CloudAuthSessionResponse) => void | Promise<void>;
  onAuthInvalidated?: (error: CloudApiError) => void | Promise<void>;
}

export type CloudGetItemResult =
  | { status: 'ok'; item: CloudVaultItemRecord; etag?: string }
  | { status: 'not_modified' }
  | { status: 'not_found' };

export type CloudPutItemResult =
  | { status: 'ok'; item: CloudVaultItemMeta; etag?: string; storageUsedBytes: number }
  | { status: 'conflict'; current: CloudVaultItemRecord | null; item?: CloudVaultItemMeta };

export type CloudBatchGetClientResult =
  ({ supported: true } & CloudBatchGetResponse) | { supported: false };

export type CloudBatchClientResult =
  | ({ status: 'ok' } & CloudBatchResponse)
  | {
      status: 'conflict';
      latestSeq: number;
      conflict?: CloudBatchConflict;
      conflicts?: CloudBatchConflict[];
    };

type CloudFetchInit = RequestInit & { auth?: boolean; allowStatuses?: number[] };

export class CloudApiClient {
  private readonly baseUrl: string;
  private accessToken: string | null;
  private refreshToken: string | null;
  private readonly useCookie: boolean;
  private readonly signal: AbortSignal | undefined;
  private readonly fetchImpl: CloudFetchFn;
  private readonly onSessionRefreshed?:
    ((session: CloudAuthSessionResponse) => void | Promise<void>) | undefined;
  private readonly onAuthInvalidated?: ((error: CloudApiError) => void | Promise<void>) | undefined;
  private activeRefreshPromise: Promise<CloudAuthSessionResponse> | null = null;

  constructor(options: CloudApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.accessToken = options.accessToken ?? null;
    this.refreshToken = options.refreshToken ?? null;
    this.useCookie = options.useCookie ?? false;
    this.signal = options.signal;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.onSessionRefreshed = options.onSessionRefreshed;
    this.onAuthInvalidated = options.onAuthInvalidated;
  }

  private async parseError(resp: Response): Promise<CloudApiError> {
    const headerRequestId = resp.headers.get('X-Request-Id') ?? undefined;
    try {
      const data = (await resp.json()) as {
        error?: { code?: string; message?: string; details?: Record<string, unknown> };
        requestId?: string;
      };
      if (data?.error?.code && data.error.message) {
        return new CloudApiError(
          resp.status,
          data.error.code,
          data.error.message,
          data.error.details,
          typeof data.requestId === 'string' ? data.requestId : headerRequestId,
        );
      }
    } catch {
      // 忽略非 JSON 错误体
    }
    return new CloudApiError(
      resp.status,
      'HTTP_ERROR',
      `Cloud API request failed (${resp.status})`,
      undefined,
      headerRequestId,
    );
  }

  private buildRequestHeaders(init: CloudFetchInit): Headers {
    const headers = new Headers(init.headers);
    if (typeof init.body === 'string' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (init.auth && this.accessToken) {
      headers.set('Authorization', `Bearer ${this.accessToken}`);
    }
    return headers;
  }

  private canAutoRefresh(err: CloudApiError, init: CloudFetchInit, isRetry: boolean): boolean {
    return (
      !this.signal?.aborted &&
      Boolean(init.auth) &&
      !isRetry &&
      err.status === 401 &&
      err.code === 'TOKEN_EXPIRED' &&
      Boolean(this.refreshToken || this.useCookie)
    );
  }

  private isSessionRevokedError(err: CloudApiError, init: CloudFetchInit): boolean {
    return (
      !this.signal?.aborted &&
      Boolean(init.auth) &&
      err.status === 401 &&
      (err.code === 'TOKEN_REVOKED' || err.code === 'TOKEN_REUSE_DETECTED')
    );
  }

  private async refreshOrInvalidate(): Promise<void> {
    try {
      await this.refreshSessionSingleFlight();
    } catch (refreshErr) {
      if (!this.signal?.aborted && refreshErr instanceof CloudApiError && this.onAuthInvalidated) {
        await this.onAuthInvalidated(refreshErr);
      }
      throw refreshErr;
    }
  }

  private async doFetch(
    path: string,
    init: CloudFetchInit = {},
    isRetry = false,
  ): Promise<Response> {
    if (
      !this.signal?.aborted &&
      init.auth &&
      !isRetry &&
      !this.accessToken &&
      (this.refreshToken || this.useCookie)
    ) {
      await this.refreshOrInvalidate();
    }

    const effectiveSignal = init.signal ?? this.signal;
    const resp = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: this.buildRequestHeaders(init),
      ...(effectiveSignal ? { signal: effectiveSignal } : {}),
      ...(this.useCookie ? { credentials: 'include' as const } : {}),
    });

    if (resp.ok || init.allowStatuses?.includes(resp.status)) {
      return resp;
    }

    const err = await this.parseError(resp);

    // 单飞自动刷新：并发请求同时遇到 TOKEN_EXPIRED 时仅发起一次 /v1/auth/refresh
    if (this.canAutoRefresh(err, init, isRetry)) {
      await this.refreshOrInvalidate();
      return this.doFetch(path, init, true);
    }

    if (this.isSessionRevokedError(err, init) && this.onAuthInvalidated) {
      await this.onAuthInvalidated(err);
    }

    throw err;
  }

  private async refreshSessionSingleFlight(): Promise<CloudAuthSessionResponse> {
    if (this.activeRefreshPromise) {
      return this.activeRefreshPromise;
    }
    this.activeRefreshPromise = (async () => {
      const session = await this.refresh({
        ...(this.refreshToken ? { refreshToken: this.refreshToken } : {}),
        useCookie: this.useCookie,
      });
      this.accessToken = session.accessToken;
      if (session.refreshToken) {
        this.refreshToken = session.refreshToken;
      }
      if (this.onSessionRefreshed) {
        await this.onSessionRefreshed(session);
      }
      return session;
    })().finally(() => {
      this.activeRefreshPromise = null;
    });
    return this.activeRefreshPromise;
  }

  // ---------- 公开与认证接口 ----------

  async getStatus(): Promise<CloudServerStatusResponse> {
    const resp = await this.doFetch('/v1/status', { method: 'GET' });
    return (await resp.json()) as CloudServerStatusResponse;
  }

  async sendOtp(params: {
    email: string;
    purpose: CloudOtpPurpose;
    locale?: AppLocale;
    turnstileToken?: string;
  }): Promise<{ sent: true; cooldownSeconds: number; expiresInSeconds: number }> {
    const resp = await this.doFetch('/v1/auth/otp/send', {
      method: 'POST',
      body: JSON.stringify(params),
    });
    return (await resp.json()) as { sent: true; cooldownSeconds: number; expiresInSeconds: number };
  }

  async getKdfParams(email: string): Promise<CloudKdfDescriptor> {
    const resp = await this.doFetch('/v1/auth/kdf-params', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
    return (await resp.json()) as CloudKdfDescriptor;
  }

  async register(payload: {
    email: string;
    otpCode: string;
    kdfAlg: CloudKdfAlg;
    kdfParams: CloudKdfParams;
    kdfSalt: string;
    authKey: string;
    wrappedVaultKey: string;
    recoveryAuthKey: string;
    recoveryWrappedVaultKey: string;
    turnstileToken?: string;
    deviceName?: string;
    platform: CloudPlatform;
    useCookie?: boolean;
  }): Promise<CloudAuthSessionResponse> {
    const resp = await this.doFetch('/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return (await resp.json()) as CloudAuthSessionResponse;
  }

  async login(payload: {
    email: string;
    authKey: string;
    turnstileToken?: string;
    deviceName?: string;
    platform: CloudPlatform;
    useCookie?: boolean;
  }): Promise<CloudAuthSessionResponse> {
    const resp = await this.doFetch('/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return (await resp.json()) as CloudAuthSessionResponse;
  }

  async refresh(payload: {
    refreshToken?: string;
    useCookie?: boolean;
  }): Promise<CloudAuthSessionResponse> {
    const resp = await this.doFetch('/v1/auth/refresh', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return (await resp.json()) as CloudAuthSessionResponse;
  }

  async logout(payload: { refreshToken?: string; all?: boolean } = {}): Promise<void> {
    await this.doFetch('/v1/auth/logout', {
      method: 'POST',
      auth: Boolean(this.accessToken),
      body: JSON.stringify(payload),
    });
  }

  async changePassword(payload: {
    currentAuthKey: string;
    kdfAlg: CloudKdfAlg;
    kdfParams: CloudKdfParams;
    newKdfSalt: string;
    newAuthKey: string;
    newWrappedVaultKey: string;
    revokeOtherSessions?: boolean;
  }): Promise<{ keyVersion: number; accessToken: string; accessTokenExpiresIn: number }> {
    const resp = await this.doFetch('/v1/auth/password/change', {
      method: 'POST',
      auth: true,
      body: JSON.stringify(payload),
    });
    return (await resp.json()) as {
      keyVersion: number;
      accessToken: string;
      accessTokenExpiresIn: number;
    };
  }

  async verifyRecoveryKey(payload: {
    email: string;
    recoveryAuthKey: string;
    turnstileToken?: string;
  }): Promise<{
    recoveryToken: string;
    expiresInSeconds: number;
    recoveryWrappedVaultKey: string;
    keyVersion: number;
  }> {
    const resp = await this.doFetch('/v1/auth/recovery/verify', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return (await resp.json()) as {
      recoveryToken: string;
      expiresInSeconds: number;
      recoveryWrappedVaultKey: string;
      keyVersion: number;
    };
  }

  async completeRecovery(payload: {
    recoveryToken: string;
    kdfAlg: CloudKdfAlg;
    kdfParams: CloudKdfParams;
    newKdfSalt: string;
    newAuthKey: string;
    newWrappedVaultKey: string;
    newRecoveryAuthKey?: string;
    newRecoveryWrappedVaultKey?: string;
    deviceName?: string;
    platform: CloudPlatform;
    useCookie?: boolean;
  }): Promise<CloudAuthSessionResponse> {
    const resp = await this.doFetch('/v1/auth/recovery/complete', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return (await resp.json()) as CloudAuthSessionResponse;
  }

  // ---------- 账户与会话接口 ----------

  async getMe(): Promise<CloudAccountOverview> {
    const resp = await this.doFetch('/v1/me', { method: 'GET', auth: true });
    return (await resp.json()) as CloudAccountOverview;
  }

  async listSessions(): Promise<CloudSessionInfo[]> {
    const resp = await this.doFetch('/v1/me/sessions', { method: 'GET', auth: true });
    const data = (await resp.json()) as { sessions: CloudSessionInfo[] };
    return data.sessions;
  }

  async revokeSession(sessionId: string): Promise<void> {
    await this.doFetch(`/v1/me/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      auth: true,
    });
  }

  async clearRemoteVault(currentAuthKey: string): Promise<{ storageUsedBytes: number }> {
    const resp = await this.doFetch('/v1/me/vault/clear', {
      method: 'POST',
      auth: true,
      body: JSON.stringify({ currentAuthKey }),
    });
    return (await resp.json()) as { storageUsedBytes: number };
  }

  async deleteAccount(currentAuthKey: string): Promise<void> {
    await this.doFetch('/v1/me', {
      method: 'DELETE',
      auth: true,
      body: JSON.stringify({ currentAuthKey }),
    });
  }

  // ---------- 密文同步接口 ----------

  async bootstrap(): Promise<CloudBootstrapResponse> {
    const resp = await this.doFetch('/v1/vault/bootstrap', { method: 'GET', auth: true });
    return (await resp.json()) as CloudBootstrapResponse;
  }

  async getChanges(since: number, limit = 500): Promise<CloudChangesResponse> {
    const resp = await this.doFetch(`/v1/vault/changes?since=${since}&limit=${limit}`, {
      method: 'GET',
      auth: true,
    });
    return (await resp.json()) as CloudChangesResponse;
  }

  async getItem(key: string, ifNoneMatch?: string): Promise<CloudGetItemResult> {
    const resp = await this.doFetch(`/v1/vault/items/${encodeURIComponent(key)}`, {
      method: 'GET',
      auth: true,
      ...(ifNoneMatch ? { headers: { 'If-None-Match': ifNoneMatch } } : {}),
      allowStatuses: [304, 404],
    });
    if (resp.status === 304) return { status: 'not_modified' };
    if (resp.status === 404) return { status: 'not_found' };
    const data = (await resp.json()) as { item: CloudVaultItemRecord };
    const etag = resp.headers.get('ETag');
    return {
      status: 'ok',
      item: data.item,
      ...(etag ? { etag } : {}),
    };
  }

  async putItem(
    key: string,
    payload: { ciphertextBase64: string; cipherVersion: number; expectedVersion: number },
  ): Promise<CloudPutItemResult> {
    const resp = await this.doFetch(`/v1/vault/items/${encodeURIComponent(key)}`, {
      method: 'PUT',
      auth: true,
      body: JSON.stringify(payload),
      allowStatuses: [409],
    });
    if (resp.status === 409) {
      const conflict = (await resp.json()) as CloudConflictErrorBody;
      return {
        status: 'conflict',
        current: conflict.current ?? null,
        ...(conflict.item ? { item: conflict.item } : {}),
      };
    }
    const data = (await resp.json()) as { item: CloudVaultItemMeta; storageUsedBytes: number };
    const etag = resp.headers.get('ETag');
    return {
      status: 'ok',
      item: data.item,
      ...(etag ? { etag } : {}),
      storageUsedBytes: data.storageUsedBytes,
    };
  }

  async listBookChapters(bookId: string): Promise<CloudVaultItemMeta[]> {
    const resp = await this.doFetch(`/v1/vault/books/${encodeURIComponent(bookId)}/chapters`, {
      method: 'GET',
      auth: true,
    });
    const data = (await resp.json()) as { chapters: CloudVaultItemMeta[] };
    return data.chapters;
  }

  async batchGetItems(keys: string[]): Promise<CloudBatchGetClientResult> {
    const resp = await this.doFetch('/v1/vault/batch-get', {
      method: 'POST',
      auth: true,
      body: JSON.stringify({ keys }),
      allowStatuses: [404],
    });
    if (resp.status === 404) {
      return { supported: false };
    }
    const data = (await resp.json()) as CloudBatchGetResponse;
    return {
      supported: true,
      items: data.items,
      missingKeys: data.missingKeys,
      ...(data.truncatedKeys?.length ? { truncatedKeys: data.truncatedKeys } : {}),
    };
  }

  async getBookMemories(bookId: string): Promise<CloudVaultItemRecord[]> {
    const resp = await this.doFetch(`/v1/vault/books/${encodeURIComponent(bookId)}/memories`, {
      method: 'GET',
      auth: true,
    });
    const data = (await resp.json()) as { memories: CloudVaultItemRecord[] };
    return data.memories;
  }

  async deleteBookCascade(bookId: string): Promise<{
    bookId: string;
    deletedCount: number;
    latestSeq: number;
    storageUsedBytes: number;
  }> {
    const resp = await this.doFetch(`/v1/vault/books/${encodeURIComponent(bookId)}`, {
      method: 'DELETE',
      auth: true,
    });
    return (await resp.json()) as {
      bookId: string;
      deletedCount: number;
      latestSeq: number;
      storageUsedBytes: number;
    };
  }

  async batchOps(operations: CloudBatchOperation[]): Promise<CloudBatchClientResult> {
    const resp = await this.doFetch('/v1/vault/batch', {
      method: 'POST',
      auth: true,
      body: JSON.stringify({ operations }),
      allowStatuses: [409],
    });
    if (resp.status === 409) {
      const conflict = (await resp.json()) as CloudConflictErrorBody;
      const conflicts =
        conflict.conflicts && conflict.conflicts.length > 0
          ? conflict.conflicts
          : conflict.conflict
            ? [conflict.conflict]
            : undefined;
      const primary = conflict.conflict ?? conflicts?.[0];
      return {
        status: 'conflict',
        latestSeq: conflict.latestSeq ?? 0,
        ...(primary ? { conflict: primary } : {}),
        ...(conflicts ? { conflicts } : {}),
      };
    }
    const data = (await resp.json()) as CloudBatchResponse;
    return { status: 'ok', ...data };
  }
}
