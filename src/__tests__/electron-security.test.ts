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
    it('按目标选路、多公网 IP 回退、上游代理拒绝不回退 DIRECT、延迟 DNS POST 完整流式转发与上限拦截', async () => {
      const { createScraperPinningProxy } =
        await import('../../src-electron/scraper-pinning-proxy');
      const { createServer: createNetServer, connect: netConnect } = await import('node:net');
      const { createServer: createHttpServer, request: httpRequest } = await import('node:http');
      const { EventEmitter } = await import('node:events');

      const testSockets = new Set<{ destroy: () => void }>();
      const trackSocket = <
        T extends { destroy: () => void; once: (ev: string, fn: () => void) => unknown },
      >(
        s: T,
      ): T => {
        testSockets.add(s);
        s.once('close', () => testSockets.delete(s));
        return s;
      };

      const echoServer = createNetServer((sock) => {
        trackSocket(sock);
        sock.once('data', (chunk) => {
          sock.end(Buffer.concat([Buffer.from('ECHO:'), chunk]));
        });
      });
      await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
      const echoPort = (echoServer.address() as { port: number }).port;

      // 模拟上游 HTTP 源站：记录收到请求数、虚拟主机 Host、POST body、hop-by-hop 响应头与提前断连场景
      let slowUpstreamAborted = false;
      let resetOnceHits = 0;
      const mockHttpOrigin = createHttpServer((req, res) => {
        if (req.url === '/slow') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          req.on('close', () => {
            slowUpstreamAborted = true;
          });
          return;
        }
        if (req.url === '/reset-after-body') {
          resetOnceHits += 1;
          req.resume();
          req.once('end', () => req.socket.destroy());
          return;
        }
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          res.writeHead(200, {
            'content-type': 'text/plain',
            connection: 'keep-alive, x-custom-hop',
            'x-custom-hop': 'should-strip',
          });
          const bodyText = Buffer.concat(chunks).toString('utf8');
          res.end(`HOST=${req.headers.host};PATH=${req.url};BODY=${bodyText}`);
        });
      });
      await new Promise<void>((resolve) => mockHttpOrigin.listen(0, '127.0.0.1', resolve));
      const mockHttpPort = (mockHttpOrigin.address() as { port: number }).port;

      // 模拟上游企业 HTTP 代理：放行 :443（回声）与 :80（透传至 mockHttpOrigin），支持 403/511 策略拒绝
      const upstreamProxyConnectLines: string[] = [];
      let nextProxyDenyStatus: number | null = null;
      const mockCorpProxy = createNetServer((sock) => {
        trackSocket(sock);
        sock.once('data', (chunk) => {
          const firstLine = chunk.toString('latin1').split('\r\n')[0] ?? '';
          upstreamProxyConnectLines.push(firstLine);
          if (nextProxyDenyStatus !== null) {
            const code = nextProxyDenyStatus;
            nextProxyDenyStatus = null;
            sock.end(
              code === 511
                ? 'HTTP/1.1 511 Network Authentication Required\r\n\r\n'
                : `HTTP/1.1 ${code} Forbidden\r\n\r\n`,
            );
            return;
          }
          sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (firstLine.includes(':80 ')) {
            const upstream = trackSocket(netConnect({ host: '127.0.0.1', port: mockHttpPort }));
            sock.pipe(upstream);
            upstream.pipe(sock);
            sock.on('error', () => upstream.destroy());
            upstream.on('error', () => sock.destroy());
            sock.once('close', () => upstream.destroy());
            upstream.once('close', () => sock.destroy());
            return;
          }
          sock.once('data', (inner) => sock.end(Buffer.concat([Buffer.from('VIA_PROXY:'), inner])));
        });
      });
      await new Promise<void>((resolve) => mockCorpProxy.listen(0, '127.0.0.1', resolve));
      const corpProxyPort = (mockCorpProxy.address() as { port: number }).port;

      const dialedTargets: Array<{ host: string; port: number; family?: number }> = [];
      let stalledDialDestroyed = false;
      const slowDnsDeferred = Promise.withResolvers<Array<{ address: string; family: number }>>();

      const proxy = await createScraperPinningProxy({
        maxRequestBodyBytes: 1024,
        lookupFn: (host) => {
          if (host === 'fallback.example.com') {
            return Promise.resolve([
              { address: '2001:4860:4860::8888', family: 6 },
              { address: '93.184.216.34', family: 4 },
            ]);
          }
          if (host === 'dual-http.example.com') {
            return Promise.resolve([
              { address: '93.184.216.34', family: 4 },
              { address: '93.184.216.35', family: 4 },
            ]);
          }
          if (host === 'delayed-post.example.com') {
            return new Promise((resolve) =>
              setTimeout(() => resolve([{ address: '93.184.216.34', family: 4 }]), 20),
            );
          }
          if (
            host === 'public.example.com' ||
            host === 'corp.example.com' ||
            host === 'corp-denied.example.com' ||
            host === 'socks-only.example.com' ||
            host === 'stalled-dial.example.com'
          ) {
            return Promise.resolve([
              {
                address: host === 'stalled-dial.example.com' ? '93.184.216.99' : '93.184.216.34',
                family: 4,
              },
            ]);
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
          const targetHost = new URL(targetUrl).hostname;
          if (targetHost === 'corp.example.com') {
            return Promise.resolve(`PROXY 127.0.0.1:${corpProxyPort}`);
          }
          if (targetHost === 'corp-denied.example.com') {
            return Promise.resolve(`PROXY 127.0.0.1:${corpProxyPort}; DIRECT`);
          }
          if (targetHost === 'socks-only.example.com') {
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
          // 模拟挂起的 TCP 拨号，验证客户端取消明文 HTTP 请求时立刻销毁在途 socket 而非等 30s 超时
          if (opts.host === '93.184.216.99') {
            const state = { destroyed: false };
            const fake = Object.assign(new EventEmitter(), {
              get destroyed() {
                return state.destroyed;
              },
              destroy() {
                state.destroyed = true;
                stalledDialDestroyed = true;
                fake.emit('close');
                return fake;
              },
            });
            return fake as unknown as ReturnType<typeof netConnect>;
          }
          if (opts.host === '127.0.0.1' && opts.port === corpProxyPort) {
            return netConnect({ host: '127.0.0.1', port: corpProxyPort });
          }
          if (opts.port === 80) {
            return netConnect({ host: '127.0.0.1', port: mockHttpPort });
          }
          return netConnect({ host: '127.0.0.1', port: echoPort });
        },
      });

      const sendRawConnect = (authority: string, innerPayload?: string) =>
        new Promise<string>((resolve, reject) => {
          const sock = netConnect({ host: '127.0.0.1', port: proxy.port }, () => {
            sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
          });
          let established = false;
          let buf = '';
          sock.on('data', (chunk) => {
            const str = chunk.toString('utf8');
            if (innerPayload && !established && str.includes('200 Connection Established')) {
              established = true;
              sock.write(innerPayload);
              return;
            }
            buf += str;
          });
          sock.on('end', () => resolve(buf));
          sock.on('error', reject);
        });

      const sendPlainHttp = (
        method: string,
        url: string,
        hostHeader: string,
        body?: string,
        omitContentLength?: boolean,
      ) =>
        new Promise<{ status: number; body: string; headers: Record<string, unknown> }>(
          (resolve, reject) => {
            const headers: Record<string, string | number> = { host: hostHeader };
            if (body !== undefined && !omitContentLength) {
              headers['content-length'] = Buffer.byteLength(body);
            }
            const req = httpRequest(
              { host: '127.0.0.1', port: proxy.port, method, path: url, headers },
              (res) => {
                let text = '';
                res.on('data', (c) => (text += String(c)));
                res.on('end', () =>
                  resolve({ status: res.statusCode ?? 0, body: text, headers: res.headers }),
                );
              },
            );
            req.on('error', reject);
            if (body !== undefined) req.write(body);
            req.end();
          },
        );

      try {
        // 1. 非规范 IPv6 回环/映射写法与 DNS 重绑定目标零建连直接 403
        for (const bad of [
          '[0:0:0:0:0:0:0:1]:443',
          '[::ffff:7f00:1]:443',
          'rebind.example.com:443',
        ]) {
          expect(await sendRawConnect(bad)).toContain('403 Forbidden');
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
        expect(await sendRawConnect('fallback.example.com:443', 'PING')).toContain('ECHO:PING');
        expect(dialedTargets.map((t) => t.host)).toEqual(['2001:4860:4860::8888', '93.184.216.34']);

        // 4. 上游 HTTP 代理：CONNECT 仅发公网 IP；代理返回 403 策略拒绝绝不回退 DIRECT；SOCKS5 拒绝
        expect(await sendRawConnect('corp.example.com:443', 'HELLO')).toContain('VIA_PROXY:HELLO');
        expect(upstreamProxyConnectLines[0]).toBe('CONNECT 93.184.216.34:443 HTTP/1.1');

        const dialsBeforeDeny = dialedTargets.length;
        nextProxyDenyStatus = 403;
        expect(await sendRawConnect('corp-denied.example.com:443')).toContain('403 Forbidden');
        nextProxyDenyStatus = 511;
        expect(await sendRawConnect('corp-denied.example.com:443')).toContain('511');
        // 只连接了代理，403 与 511 均绝未回退直连 93.184.216.34
        expect(dialedTargets.slice(dialsBeforeDeny).map((d) => d.host)).toEqual([
          '127.0.0.1',
          '127.0.0.1',
        ]);

        expect(await sendRawConnect('socks-only.example.com:443')).toContain('403 Forbidden');

        // 5. 明文 HTTP 经上游代理通过 CONNECT 隧道发送 origin-form，虚拟主机收到原始 Host 头而非 IP
        const corpHttp = await sendPlainHttp(
          'GET',
          'http://corp.example.com/ch/1',
          'corp.example.com',
        );
        expect(corpHttp.status).toBe(200);
        expect(corpHttp.body).toBe('HOST=corp.example.com;PATH=/ch/1;BODY=');
        expect(corpHttp.headers['x-custom-hop']).toBeUndefined();
        expect(upstreamProxyConnectLines).toContain('CONNECT 93.184.216.34:80 HTTP/1.1');

        // 6. 20ms 延迟 DNS 下 POST 已到达请求体完整送达上游（绝不被 req.complete 丢弃）
        const delayedPost = await sendPlainHttp(
          'POST',
          'http://delayed-post.example.com/submit',
          'delayed-post.example.com',
          'hello',
        );
        expect(delayedPost.status).toBe(200);
        expect(delayedPost.body).toBe('HOST=delayed-post.example.com;PATH=/submit;BODY=hello');

        // 7. 超过 maxRequestBodyBytes（含 chunked 无 Content-Length）立即返回 413 防内存耗尽
        const oversize = await sendPlainHttp(
          'POST',
          'http://public.example.com/upload',
          'public.example.com',
          'x'.repeat(2048),
          true,
        );
        expect(oversize.status).toBe(413);

        // 8. 非幂等 POST 发出后源站在响应头前断连返回 502，且绝不重试第二条 IP
        const resetPost = await sendPlainHttp(
          'POST',
          'http://dual-http.example.com/reset-after-body',
          'dual-http.example.com',
          'commit-once',
        );
        expect(resetPost.status).toBe(502);
        expect(resetOnceHits).toBe(1);

        // 8b. 客户端在明文 HTTP 拨号阶段提前取消连接时，立即销毁在途 upstream socket（不等 30s 超时）
        const cancelledReq = httpRequest({
          host: '127.0.0.1',
          port: proxy.port,
          method: 'GET',
          path: 'http://stalled-dial.example.com/cancel',
          headers: { host: 'stalled-dial.example.com' },
        });
        cancelledReq.on('error', () => {
          /* 客户端主动取消 */
        });
        cancelledReq.end();
        await new Promise((r) => setTimeout(r, 25));
        cancelledReq.destroy();
        await new Promise((r) => setTimeout(r, 30));
        expect(stalledDialDestroyed).toBe(true);

        // 9. 发起慢明文 HTTP 请求后调用 close() 立即中止上游请求不泄漏连接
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
        for (const s of testSockets) s.destroy();
        testSockets.clear();
        mockHttpOrigin.closeAllConnections?.();
        await new Promise<void>((resolve) => echoServer.close(() => resolve()));
        await new Promise<void>((resolve) => mockCorpProxy.close(() => resolve()));
        await new Promise<void>((resolve) => mockHttpOrigin.close(() => resolve()));
      }
    });
  });

  describe('云同步 safeStorage IPC 守卫（createCloudVaultKeyHandlers）', () => {
    it('拒绝非受信任发送者、排除 Linux basic_text 降级、仅放行 32 字节 Base64 DEK 并优雅处理解密失败', async () => {
      const { createCloudVaultKeyHandlers } = await import('../../src-electron/safe-storage-guard');
      let trusted = true;
      let available = true;
      let backend = 'gnome_libsecret';
      let decryptShouldThrow = false;

      const handlers = createCloudVaultKeyHandlers({
        isTrusted: () => trusted,
        safeStorage: {
          isEncryptionAvailable: () => available,
          getSelectedStorageBackend: () => backend,
          encryptString: (plain) => Buffer.from(`sealed:${plain}`, 'utf8'),
          decryptString: (buf) => {
            if (decryptShouldThrow) throw new Error('keychain locked');
            const text = buf.toString('utf8');
            if (!text.startsWith('sealed:')) throw new Error('invalid');
            return text.slice('sealed:'.length);
          },
        },
      });

      const dummyEvent = {};
      const validDek = Buffer.alloc(32, 0xab).toString('base64');

      // 1. 正常可用后端支持 32 字节密钥加解密往返
      expect(handlers.isAvailable(dummyEvent)).toBe(true);
      const sealed = handlers.encrypt(dummyEvent, validDek);
      expect(typeof sealed).toBe('string');
      expect(sealed).not.toContain(validDek);
      expect(handlers.decrypt(dummyEvent, sealed!)).toBe(validDek);

      // 2. 拒绝非 32 字节或非法 Base64 载荷
      expect(() => handlers.encrypt(dummyEvent, Buffer.alloc(16, 1).toString('base64'))).toThrow();
      expect(() => handlers.encrypt(dummyEvent, 'not!valid!base64')).toThrow();
      expect(() => handlers.encrypt(dummyEvent, 'x'.repeat(200))).toThrow();

      // 3. Linux basic_text 明文回退或不可用时报告不可用并返回 null
      backend = 'basic_text';
      expect(handlers.isAvailable(dummyEvent)).toBe(false);
      expect(handlers.encrypt(dummyEvent, validDek)).toBeNull();
      expect(handlers.decrypt(dummyEvent, sealed!)).toBeNull();

      backend = 'kwallet6';
      available = false;
      expect(handlers.isAvailable(dummyEvent)).toBe(false);
      available = true;

      // 4. OS 钥匙串解密失败或密文损坏时返回 null（不抛未捕获异常）
      decryptShouldThrow = true;
      expect(handlers.decrypt(dummyEvent, sealed!)).toBeNull();
      decryptShouldThrow = false;
      expect(handlers.decrypt(dummyEvent, Buffer.from('garbage').toString('base64'))).toBeNull();

      // 5. 非受信任发送者一律拒绝
      trusted = false;
      expect(() => handlers.isAvailable(dummyEvent)).toThrow(/Untrusted/i);
      expect(() => handlers.encrypt(dummyEvent, validDek)).toThrow(/Untrusted/i);
      expect(() => handlers.decrypt(dummyEvent, sealed!)).toThrow(/Untrusted/i);
    });

    it('electron-main.ts 注册了 registerCloudSafeStorageIpc', () => {
      const mainSource = readFileSync(
        resolve(__dirname, '../../src-electron/electron-main.ts'),
        'utf8',
      );
      expect(mainSource).toContain('registerCloudSafeStorageIpc');
    });
  });
});
