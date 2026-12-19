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

  it('shows Turnstile widget when /v1/status enables it and validates Electron iframe postMessage origin & nonce', async () => {
    const { default: CloudTurnstileWidget } =
      await import('../components/settings/CloudTurnstileWidget.vue');
    const store = useCloudSyncStore();
    store.isInitialized = true;

    const mockRender = vi.fn(() => 'w-1');
    const mockRemove = vi.fn();
    const mockReset = vi.fn();
    window.turnstile = {
      render: mockRender,
      remove: mockRemove,
      reset: mockReset,
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/v1/status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              service: 'tsukuyomi-backend',
              turnstile: { enabled: true, siteKey: '0x4AAAAAAG2_qOvh7ZP-m0dm' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    const host = mountPanel();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-turnstile-widget"]')).not.toBeNull();
      expect(mockRender).toHaveBeenCalledWith(
        expect.any(HTMLElement),
        expect.objectContaining({
          sitekey: '0x4AAAAAAG2_qOvh7ZP-m0dm',
          action: 'login',
        }),
      );
    });

    // Also test Electron file:// iframe mode origin & nonce strict checking directly
    app?.unmount();
    document.body.innerHTML = '';
    const tokens: string[] = [];
    const iframeHost = document.createElement('div');
    document.body.append(iframeHost);
    app = createApp({
      render: () =>
        h(CloudTurnstileWidget, {
          siteKey: '0x4AAAAAAG2_qOvh7ZP-m0dm',
          action: 'register',
          apiEndpoint: 'https://api.tsukuyomi.rozx.moe',
          mode: 'iframe',
          onToken: (val: string) => tokens.push(val),
        }),
    });
    app.use(getActivePinia()!).use(createAppI18n('zh-CN')).use(PrimeVue).mount(iframeHost);
    await nextTick();

    const iframe = iframeHost.querySelector('iframe');
    expect(iframe).not.toBeNull();
    const iframeUrl = new URL(iframe!.src);
    expect(iframeUrl.origin).toBe('https://api.tsukuyomi.rozx.moe');
    expect(iframeUrl.pathname).toBe('/v1/auth/challenge');
    expect(iframeUrl.searchParams.get('action')).toBe('register');
    const nonce = iframeUrl.searchParams.get('nonce')!;
    expect(nonce.length).toBeGreaterThanOrEqual(8);

    // Wrong origin MUST be ignored
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://evil.example',
        data: { type: 'tsukuyomi-turnstile', nonce, status: 'solved', token: 'evil-tok' },
      }),
    );
    // Wrong nonce MUST be ignored
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://api.tsukuyomi.rozx.moe',
        data: { type: 'tsukuyomi-turnstile', nonce: 'wrong-nonce', status: 'solved', token: 'bad' },
      }),
    );
    expect(tokens).toEqual([]);

    // Valid origin + nonce MUST emit token
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://api.tsukuyomi.rozx.moe',
        data: { type: 'tsukuyomi-turnstile', nonce, status: 'solved', token: 'valid-electron-tok' },
      }),
    );
    expect(tokens).toEqual(['valid-electron-tok']);
    delete window.turnstile;
  });

  it('renders API key opt-out toggle, remote API key purge, and clear vault / delete account confirmation flows', async () => {
    const store = useCloudSyncStore();
    store.account = {
      key: 'account',
      email: 'privacy@rozx.moe',
      userId: 'u-ui-priv',
      sessionId: 's-ui-priv',
      enabled: true,
      useCookie: false,
      refreshToken: 'rt',
      lastSyncedSeq: 3,
      lastSyncTime: 1700000000000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 1_000_000,
      storageDriver: 'durable-object',
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256',
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAAAAAAAAAAAAAAAAAAAA==',
        wrappedVaultKey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        keyVersion: 1,
      },
    };
    store.isInitialized = true;
    store.setUnlockedForTesting(new Uint8Array(32).fill(2), 'acc-ui');

    const setSyncApiKeysSpy = vi.spyOn(store, 'setSyncApiKeys').mockResolvedValue();
    const purgeSpy = vi
      .spyOn(store, 'purgeRemoteApiKeys')
      .mockResolvedValue({ purged: true, latestSeq: 4, storageUsedBytes: 900_000 });
    const clearSpy = vi.spyOn(store, 'clearRemoteVault').mockResolvedValue({ storageUsedBytes: 0 });
    const deleteSpy = vi.spyOn(store, 'deleteAccount').mockResolvedValue();

    const host = mountPanel();
    await nextTick();

    // Privacy section & API key toggle (defaults ON)
    expect(host.textContent).toContain('在云同步中包含 API 密钥');
    const toggleInput = host.querySelector<HTMLInputElement>('#cloud-sync-api-keys');
    expect(toggleInput).not.toBeNull();
    expect(toggleInput!.checked).toBe(true);
    toggleInput!.click();
    await nextTick();
    expect(setSyncApiKeysSpy).toHaveBeenCalledWith(false);

    // Purge remote API keys inline confirmation flow
    const findButtonByText = (label: string) =>
      Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes(label));

    findButtonByText('清除云端 API 密钥')!.click();
    await nextTick();
    expect(host.textContent).toContain('确认清除云端 API 密钥');
    findButtonByText('确认清除云端密钥')!.click();
    await nextTick();
    expect(purgeSpy).toHaveBeenCalledTimes(1);

    // Danger zone: Clear cloud vault with master password input
    findButtonByText('清空云端密文库')!.click();
    await nextTick();
    expect(host.textContent).toContain('确认清空云端密文库');
    const pwdInputs = host.querySelectorAll<HTMLInputElement>('input[type="password"]');
    const dangerPwdInput = pwdInputs[pwdInputs.length - 1]!;
    dangerPwdInput.value = 'StrongMaster1!';
    dangerPwdInput.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
    findButtonByText('确认清空云端数据')!.click();
    await nextTick();
    expect(clearSpy).toHaveBeenCalledWith('StrongMaster1!');

    // Danger zone: Delete cloud account with master password input
    findButtonByText('注销云端账号')!.click();
    await nextTick();
    expect(host.textContent).toContain('确认永久注销云端账号');
    const pwdInputs2 = host.querySelectorAll<HTMLInputElement>('input[type="password"]');
    const deletePwdInput = pwdInputs2[pwdInputs2.length - 1]!;
    deletePwdInput.value = 'StrongMaster1!';
    deletePwdInput.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
    findButtonByText('确认永久注销账号')!.click();
    await nextTick();
    expect(deleteSpy).toHaveBeenCalledWith('StrongMaster1!');
  });

  it('removes failed Turnstile script nodes on load error and creates a fresh script tag on retry', async () => {
    const { default: CloudTurnstileWidget } =
      await import('../components/settings/CloudTurnstileWidget.vue');
    delete window.turnstile;
    document.querySelectorAll('script[data-tsukuyomi-turnstile="1"]').forEach((el) => el.remove());

    const host = document.createElement('div');
    document.body.append(host);
    app = createApp({
      render: () =>
        h(CloudTurnstileWidget, {
          siteKey: '0x4AAAAAAG2_qOvh7ZP-m0dm',
          action: 'login',
          apiEndpoint: 'https://api.tsukuyomi.rozx.moe',
          mode: 'script',
        }),
    });
    app.use(getActivePinia()!).use(createAppI18n('zh-CN')).use(PrimeVue).mount(host);
    await nextTick();

    const firstScript = document.head.querySelector<HTMLScriptElement>(
      'script[data-tsukuyomi-turnstile="1"]',
    );
    expect(firstScript).not.toBeNull();

    // Simulate network failure on first script load
    firstScript!.dispatchEvent(new Event('error'));
    await vi.waitFor(() => {
      expect(host.textContent).toContain('重试');
    });
    // Failed script tag MUST have been removed from document.head
    expect(document.head.querySelector('script[data-tsukuyomi-turnstile="1"]')).toBeNull();

    // Click retry -> MUST inject a brand-new script tag and resolve once loaded
    const retryBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重试'),
    );
    expect(retryBtn).toBeDefined();
    retryBtn!.click();
    await nextTick();

    const secondScript = document.head.querySelector<HTMLScriptElement>(
      'script[data-tsukuyomi-turnstile="1"]',
    );
    expect(secondScript).not.toBeNull();
    expect(secondScript).not.toBe(firstScript);

    const mockRender = vi.fn(() => 'w-retry-ok');
    window.turnstile = {
      render: mockRender,
      remove: vi.fn(),
      reset: vi.fn(),
    };
    secondScript!.dispatchEvent(new Event('load'));
    await vi.waitFor(() => {
      expect(mockRender).toHaveBeenCalledTimes(1);
    });

    secondScript?.remove();
    delete window.turnstile;
  });

  it('shows localized error message in toast history instead of raw backend error.message when OTP delivery fails', async () => {
    const { useToastHistoryStore } = await import('../stores/toast-history');
    const toastHistoryStore = useToastHistoryStore();
    toastHistoryStore.historyItems = [];

    const store = useCloudSyncStore();
    store.isInitialized = true;

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/v1/status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              service: 'tsukuyomi-backend',
              turnstile: { enabled: false, siteKey: null },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            error: {
              code: 'EMAIL_DELIVERY_FAILED',
              message: 'SMTP AUTH PLAIN failed: internal server detail should never show',
            },
            requestId: 'req-123',
          }),
          { status: 502, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const host = mountPanel();
    await nextTick();

    // Switch to Register mode
    const buttons = Array.from(host.querySelectorAll('button'));
    const registerTab = buttons.find((b) => b.textContent?.trim() === '注册');
    expect(registerTab).toBeTruthy();
    registerTab!.click();
    await nextTick();

    // Fill email input
    const emailInput = host.querySelector<HTMLInputElement>('input[type="email"]');
    expect(emailInput).toBeTruthy();
    emailInput!.value = 'reader@example.com';
    emailInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();

    // Click Send OTP
    const sendBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('发送验证码'),
    );
    expect(sendBtn).toBeTruthy();
    sendBtn!.click();
    await vi.waitFor(() => {
      expect(toastHistoryStore.historyItems.length).toBeGreaterThan(0);
    });

    const latest = toastHistoryStore.historyItems[0]!;
    expect(latest.severity).toBe('error');
    expect(latest.detail).not.toContain('SMTP AUTH PLAIN');
    expect(latest.detail).not.toContain('internal server detail');
    expect(latest.detail).toMatch(/验证码邮件|邮件发送/);
  });

  it('displays cloudStore.lastError alert banner when unlocked and clears it on lockVault', async () => {
    const store = useCloudSyncStore();
    store.account = {
      key: 'account',
      email: 'err@rozx.moe',
      userId: 'u-err',
      sessionId: 's-err',
      enabled: true,
      useCookie: false,
      refreshToken: 'rt',
      lastSyncedSeq: 12,
      lastSyncTime: 1700000000000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 1_000_000,
      storageDriver: 'durable-object',
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256',
        kdfParams: { iterations: 10_000 },
        kdfSalt: 'AAAAAAAAAAAAAAAAAAAAAA==',
        wrappedVaultKey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        keyVersion: 1,
      },
    };
    store.isInitialized = true;
    store.setUnlockedForTesting(new Uint8Array(32).fill(4), 'acc-err');

    const host = mountPanel();
    await nextTick();
    expect(host.querySelector('[role="alert"]')).toBeNull();

    store.lastError = '云端同步失败：服务暂时不可用';
    await nextTick();
    const alert = host.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain('云端同步失败：服务暂时不可用');

    store.lockVault();
    await nextTick();
    expect(store.lastError).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('splits registration into two steps so only one Turnstile widget is rendered at a time and switches action from otp_send to register', async () => {
    const store = useCloudSyncStore();
    store.isInitialized = true;

    const renderedCalls: Array<{
      id: string;
      action?: string;
      callback?: (token: string) => void;
    }> = [];
    let widgetCounter = 0;
    const mockRemove = vi.fn();
    const mockReset = vi.fn();
    const mockRender = vi.fn(
      (
        _container: HTMLElement | string,
        options: { sitekey: string; action?: string; callback?: (token: string) => void },
      ) => {
        widgetCounter += 1;
        const id = `w-reg-${widgetCounter}`;
        renderedCalls.push({
          id,
          ...(options.action !== undefined ? { action: options.action } : {}),
          ...(options.callback ? { callback: options.callback } : {}),
        });
        return id;
      },
    );
    window.turnstile = {
      render: mockRender,
      remove: mockRemove,
      reset: mockReset,
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/v1/status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              service: 'tsukuyomi-backend',
              turnstile: { enabled: true, siteKey: '0x4AAAAAAG2_qOvh7ZP-m0dm' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });
    const sendOtpSpy = vi
      .spyOn(store, 'sendOtp')
      .mockResolvedValue({ sent: true, cooldownSeconds: 60, expiresInSeconds: 600 });
    const registerSpy = vi.spyOn(store, 'register').mockResolvedValue({
      recoveryKey: 'AAAA-BBBB-CCCC',
    });

    const host = mountPanel();
    await vi.waitFor(() => {
      expect(renderedCalls.some((c) => c.action === 'login')).toBe(true);
    });
    expect(host.querySelectorAll('[data-testid="cloud-turnstile-widget"]').length).toBe(1);

    const findButton = (label: string) =>
      Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes(label));

    // Switch to Register mode -> Step 1 only
    findButton('注册')!.click();
    await vi.waitFor(() => {
      expect(renderedCalls.some((c) => c.action === 'otp_send')).toBe(true);
    });

    expect(host.querySelectorAll('[data-testid="cloud-turnstile-widget"]').length).toBe(1);
    expect(renderedCalls.some((c) => c.action === 'register')).toBe(false);
    expect(host.querySelector('[data-testid="register-step-indicator"]')).not.toBeNull();
    expect(host.querySelector('input[placeholder*="6 位"]')).toBeNull();
    expect(host.querySelector('input[type="password"]')).toBeNull();
    expect(host.querySelector('#cloud-auth-remember-device')).toBeNull();

    // Fill email & solve Step 1 Turnstile -> Send OTP
    const emailInput = host.querySelector<HTMLInputElement>('input[type="email"]')!;
    emailInput.value = 'twostep@example.com';
    emailInput.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();

    const otpCall = renderedCalls.find((c) => c.action === 'otp_send')!;
    otpCall.callback?.('tok-otp-1');
    await nextTick();

    findButton('发送验证码')!.click();
    await vi.waitFor(() => {
      expect(sendOtpSpy).toHaveBeenCalledWith(
        'twostep@example.com',
        'register',
        expect.any(String),
        'tok-otp-1',
      );
      expect(renderedCalls.some((c) => c.action === 'register')).toBe(true);
    });

    // Step 2: still only 1 Turnstile widget, old otp_send widget removed, email summary shown
    expect(host.querySelectorAll('[data-testid="cloud-turnstile-widget"]').length).toBe(1);
    expect(mockRemove).toHaveBeenCalledWith(otpCall.id);
    const summary = host.querySelector('[data-testid="register-email-summary"]');
    expect(summary?.textContent).toContain('twostep@example.com');
    expect(host.querySelector('input[type="email"]')).toBeNull();
    expect(host.querySelector('#cloud-auth-remember-device')).not.toBeNull();

    // Fill OTP & password, verify submitting BEFORE solving Step 2 Turnstile is blocked (no stale token reuse)
    const otpInput = host.querySelector<HTMLInputElement>('input[placeholder*="6 位"]')!;
    otpInput.value = '654321';
    otpInput.dispatchEvent(new Event('input', { bubbles: true }));
    const pwdInput = host.querySelector<HTMLInputElement>('input[type="password"]')!;
    pwdInput.value = 'StrongPass123!';
    pwdInput.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();

    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    findButton('注册并生成恢复密钥')!.click();
    await nextTick();
    expect(registerSpy).not.toHaveBeenCalled();

    // Solve Step 2 Turnstile -> submit register with fresh register token
    const registerCall = renderedCalls.find((c) => c.action === 'register')!;
    registerCall.callback?.('tok-reg-1');
    await nextTick();

    findButton('注册并生成恢复密钥')!.click();
    await vi.waitFor(() => {
      expect(registerSpy).toHaveBeenCalledWith({
        email: 'twostep@example.com',
        otpCode: '654321',
        masterPassword: 'StrongPass123!',
        turnstileToken: 'tok-reg-1',
        rememberDeviceUnlock: true,
      });
    });

    delete window.turnstile;
  });

  it('supports jumping to step 2 with an existing code, returning to step 1, and resetting otp_send Turnstile on failure', async () => {
    const store = useCloudSyncStore();
    store.isInitialized = true;

    const renderedCalls: Array<{
      id: string;
      action?: string;
      callback?: (token: string) => void;
    }> = [];
    let widgetCounter = 0;
    const mockReset = vi.fn();
    window.turnstile = {
      render: vi.fn(
        (
          _container: HTMLElement | string,
          options: { sitekey: string; action?: string; callback?: (token: string) => void },
        ) => {
          widgetCounter += 1;
          const id = `w-nav-${widgetCounter}`;
          renderedCalls.push({
            id,
            ...(options.action !== undefined ? { action: options.action } : {}),
            ...(options.callback ? { callback: options.callback } : {}),
          });
          return id;
        },
      ),
      remove: vi.fn(),
      reset: mockReset,
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/v1/status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              service: 'tsukuyomi-backend',
              turnstile: { enabled: true, siteKey: '0x4AAAAAAG2_qOvh7ZP-m0dm' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const host = mountPanel();
    await vi.waitFor(() => {
      expect(renderedCalls.some((c) => c.action === 'login')).toBe(true);
    });

    const findButton = (label: string) =>
      Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes(label));

    findButton('注册')!.click();
    await vi.waitFor(() => {
      expect(renderedCalls.some((c) => c.action === 'otp_send')).toBe(true);
    });

    // Existing code shortcut is disabled until email is entered
    const hasOtpBtn = findButton('已有验证码');
    expect(hasOtpBtn).toBeDefined();
    expect(hasOtpBtn!.disabled).toBe(true);

    const emailInput = host.querySelector<HTMLInputElement>('input[type="email"]')!;
    emailInput.value = 'existing@example.com';
    emailInput.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
    expect(hasOtpBtn!.disabled).toBe(false);

    // Jump straight to Step 2 with existing code
    hasOtpBtn!.click();
    await vi.waitFor(() => {
      expect(renderedCalls.some((c) => c.action === 'register')).toBe(true);
    });
    expect(host.querySelectorAll('[data-testid="cloud-turnstile-widget"]').length).toBe(1);
    const summary = host.querySelector('[data-testid="register-email-summary"]');
    expect(summary?.textContent).toContain('existing@example.com');
    expect(summary?.textContent).not.toContain('验证码已发送至');

    // Return to Step 1 -> email preserved, back to single otp_send widget
    findButton('修改邮箱 / 重新发送')!.click();
    await vi.waitFor(() => {
      expect(renderedCalls.filter((c) => c.action === 'otp_send').length).toBe(2);
    });
    expect(host.querySelectorAll('[data-testid="cloud-turnstile-widget"]').length).toBe(1);
    expect(host.querySelector<HTMLInputElement>('input[type="email"]')?.value).toBe(
      'existing@example.com',
    );

    // Failed sendOtp stays on Step 1 and resets otp_send Turnstile
    const sendOtpSpy = vi.spyOn(store, 'sendOtp').mockRejectedValueOnce(new Error('send failed'));
    const latestOtpCall = renderedCalls.filter((c) => c.action === 'otp_send').at(-1)!;
    latestOtpCall.callback?.('tok-fail-1');
    await nextTick();

    findButton('发送验证码')!.click();
    await vi.waitFor(() => {
      expect(sendOtpSpy).toHaveBeenCalledTimes(1);
      expect(mockReset).toHaveBeenCalledWith(latestOtpCall.id);
    });
    expect(host.querySelector('input[type="email"]')).not.toBeNull();
    expect(host.querySelector('input[placeholder*="6 位"]')).toBeNull();

    // Switching away to Login and back to Register resets to Step 1
    findButton('已有验证码')!.click();
    await nextTick();
    expect(host.querySelector('[data-testid="register-email-summary"]')).not.toBeNull();
    findButton('登录')!.click();
    await nextTick();
    findButton('注册')!.click();
    await nextTick();
    expect(host.querySelector('input[type="email"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="register-email-summary"]')).toBeNull();

    delete window.turnstile;
  });

  it('disables email input while sending OTP and does not advance to step 2 if email changed before sendOtp resolves', async () => {
    const store = useCloudSyncStore();
    store.isInitialized = true;

    const renderedCalls: Array<{
      id: string;
      action?: string;
      callback?: (token: string) => void;
    }> = [];
    let widgetCounter = 0;
    const mockReset = vi.fn();
    window.turnstile = {
      render: vi.fn(
        (
          _container: HTMLElement | string,
          options: { sitekey: string; action?: string; callback?: (token: string) => void },
        ) => {
          widgetCounter += 1;
          const id = `w-race-${widgetCounter}`;
          renderedCalls.push({
            id,
            ...(options.action !== undefined ? { action: options.action } : {}),
            ...(options.callback ? { callback: options.callback } : {}),
          });
          return id;
        },
      ),
      remove: vi.fn(),
      reset: mockReset,
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/v1/status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              service: 'tsukuyomi-backend',
              turnstile: { enabled: true, siteKey: '0x4AAAAAAG2_qOvh7ZP-m0dm' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });

    let resolveSendOtp!: (value: {
      sent: true;
      cooldownSeconds: number;
      expiresInSeconds: number;
    }) => void;
    vi.spyOn(store, 'sendOtp').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSendOtp = resolve;
        }),
    );

    const host = mountPanel();
    await vi.waitFor(() => {
      expect(renderedCalls.some((c) => c.action === 'login')).toBe(true);
    });

    const findButton = (label: string) =>
      Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes(label));

    findButton('注册')!.click();
    await vi.waitFor(() => {
      expect(renderedCalls.some((c) => c.action === 'otp_send')).toBe(true);
    });

    const emailInput = host.querySelector<HTMLInputElement>('input[type="email"]')!;
    emailInput.value = 'first@example.com';
    emailInput.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();

    const otpCall = renderedCalls.find((c) => c.action === 'otp_send')!;
    otpCall.callback?.('tok-race-1');
    await nextTick();

    findButton('发送验证码')!.click();
    await nextTick();

    // Email input MUST be disabled immediately while OTP request is in flight
    expect(emailInput.disabled).toBe(true);
    await vi.waitFor(() => {
      expect(resolveSendOtp).toBeTypeOf('function');
    });

    // Even if email is modified programmatically mid-flight, resolving old OTP must NOT advance to Step 2
    emailInput.value = 'second@example.com';
    emailInput.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();

    resolveSendOtp({ sent: true, cooldownSeconds: 60, expiresInSeconds: 600 });
    await vi.waitFor(() => {
      expect(emailInput.disabled).toBe(false);
    });

    expect(host.querySelector('[data-testid="register-email-summary"]')).toBeNull();
    expect(host.querySelector('input[type="email"]')).not.toBeNull();
    expect(mockReset).toHaveBeenCalledWith(otpCall.id);

    delete window.turnstile;
  });
});
