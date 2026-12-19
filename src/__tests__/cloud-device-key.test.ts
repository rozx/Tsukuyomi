import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopCloudVaultKeyAPI } from '../models/cloud-sync';
import {
  bytesToBase64,
  decryptVaultItem,
  encryptVaultItem,
  generateVaultKey,
  importNonExtractableVaultKey,
} from '../services/cloud/cloud-crypto';
import { CloudDeviceKeyService } from '../services/cloud/cloud-device-key';
import { CloudVaultMetaService } from '../services/cloud/cloud-vault-meta';
import { useCloudSyncStore } from '../stores/cloud-sync';
import { getDB } from '../utils/indexed-db';

function installMockElectronVaultKey(api: DesktopCloudVaultKeyAPI | undefined) {
  const win = globalThis as unknown as {
    window?: { electronAPI?: { cloudVaultKey?: DesktopCloudVaultKeyAPI } };
  };
  const prevWindow = win.window;
  if (!api) {
    win.window = {};
  } else {
    win.window = { electronAPI: { cloudVaultKey: api } };
  }
  return () => {
    if (prevWindow === undefined) {
      delete win.window;
    } else {
      win.window = prevWindow;
    }
  };
}

describe('CloudDeviceKeyService（本机受保护持久化解锁）', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await CloudDeviceKeyService.clear();
  });

  it('Web 端保存不可导出 CryptoKey 到 IndexedDB，跨加载可与原始 DEK 互通加解密且无法导出原始字节', async () => {
    const restore = installMockElectronVaultKey(undefined);
    try {
      const rawDek = generateVaultKey();
      const rawDekBase64 = bytesToBase64(rawDek);
      const cipherFromRaw = await encryptVaultItem(rawDek, 'u-web', 'book:b1', 1, {
        title: '月读物语',
      });

      const saved = await CloudDeviceKeyService.save('u-web', rawDek);
      expect(saved).toBe(true);

      // IndexedDB 原始记录必须是 webcrypto-key，不可导出且不含明文 DEK Base64
      const db = await getDB();
      const stored = await db.get('cloud-sync-meta', 'device-unlock');
      expect(stored && 'backend' in stored ? stored.backend : null).toBe('webcrypto-key');
      expect(JSON.stringify(stored)).not.toContain(rawDekBase64);

      const restoredKey = await CloudDeviceKeyService.load('u-web');
      expect(restoredKey).not.toBeNull();
      expect((restoredKey as CryptoKey).extractable).toBe(false);
      await expect(crypto.subtle.exportKey('raw', restoredKey as CryptoKey)).rejects.toThrow();

      // 可解密原 DEK 加密的密文，也可加密新内容供原 DEK 解密
      const decrypted = await decryptVaultItem<{ title: string }>(
        restoredKey!,
        'u-web',
        'book:b1',
        1,
        cipherFromRaw,
      );
      expect(decrypted).toEqual({ title: '月读物语' });

      const cipherFromRestored = await encryptVaultItem(restoredKey!, 'u-web', 'book:b2', 1, {
        title: '新译本',
      });
      expect(
        await decryptVaultItem<{ title: string }>(
          rawDek,
          'u-web',
          'book:b2',
          1,
          cipherFromRestored,
        ),
      ).toEqual({ title: '新译本' });
    } finally {
      restore();
    }
  });

  it('Electron 端优先使用 safeStorage 系统钥匙串密文，不可用时自动降级为 WebCrypto 不可导出 CryptoKey', async () => {
    let available = true;
    const encryptSpy = vi.fn((b64: string) => Promise.resolve(`os-sealed:${b64}`));
    const decryptSpy = vi.fn((cipher: string) =>
      Promise.resolve(cipher.startsWith('os-sealed:') ? cipher.slice('os-sealed:'.length) : null),
    );
    const restore = installMockElectronVaultKey({
      isAvailable: () => Promise.resolve(available),
      encrypt: encryptSpy,
      decrypt: decryptSpy,
    });

    try {
      const rawDek = generateVaultKey();
      const rawCipher = await encryptVaultItem(rawDek, 'u-desktop', 'singleton:settings', 1, {
        ok: true,
      });

      expect(await CloudDeviceKeyService.save('u-desktop', rawDek)).toBe(true);
      expect(encryptSpy).toHaveBeenCalledTimes(1);

      const db = await getDB();
      const storedElectron = await db.get('cloud-sync-meta', 'device-unlock');
      expect(storedElectron && 'backend' in storedElectron ? storedElectron.backend : null).toBe(
        'electron-safe-storage',
      );

      const restored = await CloudDeviceKeyService.load('u-desktop');
      expect(restored).not.toBeNull();
      expect(decryptSpy).toHaveBeenCalledTimes(1);
      expect((restored as CryptoKey).extractable).toBe(false);
      expect(
        await decryptVaultItem<{ ok: boolean }>(
          restored!,
          'u-desktop',
          'singleton:settings',
          1,
          rawCipher,
        ),
      ).toEqual({ ok: true });

      // OS 钥匙串不可用（例如 Linux 无 keyring）时自动降级为 webcrypto-key
      available = false;
      expect(await CloudDeviceKeyService.save('u-desktop', rawDek)).toBe(true);
      const storedFallback = await db.get('cloud-sync-meta', 'device-unlock');
      expect(storedFallback && 'backend' in storedFallback ? storedFallback.backend : null).toBe(
        'webcrypto-key',
      );
      expect(await CloudDeviceKeyService.load('u-desktop')).not.toBeNull();
    } finally {
      restore();
    }
  });

  it('跨账号 userId 不匹配、钥匙串解密失败或记录损坏时应自动清理并返回 null', async () => {
    const restore = installMockElectronVaultKey({
      isAvailable: () => Promise.resolve(true),
      encrypt: (b64) => Promise.resolve(`sealed:${b64}`),
      decrypt: () => Promise.resolve(null),
    });

    try {
      const rawDek = generateVaultKey();
      await CloudDeviceKeyService.save('u-owner', rawDek);

      // 1. 账号不匹配：返回 null 并清除陈旧记录
      expect(await CloudDeviceKeyService.load('u-other')).toBeNull();
      const db = await getDB();
      expect(await db.get('cloud-sync-meta', 'device-unlock')).toBeUndefined();

      // 2. 钥匙串解密失败：返回 null 并清理损坏记录
      await CloudDeviceKeyService.save('u-owner', rawDek);
      expect(await CloudDeviceKeyService.load('u-owner')).toBeNull();
      expect(await db.get('cloud-sync-meta', 'device-unlock')).toBeUndefined();

      // 3. 损坏的 webcrypto-key 结构：返回 null 并清理
      await db.put('cloud-sync-meta', {
        key: 'device-unlock',
        userId: 'u-owner',
        backend: 'webcrypto-key',
        savedAt: Date.now(),
      });
      expect(await CloudDeviceKeyService.load('u-owner')).toBeNull();
      expect(await db.get('cloud-sync-meta', 'device-unlock')).toBeUndefined();
    } finally {
      restore();
    }
  });

  it('串行写队列防竞态：未 await 的 clear 紧接 save 不会误删新密钥，紧接 load 必读到 null；clearSessionAndItems 同步清除 device-unlock', async () => {
    const restore = installMockElectronVaultKey(undefined);
    try {
      const dek1 = generateVaultKey();
      const dek2 = generateVaultKey();
      const nonExtractable2 = await importNonExtractableVaultKey(dek2);

      await CloudDeviceKeyService.save('u-race', dek1);
      // 不 await clear，立刻 load 必须等到 clear 完毕后返回 null
      void CloudDeviceKeyService.clear();
      expect(await CloudDeviceKeyService.load('u-race')).toBeNull();

      // 再次保存后，不 await clear 紧接 save(dek2)，最终保留的是 dek2
      await CloudDeviceKeyService.save('u-race', dek1);
      void CloudDeviceKeyService.clear();
      await CloudDeviceKeyService.save('u-race', nonExtractable2);
      const loaded = await CloudDeviceKeyService.load('u-race');
      expect(loaded).not.toBeNull();
      const cipher2 = await encryptVaultItem(dek2, 'u-race', 'book:b2', 1, { v: 2 });
      expect(
        await decryptVaultItem<{ v: number }>(loaded!, 'u-race', 'book:b2', 1, cipher2),
      ).toEqual({ v: 2 });

      // clearSessionAndItems 必须清理 device-unlock 但保留 incomplete:*
      await CloudVaultMetaService.putIncompleteBooks([
        {
          key: 'incomplete:b-keep',
          bookId: 'b-keep',
          ownerUserId: 'u-race',
          memoriesMissing: true,
          pendingChapterIds: [],
          updatedAt: Date.now(),
        },
      ]);
      await CloudVaultMetaService.clearSessionAndItems();
      expect(await CloudDeviceKeyService.load('u-race')).toBeNull();
      expect(await CloudVaultMetaService.listIncompleteBooks()).toHaveLength(1);
    } finally {
      restore();
    }
  });
});

