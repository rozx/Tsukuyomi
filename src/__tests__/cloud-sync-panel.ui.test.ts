import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, type App } from 'vue';
import { getActivePinia } from 'pinia';
import PrimeVue from 'primevue/config';
import ConfirmationService from 'primevue/confirmationservice';
import ToastService from 'primevue/toastservice';
import CloudSyncPanel from '../components/settings/CloudSyncPanel.vue';
import { useCloudSyncStore } from '../stores/cloud-sync';
import { createAppI18n } from '../i18n/vue';

let app: App | undefined;
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function mountPanel() {
  const host = document.createElement('div');
  document.body.append(host);
  app = createApp({ render: () => h(CloudSyncPanel) });
  app
    .use(getActivePinia()!)
    .use(createAppI18n('zh-CN'))
    .use(PrimeVue)
    .use(ConfirmationService)
    .use(ToastService)
    .mount(host);
  return host;
}

describe('CloudSyncPanel', () => {
  it('renders login/register/recovery mode switcher without any backend endpoint input when logged out', async () => {
    const host = mountPanel();
    await nextTick();
    expect(host.textContent).toContain('Tsukuyomi Cloud');
    expect(host.textContent).toContain('登录');
    expect(host.textContent).toContain('注册');
    expect(host.textContent).toContain('恢复密钥');
    expect(host.textContent).toContain('在此设备保持解锁');
    const rememberAuthToggle = host.querySelector(
      '#cloud-auth-remember-device',
    ) as HTMLInputElement | null;
    expect(rememberAuthToggle?.checked).toBe(true);
    expect(host.textContent).not.toContain('后端服务地址');
    expect(host.textContent).not.toContain('api.tsukuyomi.rozx.moe');
    const inputs = Array.from(host.querySelectorAll('input'));
    expect(inputs.some((input) => input.value.includes('tsukuyomi'))).toBe(false);
  });

  it('renders local unlock prompt when logged in but locked, and shows breaker warning & auto-sync when unlocked', async () => {
    const store = useCloudSyncStore();
    store.account = {
      key: 'account',
      email: 'reader@rozx.moe',
      userId: 'u-1',
      sessionId: 's-1',
      enabled: true,
      useCookie: false,
      refreshToken: 'rt',
      lastSyncedSeq: 7,
      lastSyncTime: 1700000000000,
      syncInterval: 300_000,
      rememberDeviceUnlock: true,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 4_000_000,
      storageDriver: 'durable-object',
      storageWritePaused: true,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256',
        kdfParams: { iterations: 600_000 },
        kdfSalt: 'AAAAAAAAAAAAAAAAAAAAAA==',
        wrappedVaultKey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        keyVersion: 1,
      },
    };
    store.isInitialized = true;

    const host = mountPanel();
    await nextTick();
    // Locked state prompts for master password unlock and remember-device toggle
    expect(host.textContent).toContain('reader@rozx.moe');
    expect(host.textContent).toContain('解锁密文库');
    expect(host.textContent).toContain('在此设备保持解锁');
    const rememberUnlockToggle = host.querySelector(
      '#cloud-unlock-remember-device',
    ) as HTMLInputElement | null;
    expect(rememberUnlockToggle?.checked).toBe(true);

    // Simulate unlocked state
    store.setUnlockedForTesting(new Uint8Array(32).fill(1), 'acc-tok');
    await nextTick();
    expect(host.textContent).toContain('立即云同步');
    expect(host.textContent).toContain('只读保护');
    expect(host.textContent).toContain('启用自动同步');
    expect(host.textContent).toContain('在此设备保持解锁');

    const rememberSpy = vi.spyOn(store, 'setRememberDeviceUnlock').mockResolvedValue();
    const accountRememberToggle = host.querySelector(
      '#cloud-remember-device-unlock',
    ) as HTMLInputElement | null;
    expect(accountRememberToggle?.checked).toBe(true);
    accountRememberToggle?.click();
    await nextTick();
    expect(rememberSpy).toHaveBeenCalledWith(false);
  });

  it('displays the one-time Recovery Key banner even after registration switches login state and unmounts CloudSyncAuthForm', async () => {
    const store = useCloudSyncStore();
    store.setKdfIterationsForTesting(10_000);
    store.isInitialized = true;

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
              accessToken: 'acc-reg',
              accessTokenExpiresIn: 900,
              refreshToken: 'ref-reg',
              refreshTokenExpiresAt: Date.now() + 86400_000,
              sessionId: 'sess-reg',
              user: {
                id: 'u-reg',
                email: 'new@rozx.moe',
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

    const host = mountPanel();
    await nextTick();

    const { recoveryKey } = await store.register({
      email: 'new@rozx.moe',
      otpCode: '123456',
      masterPassword: 'strong-password-123',
    });
    await nextTick();

    // Form unmounted as isLoggedIn flipped to true, yet banner MUST display the exact Recovery Key
    expect(store.isLoggedIn).toBe(true);
    expect(host.textContent).toContain(recoveryKey);
    expect(host.textContent).toContain('我已妥善保存');

    store.dismissPendingRecoveryKey();
    await nextTick();
    expect(host.textContent).not.toContain(recoveryKey);
  });
});
