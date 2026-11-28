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

    it('parsePacRoutes 正确解析路由，createRemoteAddressGuard 仅放行受控代理端口并阻断其他私网地址', async () => {
      const { parsePacRoutes } = await import('../../src-electron/electron-security');

      expect(parsePacRoutes('DIRECT')).toEqual([{ type: 'direct' }]);
      expect(parsePacRoutes('PROXY 127.0.0.1:7890; SOCKS5 localhost:1080; DIRECT')).toEqual([
        { type: 'http-proxy', host: '127.0.0.1', port: 7890 },
        { type: 'unsupported', scheme: 'SOCKS5' },
        { type: 'direct' },
      ]);

      const violations: Array<{ ip: string; url: string }> = [];
      const guard = createRemoteAddressGuard({
        allowedProxyEndpoints: new Set(['127.0.0.1:51234']),
        onViolation: (ip, url) => violations.push({ ip, url }),
      });

      // 直连公网 IP 与本进程受控固定代理端口放行
      expect(
        guard.checkResponse({
          url: () => 'https://public.example.com/',
          remoteAddress: () => ({ ip: '93.184.216.34', port: 443 }),
        }),
      ).toBe(true);
      expect(
        guard.checkResponse({
          url: () => 'https://ncode.syosetu.com/',
          remoteAddress: () => ({ ip: '127.0.0.1', port: 51234 }),
        }),
      ).toBe(true);
      expect(() => guard.assertClean()).not.toThrow();

      // 绕过代理直连其他私网/本机端口立即阻断
      expect(
        guard.checkResponse({
          url: () => 'https://rebind.example.com/',
          remoteAddress: () => ({ ip: '127.0.0.1', port: 8080 }),
        }),
      ).toBe(false);
      expect(violations).toEqual([{ ip: '127.0.0.1', url: 'https://rebind.example.com/' }]);
      expect(() => guard.assertClean()).toThrow(/private|local/i);
    });
  });

  describe('createScraperPinningProxy', () => {
    it('按目标选路、多公网 IP 回退、上游 HTTP 代理锁定公网 IP、拒绝非规范 IPv6 与提前 RST 不崩溃', async () => {
      const { createScraperPinningProxy } =
        await import('../../src-electron/scraper-pinning-proxy');
      const { createServer: createNetServer, connect: netConnect } = await import('node:net');
      const { createServer: createHttpServer, request: httpRequest } = await import('node:http');
      const { EventEmitter } = await import('node:events');

      const echoServer = createNetServer((sock) => {
        sock.once('data', (chunk) => {
          sock.end(Buffer.concat([Buffer.from('ECHO:'), chunk]));
        });
      });
      await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
      const echoPort = (echoServer.address() as { port: number }).port;

      // 模拟上游企业 HTTP 代理，记录其收到的 CONNECT 目标是否为已校验的公网 IP 而非域名
      const upstreamProxyConnectLines: string[] = [];
      const mockCorpProxy = createNetServer((sock) => {
        sock.once('data', (chunk) => {
          const firstLine = chunk.toString('latin1').split('\r\n')[0] ?? '';
          upstreamProxyConnectLines.push(firstLine);
          sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          sock.once('data', (inner) => sock.end(Buffer.concat([Buffer.from('VIA_PROXY:'), inner])));
        });
      });
      await new Promise<void>((resolve) => mockCorpProxy.listen(0, '127.0.0.1', resolve));
      const corpProxyPort = (mockCorpProxy.address() as { port: number }).port;

      // 模拟上游 HTTP 源站，含 hop-by-hop 响应头（transfer-encoding/connection）与慢响应取消测试
      let slowUpstreamAborted = false;
      const mockHttpOrigin = createHttpServer((req, res) => {
        if (req.url === '/slow') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          req.on('close', () => {
            slowUpstreamAborted = true;
          });
          return;
        }
        res.writeHead(200, {
          'content-type': 'text/plain',
          connection: 'keep-alive, x-custom-hop',
          'x-custom-hop': 'should-strip',
        });
        res.end(`HOST=${req.headers.host};PATH=${req.url}`);
      });
      await new Promise<void>((resolve) => mockHttpOrigin.listen(0, '127.0.0.1', resolve));
      const mockHttpPort = (mockHttpOrigin.address() as { port: number }).port;

      const dialedTargets: Array<{ host: string; port: number; family?: number }> = [];
      const httpTargets: Array<{ host: string; port: number; path: string }> = [];
      const slowDnsDeferred = Promise.withResolvers<Array<{ address: string; family: number }>>();

      const proxy = await createScraperPinningProxy({
        lookupFn: (host) => {
          if (host === 'fallback.example.com') {
            return Promise.resolve([
              { address: '2001:4860:4860::8888', family: 6 },
              { address: '93.184.216.34', family: 4 },
            ]);
          }
          if (
            host === 'public.example.com' ||
            host === 'corp.example.com' ||
            host === 'socks-only.example.com'
          ) {
            return Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
          }
          if (host === 'slow-dns.example.com') {
            return slowDnsDeferred.promise;
          }
          if (host === 'rebind.example.com') {
            return Promise.resolve([{ address: '0:0:0:0:0:ffff:7f00:1', family: 6 }]);
          }
          return Promise.resolve([]);
        },
        resolveProxyFn: (targetUrl) => {
          if (targetUrl.includes('corp.example.com')) {
            return Promise.resolve(`PROXY 127.0.0.1:${corpProxyPort}`);
          }
          if (targetUrl.includes('socks-only.example.com')) {
            return Promise.resolve('SOCKS5 127.0.0.1:1080');
          }
          return Promise.resolve('DIRECT');
        },
        connectFn: (opts) => {
          dialedTargets.push(opts);
          // 模拟首条 IPv6 地址不可达（ENETUNREACH），验证自动回退至第二条已校验公网 IPv4
          if (opts.host === '2001:4860:4860::8888') {
            const state = { destroyed: false };
            const fake = Object.assign(new EventEmitter(), {
              get destroyed() {
                return state.destroyed;
              },
              destroy() {
                state.destroyed = true;
                return fake;
              },
            });
            queueMicrotask(() =>
              fake.emit('error', Object.assign(new Error('ENETUNREACH'), { code: 'ENETUNREACH' })),
            );
            return fake as unknown as ReturnType<typeof netConnect>;
          }
          if (opts.host === '127.0.0.1' && opts.port === corpProxyPort) {
            return netConnect({ host: '127.0.0.1', port: corpProxyPort });
          }
          return netConnect({ host: '127.0.0.1', port: echoPort });
        },
        httpRequestFn: (opts, cb) => {
          httpTargets.push({
            host: String(opts.host ?? ''),
            port: Number(opts.port ?? 0),
            path: String(opts.path ?? ''),
          });
          return httpRequest(
            {
              host: '127.0.0.1',
              port: mockHttpPort,
              ...(opts.path ? { path: opts.path } : {}),
              ...(opts.headers ? { headers: opts.headers } : {}),
            },
            cb,
          );
        },
      });

      try {
        // 1. 非规范 IPv6 回环/映射写法与 DNS 重绑定目标零建连直接 403
        for (const badAuthority of [
          '[0:0:0:0:0:0:0:1]:443',
          '[::ffff:7f00:1]:443',
          'rebind.example.com:443',
        ]) {
          const blocked = await new Promise<string>((resolve, reject) => {
            const sock = netConnect({ host: '127.0.0.1', port: proxy.port }, () => {
              sock.write(`CONNECT ${badAuthority} HTTP/1.1\r\nHost: ${badAuthority}\r\n\r\n`);
            });
            let buf = '';
            sock.on('data', (d) => (buf += d.toString('utf8')));
            sock.on('end', () => resolve(buf));
            sock.on('error', reject);
          });
          expect(blocked).toContain('403 Forbidden');
        }
        expect(dialedTargets).toHaveLength(0);

        // 2. DNS 查询期间客户端强行 reset（RST）不会抛出未捕获异常导致进程崩溃
        const rstSock = netConnect({ host: '127.0.0.1', port: proxy.port }, () => {
          rstSock.write(
            'CONNECT slow-dns.example.com:443 HTTP/1.1\r\nHost: slow-dns.example.com:443\r\n\r\n',
          );
          setTimeout(() => rstSock.resetAndDestroy(), 10);
        });
        rstSock.on('error', () => {
          /* 主动 RST */
        });
        await new Promise((r) => setTimeout(r, 30));
        slowDnsDeferred.resolve([{ address: '93.184.216.34', family: 4 }]);
        await new Promise((r) => setTimeout(r, 20));

        // 3. 多公网地址回退：首个 IPv6 ENETUNREACH 自动回退到第二个已校验公网 IPv4
        const fallbackRes = await new Promise<string>((resolve, reject) => {
          const sock = netConnect({ host: '127.0.0.1', port: proxy.port }, () => {
            sock.write(
              'CONNECT fallback.example.com:443 HTTP/1.1\r\nHost: fallback.example.com:443\r\n\r\n',
            );
          });
          let established = false;
          let payload = '';
          sock.on('data', (chunk) => {
            const str = chunk.toString('utf8');
            if (!established && str.includes('200 Connection Established')) {
              established = true;
              sock.write('PING');
              return;
            }
            payload += str;
          });
          sock.on('end', () => resolve(payload));
          sock.on('error', reject);
        });
        expect(fallbackRes).toContain('ECHO:PING');
        expect(dialedTargets.map((t) => t.host)).toEqual(['2001:4860:4860::8888', '93.184.216.34']);

        // 4. 按目标实时路由到上游企业 HTTP 代理时，CONNECT 仅发送校验后的公网 IP 而非域名
        const corpRes = await new Promise<string>((resolve, reject) => {
          const sock = netConnect({ host: '127.0.0.1', port: proxy.port }, () => {
            sock.write(
              'CONNECT corp.example.com:443 HTTP/1.1\r\nHost: corp.example.com:443\r\n\r\n',
            );
          });
          let established = false;
          let payload = '';
          sock.on('data', (chunk) => {
            const str = chunk.toString('utf8');
            if (!established && str.includes('200 Connection Established')) {
              established = true;
              sock.write('HELLO');
              return;
            }
            payload += str;
          });
          sock.on('end', () => resolve(payload));
          sock.on('error', reject);
        });
        expect(corpRes).toContain('VIA_PROXY:HELLO');
        expect(upstreamProxyConnectLines).toEqual(['CONNECT 93.184.216.34:443 HTTP/1.1']);

        // 4b. 仅配置 SOCKS5 等无法在上游固定公网 IP 的代理路由时明确返回 403 拒绝
        const socksBlocked = await new Promise<string>((resolve, reject) => {
          const sock = netConnect({ host: '127.0.0.1', port: proxy.port }, () => {
            sock.write(
              'CONNECT socks-only.example.com:443 HTTP/1.1\r\nHost: socks-only.example.com:443\r\n\r\n',
            );
          });
          let buf = '';
          sock.on('data', (d) => (buf += d.toString('utf8')));
          sock.on('end', () => resolve(buf));
          sock.on('error', reject);
        });
        expect(socksBlocked).toContain('403 Forbidden');

        // 5. 明文 HTTP 固定公网 IP 转发、剥离自定义 hop-by-hop 头，且不泄露私网
        const okHttp = await new Promise<{
          status: number;
          body: string;
          headers: Record<string, unknown>;
        }>((resolve, reject) => {
          const req = httpRequest(
            {
              host: '127.0.0.1',
              port: proxy.port,
              method: 'GET',
              path: 'http://public.example.com/ch/1',
              headers: { host: 'public.example.com' },
            },
            (res) => {
              let body = '';
              res.on('data', (c) => (body += String(c)));
              res.on('end', () =>
                resolve({ status: res.statusCode ?? 0, body, headers: res.headers }),
              );
            },
          );
          req.on('error', reject);
          req.end();
        });
        expect(okHttp.status).toBe(200);
        expect(okHttp.body).toBe('HOST=public.example.com;PATH=/ch/1');
        expect(okHttp.headers['x-custom-hop']).toBeUndefined();
        expect(httpTargets[0]).toEqual({ host: '93.184.216.34', port: 80, path: '/ch/1' });

        // 6. 发起慢明文 HTTP 请求后调用 close() 立即中止上游请求不泄漏连接
        const slowReq = httpRequest({
          host: '127.0.0.1',
          port: proxy.port,
          method: 'GET',
          path: 'http://public.example.com/slow',
          headers: { host: 'public.example.com' },
        });
        slowReq.on('error', () => {
          /* close() 预期中止 */
        });
        slowReq.end();
        await new Promise((r) => setTimeout(r, 30));
        await proxy.close();
        await new Promise((r) => setTimeout(r, 30));
        expect(slowUpstreamAborted).toBe(true);
      } finally {
        await proxy.close();
        mockHttpOrigin.closeAllConnections?.();
        await new Promise<void>((resolve) => echoServer.close(() => resolve()));
        await new Promise<void>((resolve) => mockCorpProxy.close(() => resolve()));
        await new Promise<void>((resolve) => mockHttpOrigin.close(() => resolve()));
      }
    });
  });
});
