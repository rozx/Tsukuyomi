import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  assertResolvedPublicUrl,
  assertSafeElectronFetchUrl,
  buildDebugErrorScript,
  createPendingExportRegistry,
  createRemoteAddressGuard,
  installScraperSessionGuards,
  isAllowedMainWindowUrl,
  isSafeScraperRequestUrl,
  isTrustedDesktopOriginUrl,
} from '../../src-electron/electron-security';
import {
  guardMainWindowNavigation,
  type NavigationWebContents,
} from '../../src-electron/external-links';

describe('Electron 安全守卫', () => {
  describe('createPendingExportRegistry', () => {
    it('仅放行通过主进程保存对话框登记过的路径，且一次性消费', () => {
      const registry = createPendingExportRegistry();
      expect(registry.consume('/tmp/not-registered.json')).toBe(false);

      registry.register('/tmp/export.json');
      expect(registry.consume('/tmp/export.json')).toBe(true);
      // 同一路径不可重复消费
      expect(registry.consume('/tmp/export.json')).toBe(false);
    });

    it('拒绝空字符串和非字符串输入，并限制待消费队列上限', () => {
      const registry = createPendingExportRegistry(2);
      registry.register('');
      expect(registry.consume('')).toBe(false);
      expect(registry.consume(null as unknown as string)).toBe(false);

      registry.register('/tmp/a.json');
      registry.register('/tmp/b.json');
      registry.register('/tmp/c.json');
      // 超出上限后最旧的 /tmp/a.json 被淘汰
      expect(registry.consume('/tmp/a.json')).toBe(false);
      expect(registry.consume('/tmp/b.json')).toBe(true);
      expect(registry.consume('/tmp/c.json')).toBe(true);
    });
  });

  describe('assertSafeElectronFetchUrl', () => {
    it.each([
      'https://ncode.syosetu.com/n1234ab/',
      'https://kakuyomu.jp/works/123',
      'http://example.com/novel/1',
    ])('放行公网 HTTP/HTTPS 目标：%s', (url) => {
      expect(assertSafeElectronFetchUrl(url).href).toBe(new URL(url).href);
    });

    it.each([
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'ftp://example.com/file',
      'http://127.0.0.1:8315/json',
      'http://localhost:48321/mcp',
      'http://sub.localhost/test',
      'http://0.0.0.0:8080/',
      'http://0.1.2.3/',
      'http://10.0.0.1/secret',
      'http://172.16.0.1/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.0.1/',
      'http://[::1]:8315/',
      'http://[::ffff:127.0.0.1]/',
      'http://0x7f000001/',
      'http://2130706433/',
      'http://printer.local/',
      'not a url',
    ])('拒绝非 HTTP(S) 协议或本机/内网地址：%s', (url) => {
      expect(() => assertSafeElectronFetchUrl(url)).toThrow();
    });
  });

  describe('guardMainWindowNavigation', () => {
    function setup(isAllowed: (url: string) => boolean) {
      let handler: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
      const webContents: NavigationWebContents = {
        on: vi.fn((eventName, listener) => {
          if (eventName === 'will-navigate') handler = listener;
        }),
      };
      const openExternal = vi.fn(() => Promise.resolve());
      guardMainWindowNavigation(webContents, openExternal, isAllowed);
      return {
        openExternal,
        navigate: (url: string) => {
          const preventDefault = vi.fn();
          handler!({ preventDefault }, url);
          return preventDefault;
        },
      };
    }

    it('允许应用内 URL 正常导航，不拦截也不调用外部浏览器', () => {
      const { openExternal, navigate } = setup((url) =>
        isAllowedMainWindowUrl(url, { isDev: true, devUrl: 'http://localhost:9000' }),
      );
      const preventDefault = navigate('http://localhost:9000/books/123');
      expect(preventDefault).not.toHaveBeenCalled();
      expect(openExternal).not.toHaveBeenCalled();
    });

    it('拦截外链导航并交给系统浏览器打开', () => {
      const { openExternal, navigate } = setup((url) =>
        isAllowedMainWindowUrl(url, { isDev: false, appFilePrefix: 'file:///Applications/App/' }),
      );
      const preventDefault = navigate('https://github.com/rozx/Tsukuyomi');
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(openExternal).toHaveBeenCalledWith('https://github.com/rozx/Tsukuyomi');
    });

    it('拦截危险协议及应用目录之外的 file:// 导航，且不调用系统打开', () => {
      const { openExternal, navigate } = setup((url) =>
        isAllowedMainWindowUrl(url, { isDev: false, appFilePrefix: 'file:///Applications/App/' }),
      );
      expect(navigate('file:///etc/passwd')).toHaveBeenCalledTimes(1);
      expect(navigate('javascript:alert(1)')).toHaveBeenCalledTimes(1);
      expect(openExternal).not.toHaveBeenCalled();
    });
  });

  describe('buildDebugErrorScript', () => {
    it('安全转义调试信息，不把 HTML/脚本注入到页面', () => {
      const script = buildDebugErrorScript(
        'Load Error',
        ["path'with<script>alert(1)</script>", 'normal/path'],
        'red',
      );
      expect(script).not.toContain('.innerHTML');
      expect(script).toContain('textContent');
      expect(script).toContain(JSON.stringify("path'with<script>alert(1)</script>"));
      expect(script).toContain(JSON.stringify('Load Error'));
    });
  });

  describe('electron-main.ts 安全基线检查', () => {
    it('主进程不硬编码 8315 调试端口，并对 IPC 与爬虫窗口采取隔离', () => {
      const mainSource = readFileSync(
        resolve(__dirname, '../../src-electron/electron-main.ts'),
        'utf8',
      );
      expect(mainSource).not.toContain("'8315'");
      expect(mainSource).not.toContain('remote-debugging-port');
      expect(mainSource).toContain('guardMainWindowNavigation');
      expect(mainSource).toContain('createPendingExportRegistry');
      expect(mainSource).toContain('assertSafeElectronFetchUrl');
      expect(mainSource).toContain('assertResolvedPublicUrl');
      expect(mainSource).toContain('installScraperSessionGuards');
    });
  });

  describe('动态开发端口、/api/ 路径阻断与爬虫会话 DNS 守卫', () => {
    it('isTrustedDesktopOriginUrl 与 isAllowedMainWindowUrl 支持动态 PORT 并拒绝 /api/ 代理路径', () => {
      expect(
        isTrustedDesktopOriginUrl('http://localhost:9100/#/books', {
          isPackaged: false,
          devUrl: 'http://localhost:9100',
        }),
      ).toBe(true);
      expect(
        isTrustedDesktopOriginUrl('http://localhost:9000/api/ai/evil.example/page', {
          isPackaged: false,
          devUrl: 'http://localhost:9000',
        }),
      ).toBe(false);
      expect(
        isTrustedDesktopOriginUrl('http://localhost:9000/#/books', {
          isPackaged: false,
          devUrl: 'http://localhost:9100',
        }),
      ).toBe(false);
      expect(
        isAllowedMainWindowUrl('http://localhost:9000/api/ai/evil.example/page', {
          isDev: true,
          devUrl: 'http://localhost:9000',
        }),
      ).toBe(false);
    });

    it('爬虫会话拦截私网/本地子资源请求与 DNS 解析到内网地址的域名', async () => {
      expect(isSafeScraperRequestUrl('https://ncode.syosetu.com/n1234ab/')).toBe(true);
      expect(isSafeScraperRequestUrl('about:blank')).toBe(true);
      expect(isSafeScraperRequestUrl('http://127.0.0.1:8080/secret')).toBe(false);
      expect(isSafeScraperRequestUrl('http://169.254.169.254/latest/meta-data')).toBe(false);
      expect(isSafeScraperRequestUrl('ws://localhost:9222/json')).toBe(false);
      expect(isSafeScraperRequestUrl('file:///etc/passwd')).toBe(false);

      const rebindLookup = vi.fn((host: string) =>
        Promise.resolve(
          host === 'rebind.example.com'
            ? [{ address: '127.0.0.1', family: 4 }]
            : [{ address: '93.184.216.34', family: 4 }],
        ),
      );

      await expect(
        assertResolvedPublicUrl('https://rebind.example.com/p', rebindLookup),
      ).rejects.toThrow();
      await expect(
        assertResolvedPublicUrl('https://public.example.com/p', rebindLookup),
      ).resolves.toBeInstanceOf(URL);

      let registeredHandler:
        | ((details: { url: string }, callback: (response: { cancel?: boolean }) => void) => void)
        | undefined;
      installScraperSessionGuards(
        {
          webRequest: {
            onBeforeRequest: (handler) => {
              registeredHandler = handler;
            },
          },
        },
        rebindLookup,
      );

      const runGuard = (url: string) =>
        new Promise<{ cancel?: boolean }>((resolve) => {
          registeredHandler!({ url }, resolve);
        });

      expect((await runGuard('http://127.0.0.1:3000/api')).cancel).toBe(true);
      expect((await runGuard('https://rebind.example.com/sub.js')).cancel).toBe(true);
      expect((await runGuard('https://public.example.com/sub.js')).cancel).toBe(false);
    });

    it('createRemoteAddressGuard 在 Chromium 实际连接到私网/回环 IP 时立即告警并拒绝返回内容', () => {
      const violations: Array<{ ip: string; url: string }> = [];
      const guard = createRemoteAddressGuard((ip, url) => violations.push({ ip, url }));

      expect(
        guard.checkResponse({
          url: () => 'https://public.example.com/',
          remoteAddress: () => ({ ip: '93.184.216.34' }),
        }),
      ).toBe(true);
      expect(() => guard.assertClean()).not.toThrow();

      expect(
        guard.checkResponse({
          url: () => 'https://rebind.example.com/',
          remoteAddress: () => ({ ip: '127.0.0.1' }),
        }),
      ).toBe(false);
      expect(violations).toEqual([{ ip: '127.0.0.1', url: 'https://rebind.example.com/' }]);
      expect(() => guard.assertClean()).toThrow(/private|local/i);
    });
  });
});
