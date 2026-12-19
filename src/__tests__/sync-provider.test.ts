import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CLOUD_API_ENDPOINT,
  cloudBookKey,
  cloudChapterKey,
  cloudMetaItemStoreKey,
  type CloudSyncPersistedAccount,
} from '../models/cloud-sync';
import { SyncType, isSyncProvider, resolveActiveSyncProvider } from '../models/sync';
import { CloudVaultMetaService } from '../services/cloud/cloud-vault-meta';
import { useBooksStore } from '../stores/books';
import { useCloudSyncStore } from '../stores/cloud-sync';
import { useSettingsStore } from '../stores/settings';
import { useSyncProvider } from '../composables/useSyncProvider';
import { stripAppSettingsLocalFields, stripDeviceLocalAppSettings } from '../utils/sync-strip';

function makePersistedCloudAccount(
  overrides: Partial<CloudSyncPersistedAccount> = {},
): CloudSyncPersistedAccount {
  return {
    key: 'account',
    email: 'reader@rozx.moe',
    userId: 'u-provider-1',
    sessionId: 'sess-1',
    enabled: true,
    useCookie: false,
    refreshToken: 'rt-1',
    lastSyncedSeq: 12,
    lastSyncTime: 1_700_000_000_000,
    syncInterval: 300_000,
    planId: 'free',
    planName: 'Free',
    quotaBytes: 20_000_000,
    storageUsedBytes: 1_000_000,
    storageDriver: 'durable-object',
    storageWritePaused: false,
    vaultCrypto: {
      kdfAlg: 'pbkdf2-sha256',
      kdfParams: { iterations: 600_000 },
      kdfSalt: 'AAAAAAAAAAAAAAAAAAAAAA==',
      wrappedVaultKey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      keyVersion: 1,
    },
    ...overrides,
  };
}

