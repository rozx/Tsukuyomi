import { defineStore, acceptHMRUpdate } from 'pinia';
import {
  DEFAULT_CLOUD_API_ENDPOINT,
  DEFAULT_PBKDF2_ITERATIONS,
  type CloudAuthSessionResponse,
  type CloudPlatform,
  type CloudSessionInfo,
  type CloudSyncPersistedAccount,
} from 'src/models/cloud-sync';
import type { AppLocale } from 'src/models/locale';
import type { Paragraph } from 'src/models/novel';
import { CloudApiClient, CloudApiError } from 'src/services/cloud/cloud-api-client';
import {
  base64ToBytes,
  bytesToBase64,
  deriveMasterKey,
  generateRecoveryKey,
  generateVaultKey,
  parseRecoveryKey,
  randomCryptoBytes,
  splitMasterKey,
  splitRecoveryKey,
  unwrapVaultKey,
  wrapVaultKey,
} from 'src/services/cloud/cloud-crypto';
import { CloudSyncEngine, type CloudLocalDataAdapter } from 'src/services/cloud/cloud-sync-engine';
import { CloudVaultMetaService } from 'src/services/cloud/cloud-vault-meta';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { MemoryService } from 'src/services/memory-service';
import { useAIModelsStore } from 'src/stores/ai-models';
import { useBooksStore } from 'src/stores/books';
import { useCoverHistoryStore } from 'src/stores/cover-history';
import { useSettingsStore } from 'src/stores/settings';

// 明文 DEK（vaultKey）与短期 Access Token 仅存于模块内存闭包中，绝不进 Pinia 持久化或 IndexedDB
let memoryVaultKey: Uint8Array | null = null;
let memoryAccessToken: string | null = null;
let kdfIterationsOverride: number | null = null;

function detectPlatform(): CloudPlatform {
  if (typeof window !== 'undefined' && 'electronAPI' in window) {
    return 'electron';
  }
  return 'web';
}

function effectiveKdfIterations(): number {
  return kdfIterationsOverride ?? DEFAULT_PBKDF2_ITERATIONS;
}

async function deriveAndWrapMasterKey(
  masterPassword: string,
  vaultKey: Uint8Array,
): Promise<{
  iterations: number;
  kdfSalt: string;
  authKeyBase64: string;
  wrappedVaultKey: string;
}> {
  const iterations = effectiveKdfIterations();
  const saltBytes = randomCryptoBytes(16);
  const masterKey = await deriveMasterKey(
    masterPassword,
    'pbkdf2-sha256',
    { iterations },
    saltBytes,
  );
  const { authKeyBase64, wrappingKey } = await splitMasterKey(masterKey);
  const wrappedVaultKey = await wrapVaultKey(vaultKey, wrappingKey);
  return {
    iterations,
    kdfSalt: bytesToBase64(saltBytes),
    authKeyBase64,
    wrappedVaultKey,
  };
}

function buildLocalDataAdapter(): CloudLocalDataAdapter {
  const settingsStore = useSettingsStore();
  const aiModelsStore = useAIModelsStore();
  const coverHistoryStore = useCoverHistoryStore();
  const booksStore = useBooksStore();

  return {
    getSettings: () => settingsStore.settings,
    applySettings: async (next) => {
      await settingsStore.importSettings(next);
    },
    getAIModels: () => aiModelsStore.models,
    applyAIModels: async (models) => {
      await aiModelsStore.bulkImportModels(models);
    },
    getCoverHistory: () => coverHistoryStore.covers,
    applyCoverHistory: async (covers) => {
      await coverHistoryStore.upsertCovers(covers);
    },
    getBooks: () => booksStore.books,
    upsertBook: async (book) => {
      const existing = booksStore.getBookById(book.id);
      if (existing) {
        await booksStore.updateBook(book.id, book);
      } else {
        await booksStore.addBook(book);
      }
    },
    deleteBook: async (bookId) => {
      if (booksStore.getBookById(bookId)) {
        await booksStore.deleteBook(bookId);
      }
    },
    loadChapterContent: (_bookId, chapterId) => ChapterContentService.loadChapterContent(chapterId),
    saveChapterContent: async (bookId, chapterId, paragraphs) => {
      await ChapterContentService.saveChapterContent(chapterId, paragraphs, { bookId });
    },
    deleteChapterContent: async (bookId, chapterId) => {
      await ChapterContentService.deleteChapterContent(chapterId, { bookId });
    },
    getBookMemories: (bookId) => MemoryService.getAllBookMemories(bookId),
    upsertMemory: (memory) => MemoryService.upsertMemoryForSync(memory),
    deleteMemory: (bookId, memoryId) => MemoryService.deleteMemory(bookId, memoryId),
  };
}