describe('useCloudSyncStore 在此设备保持解锁生命周期', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    const store = useCloudSyncStore();
    store.setKdfIterationsForTesting(null);
    await store.clearLocalSession();
    store.isInitialized = false;
  });

  function mockAuthFetch() {
    let lastChangePasswordBody: Record<string, unknown> | null = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      if (url.endsWith('/v1/auth/register')) {
        const body = JSON.parse(bodyStr) as Record<string, unknown>;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              accessToken: 'acc-reg',
              accessTokenExpiresIn: 900,
              refreshToken: 'ref-reg',
              refreshTokenExpiresAt: Date.now() + 86400_000,
              sessionId: 'sess-reg',
              user: {
                id: 'user-auto-1',
                email: 'auto@rozx.moe',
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
      if (url.endsWith('/v1/auth/password/change')) {
        lastChangePasswordBody = JSON.parse(bodyStr) as Record<string, unknown>;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              accessToken: 'acc-pwd-2',
              accessTokenExpiresIn: 900,
              keyVersion: 2,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/v1/auth/refresh')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              accessToken: 'acc-refreshed',
              accessTokenExpiresIn: 900,
              refreshToken: 'ref-reg-2',
              refreshTokenExpiresAt: Date.now() + 86400_000,
              sessionId: 'sess-reg',
              user: {
                id: 'user-auto-1',
                email: 'auto@rozx.moe',
                role: 'user',
                planId: 'free',
                quotaBytes: 20_000_000,
                storageUsedBytes: 0,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found' } }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    });
    return {
      getLastChangePasswordBody: () => lastChangePasswordBody,
    };
  }

  function simulatePageReload(store: ReturnType<typeof useCloudSyncStore>) {
    // 仅清空内存态，保留 IndexedDB 持久化记录，模拟浏览器刷新或 Electron 重启
    store.setUnlockedForTesting(null, null);
    store.account = null;
    store.isInitialized = false;
  }

  it('默认开启保持解锁：注册后刷新自动恢复解锁态，且可在不可导出密钥态下凭当前主密码完成修改主密码', async () => {
    const restore = installMockElectronVaultKey(undefined);
    try {
      const { getLastChangePasswordBody } = mockAuthFetch();
      const store = useCloudSyncStore();
      store.setKdfIterationsForTesting(10_000);

      await store.register({
        email: 'auto@rozx.moe',
        otpCode: '654321',
        masterPassword: 'old-password-123',
      });
      expect(store.isUnlocked).toBe(true);
      expect(store.account?.rememberDeviceUnlock).toBe(true);

      // 模拟刷新页面：initialize() 应自动恢复解锁态，无需再输密码
      simulatePageReload(store);
      expect(store.isUnlocked).toBe(false);
      await store.initialize();
      expect(store.isLoggedIn).toBe(true);
      expect(store.isUnlocked).toBe(true);

      // 错误的当前主密码应在本地直接被拒绝
      await expect(
        store.changeMasterPassword({
          currentMasterPassword: 'wrong-old-password',
          newMasterPassword: 'new-password-456',
        }),
      ).rejects.toThrow();

      // 正确当前主密码应能解包 wrappedVaultKey 并重包成功（即便内存密钥不可导出）
      await store.changeMasterPassword({
        currentMasterPassword: 'old-password-123',
        newMasterPassword: 'new-password-456',
      });
      expect(getLastChangePasswordBody()).not.toBeNull();
      expect(store.account?.vaultCrypto.keyVersion).toBe(2);

      // 修改主密码后主动锁定，使用新主密码可离线解锁
      store.lockVault();
      await expect(store.unlockLocally('old-password-123')).rejects.toThrow();
      await store.unlockLocally('new-password-456');
      expect(store.isUnlocked).toBe(true);
    } finally {
      restore();
    }
  });

  it('主动锁定、关闭保持解锁与切离云同步均清除本机解锁记录；重新开启或带选项解锁后恢复自动解锁', async () => {
    const restore = installMockElectronVaultKey(undefined);
    try {
      mockAuthFetch();
      const store = useCloudSyncStore();
      store.setKdfIterationsForTesting(10_000);

      // 1. 注册时显式关闭保持解锁 → 刷新后保持锁定
      await store.register({
        email: 'auto@rozx.moe',
        otpCode: '111111',
        masterPassword: 'secret-password',
        rememberDeviceUnlock: false,
      });
      expect(store.account?.rememberDeviceUnlock).toBe(false);

      simulatePageReload(store);
      await store.initialize();
      expect(store.isLoggedIn).toBe(true);
      expect(store.isUnlocked).toBe(false);

      // 2. 解锁时勾选保持解锁 → 刷新后自动恢复解锁
      await store.unlockLocally('secret-password', true);
      expect(store.account?.rememberDeviceUnlock).toBe(true);
      simulatePageReload(store);
      await store.initialize();
      expect(store.isUnlocked).toBe(true);

      // 3. 在设置中关闭保持解锁 → 当前仍保持已解锁，但刷新后回到锁定态
      await store.setRememberDeviceUnlock(false);
      expect(store.isUnlocked).toBe(true);
      expect(store.account?.rememberDeviceUnlock).toBe(false);
      simulatePageReload(store);
      await store.initialize();
      expect(store.isUnlocked).toBe(false);

      // 4. 解锁后在设置中重新开启保持解锁 → 刷新后自动解锁
      await store.unlockLocally('secret-password', false);
      await store.setRememberDeviceUnlock(true);
      simulatePageReload(store);
      await store.initialize();
      expect(store.isUnlocked).toBe(true);

      // 5. 主动点击立即锁定 → 立即清除本机解锁密钥，刷新后不会自动解锁
      store.lockVault();
      simulatePageReload(store);
      await store.initialize();
      expect(store.isUnlocked).toBe(false);

      // 6. 切离云同步（deactivateForProviderSwitch）同样清除本机解锁密钥
      await store.unlockLocally('secret-password', true);
      await store.deactivateForProviderSwitch();
      await store.activateForProviderSwitch();
      simulatePageReload(store);
      await store.initialize();
      expect(store.isUnlocked).toBe(false);
    } finally {
      restore();
    }
  });
});