describe('SyncProvider 模型与 N 选 1 互斥切换', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolveActiveSyncProvider 应优先使用显式配置，并在旧版本缺省时兼容推断', () => {
    expect(isSyncProvider('none')).toBe(true);
    expect(isSyncProvider('cloud')).toBe(true);
    expect(isSyncProvider('gist')).toBe(true);
    expect(isSyncProvider('webdav')).toBe(false);

    expect(
      resolveActiveSyncProvider({ configured: 'none', cloudEnabled: true, gistEnabled: true }),
    ).toBe('none');
    expect(
      resolveActiveSyncProvider({ configured: 'gist', cloudEnabled: true, gistEnabled: false }),
    ).toBe('gist');
    expect(
      resolveActiveSyncProvider({ configured: 'cloud', cloudEnabled: false, gistEnabled: true }),
    ).toBe('cloud');

    // 历史兼容：未显式配置 syncProvider 时按已启用状态推断（cloud 优先于 gist）
    expect(resolveActiveSyncProvider({ cloudEnabled: true, gistEnabled: true })).toBe('cloud');
    expect(resolveActiveSyncProvider({ cloudEnabled: false, gistEnabled: true })).toBe('gist');
    expect(resolveActiveSyncProvider({ cloudEnabled: false, gistEnabled: false })).toBe('none');
  });

  it('syncProvider 属于设备本地配置：不参与同步/导出，切换不推进 lastEdited，且不被远端导入或恢复覆盖', async () => {
    const settingsStore = useSettingsStore();
    await settingsStore.loadSettings();
    const initialLastEdited = settingsStore.settings.lastEdited.getTime();

    await settingsStore.setSyncProvider('cloud');
    expect(settingsStore.settings.syncProvider).toBe('cloud');
    expect(settingsStore.settings.lastEdited.getTime()).toBe(initialLastEdited);

    const strippedSync = stripAppSettingsLocalFields(settingsStore.getAllSettings());
    expect('syncProvider' in strippedSync).toBe(false);

    const strippedExport = stripDeviceLocalAppSettings(settingsStore.getAllSettings());
    expect('syncProvider' in strippedExport).toBe(false);
    expect('agentMcp' in strippedExport).toBe(false);

    // 远端导入与快照恢复不得覆盖本机 syncProvider
    await settingsStore.importSettings({
      syncProvider: 'gist',
      scraperConcurrencyLimit: 5,
    });
    expect(settingsStore.settings.syncProvider).toBe('cloud');

    await settingsStore.replaceSettingsFromSyncSnapshot({
      syncProvider: 'none',
      scraperConcurrencyLimit: 4,
    });
    expect(settingsStore.settings.syncProvider).toBe('cloud');
  });

  it('从 GitHub Gist 切换至 Tsukuyomi Cloud 时应停用 Gist 并保留凭据，同时激活已有 Cloud 账号（保持锁定）', async () => {
    const settingsStore = useSettingsStore();
    const cloudStore = useCloudSyncStore();
    await settingsStore.loadSettings();
    await settingsStore.updateGistSync({
      enabled: true,
      syncType: SyncType.Gist,
      syncParams: { username: 'octocat', gistId: 'gist-123' },
      secret: 'ghp_secret',
    });
    const inactiveCloud = makePersistedCloudAccount({ enabled: false });
    await CloudVaultMetaService.saveAccount(inactiveCloud);
    cloudStore.account = inactiveCloud;
    cloudStore.isInitialized = true;

    const { activeProvider, selectProvider } = useSyncProvider();
    expect(activeProvider.value).toBe('gist');

    await selectProvider('cloud');

    expect(activeProvider.value).toBe('cloud');
    expect(settingsStore.settings.syncProvider).toBe('cloud');
    expect(settingsStore.gistSync.enabled).toBe(false);
    // 原 Gist 凭据必须完整保留
    expect(settingsStore.gistSync.syncParams.username).toBe('octocat');
    expect(settingsStore.gistSync.syncParams.gistId).toBe('gist-123');
    expect(settingsStore.gistSync.secret).toBe('ghp_secret');
    // 已有云账号被重新激活但仍处于锁定状态，需用户输入主密码解锁
    expect(cloudStore.account?.enabled).toBe(true);
    expect(cloudStore.isUnlocked).toBe(false);
  });

  it('从已解锁 Tsukuyomi Cloud 切换至 GitHub Gist 时应锁定密钥、快照未缓存章节完整性标记并阻断残缺导出', async () => {
    const settingsStore = useSettingsStore();
    const cloudStore = useCloudSyncStore();
    const booksStore = useBooksStore();
    await settingsStore.loadSettings();
    await settingsStore.setSyncProvider('cloud');

    const account = makePersistedCloudAccount({ enabled: true });
    await CloudVaultMetaService.saveAccount(account);
    cloudStore.account = account;
    cloudStore.isInitialized = true;
    cloudStore.setUnlockedForTesting(new Uint8Array(32).fill(7), 'acc-token');

    const book = {
      id: 'book-incomplete',
      title: '未缓存测试书',
      createdAt: new Date(),
      lastEdited: new Date(),
      volumes: [
        {
          id: 'vol-1',
          title: '第一卷',
          chapters: [
            {
              id: 'ch-missing',
              title: '缺失章节',
              lastUpdated: new Date(),
              createdAt: new Date(),
              lastEdited: new Date(),
            },
          ],
        },
      ],
    };
    booksStore.books = [book];
    await CloudVaultMetaService.putItems([
      {
        key: cloudMetaItemStoreKey(cloudBookKey(book.id)),
        vaultKey: cloudBookKey(book.id),
        kind: 'book',
        bookId: book.id,
        itemId: book.id,
        version: 2,
        seq: 10,
        remoteNeedsFetch: false,
        memoriesHydrated: false,
        dirty: false,
        deletedLocally: false,
        updatedAt: Date.now(),
      },
      {
        key: cloudMetaItemStoreKey(cloudChapterKey(book.id, 'ch-missing')),
        vaultKey: cloudChapterKey(book.id, 'ch-missing'),
        kind: 'chapter',
        bookId: book.id,
        itemId: 'ch-missing',
        version: 1,
        seq: 11,
        remoteNeedsFetch: true,
        dirty: false,
        deletedLocally: false,
        updatedAt: Date.now(),
      },
    ]);

    const { activeProvider, selectProvider } = useSyncProvider();
    const result = await selectProvider('gist');

    expect(result.switched).toBe(true);
    expect(result.hadUncachedCloudData).toBe(true);
    expect(activeProvider.value).toBe('gist');
    expect(settingsStore.gistSync.enabled).toBe(true);
    expect(cloudStore.isUnlocked).toBe(false);
    expect(cloudStore.account?.enabled).toBe(false);
    // 保留原账号和游标便于切回
    expect(cloudStore.account?.email).toBe('reader@rozx.moe');
    expect(cloudStore.account?.lastSyncedSeq).toBe(12);

    // 完整性标记已落盘，后续 Gist 上传或导出必须被阻断
    const incomplete = await CloudVaultMetaService.listIncompleteBooks();
    expect(incomplete).toHaveLength(1);
    expect(incomplete[0]?.bookId).toBe(book.id);
    expect(incomplete[0]?.ownerUserId).toBe(account.userId);
    expect(incomplete[0]?.pendingChapterIds).toContain('ch-missing');

    await expect(cloudStore.ensureFullLocalDataForExport([book])).rejects.toThrow(
      /Tsukuyomi Cloud/,
    );

    // 云同步处于停用状态时，删除本地新建项不应写入无意义云墓碑
    await CloudVaultMetaService.markItemDeletedLocally({
      vaultKey: 'memory:book-other:mem-new',
      kind: 'memory',
      bookId: 'book-other',
      itemId: 'mem-new',
    });
    expect(await CloudVaultMetaService.getItem('memory:book-other:mem-new')).toBeUndefined();
  });

  it('切换至不启用（none）时应同时停用 Gist 与 Cloud 并保留两边配置', async () => {
    const settingsStore = useSettingsStore();
    const cloudStore = useCloudSyncStore();
    await settingsStore.loadSettings();
    await settingsStore.updateGistSync({
      enabled: true,
      syncType: SyncType.Gist,
      syncParams: { username: 'dev' },
      secret: 'tok',
    });

    const { activeProvider, selectProvider } = useSyncProvider();
    await selectProvider('none');

    expect(activeProvider.value).toBe('none');
    expect(settingsStore.gistSync.enabled).toBe(false);
    expect(settingsStore.gistSync.secret).toBe('tok');
    expect(cloudStore.isUnlocked).toBe(false);
  });

  it('云同步客户端固定对接唯一官方后端地址，不提供自定义 apiEndpoint 状态或 setter', async () => {
    const cloudStore = useCloudSyncStore();
    expect('setApiEndpoint' in cloudStore).toBe(false);
    expect('apiEndpoint' in cloudStore).toBe(false);

    const fetchedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true, cooldownSeconds: 60 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    });

    await cloudStore.sendOtp('user@rozx.moe', 'register');
    expect(fetchedUrls).toEqual([`${DEFAULT_CLOUD_API_ENDPOINT}/v1/auth/otp/send`]);
  });

  it('通过 cloudStore 登录成功时应自动将 syncProvider 设为 cloud 并关闭 Gist', async () => {
    const settingsStore = useSettingsStore();
    const cloudStore = useCloudSyncStore();
    cloudStore.setKdfIterationsForTesting(10_000);
    await settingsStore.loadSettings();
    await settingsStore.updateGistSync({ enabled: true, syncType: SyncType.Gist });

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/v1/auth/register')) {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
          string,
          unknown
        >;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              accessToken: 'acc-1',
              accessTokenExpiresIn: 900,
              refreshToken: 'ref-1',
              refreshTokenExpiresAt: Date.now() + 86_400_000,
              sessionId: 'sess-reg',
              user: {
                id: 'u-reg',
                email: 'exclusive@rozx.moe',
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
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    await cloudStore.register({
      email: 'exclusive@rozx.moe',
      otpCode: '123456',
      masterPassword: 'strong-password-123',
    });

    expect(settingsStore.settings.syncProvider).toBe('cloud');
    expect(settingsStore.gistSync.enabled).toBe(false);
    expect(cloudStore.account?.enabled).toBe(true);
  });
});