interface CloudStoreHost {
  apiEndpoint: string;
  account: CloudSyncPersistedAccount | null;
  clearLocalSession(): Promise<void>;
}

function createCloudApiClient(host: CloudStoreHost): CloudApiClient {
  return new CloudApiClient({
    baseUrl: host.account?.apiEndpoint || host.apiEndpoint || DEFAULT_CLOUD_API_ENDPOINT,
    accessToken: memoryAccessToken,
    refreshToken: host.account?.refreshToken ?? null,
    useCookie: host.account?.useCookie ?? false,
    onSessionRefreshed: async (session) => {
      memoryAccessToken = session.accessToken;
      if (host.account) {
        host.account = {
          ...host.account,
          sessionId: session.sessionId,
          ...(session.refreshToken ? { refreshToken: session.refreshToken } : {}),
          planId: session.user.planId,
          quotaBytes: session.user.quotaBytes,
          storageUsedBytes: session.user.storageUsedBytes,
          vaultCrypto: session.vaultCrypto,
        };
        await CloudVaultMetaService.saveAccount(host.account);
      }
    },
    onAuthInvalidated: async () => {
      await host.clearLocalSession();
    },
  });
}

function createCloudSyncEngine(host: CloudStoreHost): CloudSyncEngine {
  if (!host.account || !memoryVaultKey) {
    throw new Error('云端密文库未解锁');
  }
  return new CloudSyncEngine({
    api: createCloudApiClient(host),
    adapter: buildLocalDataAdapter(),
    userId: host.account.userId,
    vaultKey: memoryVaultKey,
  });
}

export const useCloudSyncStore = defineStore('cloud-sync', {
  state: () => ({
    isInitialized: false,
    apiEndpoint: DEFAULT_CLOUD_API_ENDPOINT,
    account: null as CloudSyncPersistedAccount | null,
    isUnlocked: false,
    isBusy: false,
    isSyncing: false,
    lastSyncSummary: null as {
      pulledCount: number;
      invalidatedChapters: number;
      pushedCount: number;
      syncedAt: number;
    } | null,
    sessions: [] as CloudSessionInfo[],
    lastError: null as string | null,
  }),

  getters: {
    isLoggedIn: (state) => state.account !== null,
    storageUsagePercent: (state) => {
      if (!state.account || state.account.quotaBytes <= 0) return 0;
      return Math.min(
        100,
        Math.round((state.account.storageUsedBytes / state.account.quotaBytes) * 100),
      );
    },
  },

  actions: {
    /** 测试辅助：允许单测降低 PBKDF2 迭代次数避免拖慢套件 */
    setKdfIterationsForTesting(iterations: number | null): void {
      kdfIterationsOverride = iterations;
    },

    /** 测试辅助：直接注入内存解锁态用于 UI 渲染单测 */
    setUnlockedForTesting(vaultKey: Uint8Array | null, accessToken: string | null = null): void {
      memoryVaultKey = vaultKey;
      memoryAccessToken = accessToken;
      this.isUnlocked = vaultKey !== null;
    },

    async initialize(): Promise<void> {
      if (this.isInitialized) return;
      const saved = await CloudVaultMetaService.loadAccount();
      if (saved) {
        this.account = saved;
        this.apiEndpoint = saved.apiEndpoint || DEFAULT_CLOUD_API_ENDPOINT;
      }
      this.isUnlocked = memoryVaultKey !== null && this.account !== null;
      this.isInitialized = true;
    },

    setApiEndpoint(endpoint: string): void {
      const normalized = endpoint.trim().replace(/\/+$/, '') || DEFAULT_CLOUD_API_ENDPOINT;
      this.apiEndpoint = normalized;
    },

    async applyAuthSession(
      session: CloudAuthSessionResponse,
      vaultKey: Uint8Array,
      useCookie: boolean,
    ): Promise<void> {
      memoryVaultKey = vaultKey;
      memoryAccessToken = session.accessToken;
      const nextAccount: CloudSyncPersistedAccount = {
        key: 'account',
        apiEndpoint: this.apiEndpoint || DEFAULT_CLOUD_API_ENDPOINT,
        email: session.user.email,
        userId: session.user.id,
        sessionId: session.sessionId,
        enabled: true,
        useCookie,
        ...(session.refreshToken ? { refreshToken: session.refreshToken } : {}),
        lastSyncedSeq:
          this.account && this.account.userId === session.user.id ? this.account.lastSyncedSeq : 0,
        lastSyncTime:
          this.account && this.account.userId === session.user.id ? this.account.lastSyncTime : 0,
        planId: session.user.planId,
        planName: session.user.planId,
        quotaBytes: session.user.quotaBytes,
        storageUsedBytes: session.user.storageUsedBytes,
        storageDriver: this.account?.storageDriver ?? 'durable-object',
        storageWritePaused: false,
        vaultCrypto: session.vaultCrypto,
      };
      this.account = nextAccount;
      this.isUnlocked = true;
      this.lastError = null;
      await CloudVaultMetaService.saveAccount(nextAccount);
    },

    async sendOtp(email: string, purpose: 'register' | 'vault_reset', locale?: AppLocale) {
      const api = createCloudApiClient(this);
      return api.sendOtp({
        email: email.trim(),
        purpose,
        ...(locale ? { locale } : {}),
      });
    },

    async register(params: {
      email: string;
      otpCode: string;
      masterPassword: string;
      deviceName?: string;
      useCookie?: boolean;
    }): Promise<{ recoveryKey: string }> {
      this.isBusy = true;
      this.lastError = null;
      try {
        const vaultKey = generateVaultKey();
        const wrapped = await deriveAndWrapMasterKey(params.masterPassword, vaultKey);

        const recovery = generateRecoveryKey();
        const { recoveryAuthKeyBase64, recoveryWrappingKey } = await splitRecoveryKey(
          recovery.rawBytes,
        );
        const recoveryWrappedVaultKey = await wrapVaultKey(vaultKey, recoveryWrappingKey);

        const useCookie = params.useCookie ?? false;
        const api = createCloudApiClient(this);
        const session = await api.register({
          email: params.email.trim(),
          otpCode: params.otpCode.trim(),
          kdfAlg: 'pbkdf2-sha256',
          kdfParams: { iterations: wrapped.iterations },
          kdfSalt: wrapped.kdfSalt,
          authKey: wrapped.authKeyBase64,
          wrappedVaultKey: wrapped.wrappedVaultKey,
          recoveryAuthKey: recoveryAuthKeyBase64,
          recoveryWrappedVaultKey,
          ...(params.deviceName ? { deviceName: params.deviceName } : {}),
          platform: detectPlatform(),
          useCookie,
        });

        await this.applyAuthSession(session, vaultKey, useCookie);
        return { recoveryKey: recovery.formatted };
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        this.isBusy = false;
      }
    },

    async login(params: {
      email: string;
      masterPassword: string;
      deviceName?: string;
      useCookie?: boolean;
    }): Promise<void> {
      this.isBusy = true;
      this.lastError = null;
      try {
        const api = createCloudApiClient(this);
        const kdf = await api.getKdfParams(params.email.trim());
        const masterKey = await deriveMasterKey(
          params.masterPassword,
          kdf.kdfAlg,
          kdf.kdfParams,
          base64ToBytes(kdf.kdfSalt),
        );
        const { authKeyBase64, wrappingKey } = await splitMasterKey(masterKey);

        const useCookie = params.useCookie ?? false;
        const session = await api.login({
          email: params.email.trim(),
          authKey: authKeyBase64,
          ...(params.deviceName ? { deviceName: params.deviceName } : {}),
          platform: detectPlatform(),
          useCookie,
        });

        const vaultKey = await unwrapVaultKey(session.vaultCrypto.wrappedVaultKey, wrappingKey);
        await this.applyAuthSession(session, vaultKey, useCookie);
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        this.isBusy = false;
      }
    },

    /**
     * 刷新页面或主动锁定后，凭主密码离线/本地解包缓存的 `wrappedVaultKey` 恢复内存 DEK。
     */
    async unlockLocally(masterPassword: string): Promise<void> {
      if (!this.account) {
        throw new Error('尚未登录 Tsukuyomi Cloud 账号');
      }
      this.isBusy = true;
      this.lastError = null;
      try {
        const { kdfAlg, kdfParams, kdfSalt, wrappedVaultKey } = this.account.vaultCrypto;
        const masterKey = await deriveMasterKey(
          masterPassword,
          kdfAlg,
          kdfParams,
          base64ToBytes(kdfSalt),
        );
        const { wrappingKey } = await splitMasterKey(masterKey);
        const vaultKey = await unwrapVaultKey(wrappedVaultKey, wrappingKey);
        memoryVaultKey = vaultKey;
        this.isUnlocked = true;
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        this.isBusy = false;
      }
    },

    lockVault(): void {
      memoryVaultKey = null;
      this.isUnlocked = false;
    },

    async changeMasterPassword(params: {
      currentMasterPassword: string;
      newMasterPassword: string;
      revokeOtherSessions?: boolean;
    }): Promise<void> {
      if (!this.account || !memoryVaultKey) {
        throw new Error('请先解锁云端密文库后再修改主密码');
      }
      this.isBusy = true;
      this.lastError = null;
      try {
        const { kdfAlg, kdfParams, kdfSalt } = this.account.vaultCrypto;
        const oldMaster = await deriveMasterKey(
          params.currentMasterPassword,
          kdfAlg,
          kdfParams,
          base64ToBytes(kdfSalt),
        );
        const { authKeyBase64: currentAuthKey } = await splitMasterKey(oldMaster);
        const wrapped = await deriveAndWrapMasterKey(params.newMasterPassword, memoryVaultKey);

        const api = createCloudApiClient(this);
        const res = await api.changePassword({
          currentAuthKey,
          kdfAlg: 'pbkdf2-sha256',
          kdfParams: { iterations: wrapped.iterations },
          newKdfSalt: wrapped.kdfSalt,
          newAuthKey: wrapped.authKeyBase64,
          newWrappedVaultKey: wrapped.wrappedVaultKey,
          revokeOtherSessions: params.revokeOtherSessions ?? true,
        });

        memoryAccessToken = res.accessToken;
        this.account = {
          ...this.account,
          vaultCrypto: {
            kdfAlg: 'pbkdf2-sha256',
            kdfParams: { iterations: wrapped.iterations },
            kdfSalt: wrapped.kdfSalt,
            wrappedVaultKey: wrapped.wrappedVaultKey,
            keyVersion: res.keyVersion,
          },
        };
        await CloudVaultMetaService.saveAccount(this.account);
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        this.isBusy = false;
      }
    },

    async recoverWithRecoveryKey(params: {
      email: string;
      recoveryKey: string;
      newMasterPassword: string;
      deviceName?: string;
      useCookie?: boolean;
    }): Promise<void> {
      this.isBusy = true;
      this.lastError = null;
      try {
        const recBytes = parseRecoveryKey(params.recoveryKey);
        const { recoveryAuthKeyBase64, recoveryWrappingKey } = await splitRecoveryKey(recBytes);

        const api = createCloudApiClient(this);
        const challenge = await api.verifyRecoveryKey({
          email: params.email.trim(),
          recoveryAuthKey: recoveryAuthKeyBase64,
        });

        const vaultKey = await unwrapVaultKey(
          challenge.recoveryWrappedVaultKey,
          recoveryWrappingKey,
        );
        const wrapped = await deriveAndWrapMasterKey(params.newMasterPassword, vaultKey);

        const useCookie = params.useCookie ?? false;
        const session = await api.completeRecovery({
          recoveryToken: challenge.recoveryToken,
          kdfAlg: 'pbkdf2-sha256',
          kdfParams: { iterations: wrapped.iterations },
          newKdfSalt: wrapped.kdfSalt,
          newAuthKey: wrapped.authKeyBase64,
          newWrappedVaultKey: wrapped.wrappedVaultKey,
          ...(params.deviceName ? { deviceName: params.deviceName } : {}),
          platform: detectPlatform(),
          useCookie,
        });

        await this.applyAuthSession(session, vaultKey, useCookie);
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        this.isBusy = false;
      }
    },

    async refreshAccountOverview(): Promise<void> {
      if (!this.account) return;
      const api = createCloudApiClient(this);
      const [overview, sessions] = await Promise.all([api.getMe(), api.listSessions()]);
      this.sessions = sessions;
      this.account = {
        ...this.account,
        planId: overview.plan.id,
        planName: overview.plan.name,
        quotaBytes: overview.plan.quotaBytes,
        storageUsedBytes: overview.storage.usedBytes,
        storageDriver: overview.storage.driver,
        storageWritePaused: overview.system.storageWritePaused,
      };
      await CloudVaultMetaService.saveAccount(this.account);
    },

    async revokeSession(sessionId: string): Promise<void> {
      const api = createCloudApiClient(this);
      await api.revokeSession(sessionId);
      this.sessions = this.sessions.filter((s) => s.id !== sessionId);
    },

    async logout(all = false): Promise<void> {
      try {
        if (this.account) {
          const api = createCloudApiClient(this);
          await api.logout({
            ...(this.account.refreshToken ? { refreshToken: this.account.refreshToken } : {}),
            all,
          });
        }
      } catch {
        // 即使网络不可达也必须彻底清理本机登录态与内存密钥
      } finally {
        await this.clearLocalSession();
      }
    },

    async clearLocalSession(): Promise<void> {
      memoryVaultKey = null;
      memoryAccessToken = null;
      this.account = null;
      this.isUnlocked = false;
      this.sessions = [];
      this.lastSyncSummary = null;
      await CloudVaultMetaService.clearAll();
    },

    async syncNow(): Promise<{
      latestSeq: number;
      pulledCount: number;
      invalidatedChapters: number;
      pushedCount: number;
    }> {
      if (!this.account || !memoryVaultKey) {
        throw new Error('请先登录并解锁 Tsukuyomi Cloud');
      }
      if (this.isSyncing) {
        throw new Error('云同步正在进行中');
      }
      this.isSyncing = true;
      this.lastError = null;
      try {
        const engine = createCloudSyncEngine(this);
        const res = await engine.syncBidirectional(this.account.lastSyncedSeq);
        const now = Date.now();
        this.account = {
          ...this.account,
          lastSyncedSeq: Math.max(this.account.lastSyncedSeq, res.latestSeq),
          lastSyncTime: now,
          ...(res.storageUsedBytes !== undefined ? { storageUsedBytes: res.storageUsedBytes } : {}),
          storageWritePaused: false,
        };
        await CloudVaultMetaService.saveAccount(this.account);
        this.lastSyncSummary = {
          pulledCount: res.pulledCount,
          invalidatedChapters: res.invalidatedChapters,
          pushedCount: res.pushedCount,
          syncedAt: now,
        };
        return res;
      } catch (err) {
        if (err instanceof CloudApiError && err.code === 'GLOBAL_STORAGE_LIMIT_REACHED') {
          this.account = { ...this.account, storageWritePaused: true };
          await CloudVaultMetaService.saveAccount(this.account);
        }
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        this.isSyncing = false;
      }
    },

    async fetchChapterOnDemand(
      bookId: string,
      chapterId: string,
    ): Promise<Paragraph[] | undefined> {
      if (!this.account || !memoryVaultKey) return undefined;
      return createCloudSyncEngine(this).fetchChapterOnDemand(bookId, chapterId);
    },

    async fetchBookMemories(bookId: string): Promise<number> {
      if (!this.account || !memoryVaultKey) return 0;
      return createCloudSyncEngine(this).fetchBookMemories(bookId);
    },

    async deleteBookRemote(bookId: string): Promise<void> {
      if (!this.account || !memoryVaultKey) return;
      const res = await createCloudSyncEngine(this).deleteBookRemote(bookId);
      this.account = {
        ...this.account,
        lastSyncedSeq: Math.max(this.account.lastSyncedSeq, res.latestSeq),
        storageUsedBytes: res.storageUsedBytes,
      };
      await CloudVaultMetaService.saveAccount(this.account);
    },
  },
});

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useCloudSyncStore, import.meta.hot));
}
