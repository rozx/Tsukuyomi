import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { ProxyService } from '../services/proxy-service';
import { isLocalHostname } from '../services/proxy-url-policy';
import {
  createValidatedPublicLookup,
  isAllowedProxyHostname,
  rewriteSafeUpstreamRedirectLocation,
} from '../../vite-plugins/dynamic-ai-proxy';
import { HttpStatusError } from '../services/proxy-fetch-plan';
import { listModels } from '../services/ai/providers/ai-sdk/models';
import { useSettingsStore } from '../stores/settings';

const APP_ORIGIN = 'https://translator.example.com';

beforeEach(() => {
  vi.stubGlobal('window', { location: new URL(APP_ORIGIN) });
  const settings = useSettingsStore();
  settings.settings.proxyEnabled = true;
  settings.settings.proxyUrl = 'https://cors.rozx.moe/?{url}';
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('CORS 请求路由', () => {
  it.each([
    '/api/ai/vendor.example.com/v1/models',
    './api/models',
    'api/models',
    'https://translator.example.com/api/ai/vendor.example.com/v1/models',
  ])('同源 AI 请求不转发到外部 CORS 代理：%s', (url) => {
    expect(ProxyService.getProxiedUrlForAI(url)).toBe(url);
  });

  it.each([
    'http://localhost:11434/v1/models',
    'http://localhost.:11434/v1/models',
    'http://model.localhost:11434/v1/models',
    'http://127.0.0.1:1234/v1/models',
    'http://127.0.0.2:1234/v1/models',
    'http://0.0.0.0:1234/v1/models',
    'http://0.1.2.3:1234/v1/models',
    'http://100.64.0.1:1234/v1/models',
    'http://100.127.255.254:1234/v1/models',
    'http://[::ffff:100.64.0.1]:1234/v1/models',
    'http://[::1]:1234/v1/models',
    'http://[::]:1234/v1/models',
    'http://[::ffff:127.0.0.1]:1234/v1/models',
    'http://[::ffff:192.168.1.2]:1234/v1/models',
    'http://10.0.0.2:1234/v1/models',
    'http://172.16.0.2:1234/v1/models',
    'http://172.31.255.254:1234/v1/models',
    'http://192.168.1.2:1234/v1/models',
    'http://169.254.1.2:1234/v1/models',
    'http://[fd00::2]:1234/v1/models',
    'http://[fe80::2]:1234/v1/models',
    'http://model.local:1234/v1/models',
  ])('本机和局域网 AI 请求不交给外部代理：%s', (url) => {
    expect(ProxyService.getProxiedUrlForAI(url)).toBe(url);
  });

  it.each([
    '/api/pages/article',
    './article',
    'https://translator.example.com/article',
    'http://localhost:8080/article',
    'http://192.168.1.2/article',
  ])('同源和本地网页抓取也直接请求：%s', (url) => {
    expect(ProxyService.getProxiedUrl(url)).toBe(url);
  });

  it('本地网页请求失败时，不再发送给远程 Firecrawl', async () => {
    const error = new HttpStatusError(403);
    const firecrawl = vi.fn(() => Promise.resolve('remote'));
    await expect(
      ProxyService.executeWithAutoSwitch(
        'http://localhost:8080/article',
        () => Promise.reject(error),
        { firecrawl },
      ),
    ).rejects.toBe(error);
    expect(firecrawl).not.toHaveBeenCalled();
  });

  it('Electron 的 file 页面仍保留公网抓取的 Firecrawl 回退', async () => {
    vi.stubGlobal('window', {
      location: new URL('file:///app/index.html'),
      electronAPI: { isElectron: true },
    });
    const firecrawl = vi.fn(() => Promise.resolve('remote'));
    expect(
      await ProxyService.executeWithAutoSwitch(
        'https://kakuyomu.jp/works/1',
        () => Promise.reject(new HttpStatusError(403)),
        { firecrawl },
      ),
    ).toBe('remote');
    expect(firecrawl).toHaveBeenCalledOnce();
  });

  it.each([
    'https://api.example.com/v1/models',
    'https://localhost.example.com/v1/models',
    'http://172.15.0.2/v1/models',
    'http://172.32.0.2/v1/models',
    'http://100.63.0.1/v1/models',
    'http://100.128.0.1/v1/models',
    'http://192.169.1.2/v1/models',
    'http://[2001:4860::1]/v1/models',
    'http://[::ffff:8.8.8.8]/v1/models',
    'https://translator.example.com:8443/v1/models',
    'http://translator.example.com/v1/models',
    '//api.example.com/v1/models',
  ])('公网目标仍遵循启用的 CORS 代理配置：%s', (url) => {
    const proxied = ProxyService.getProxiedUrlForAI(url);
    expect(proxied).toMatch(/^https:\/\/cors\.rozx\.moe\/\?/);
    expect(decodeURIComponent(proxied.split('?')[1]!)).toBe(url);
  });

  it('模型关闭代理时，公网 AI 请求直接发送', () => {
    const url = 'https://api.example.com/v1/models';
    expect(ProxyService.getProxiedUrlForAI(url, false)).toBe(url);
  });

  it('全局关闭代理时，公网 AI 请求直接发送', () => {
    useSettingsStore().settings.proxyEnabled = false;
    const url = 'https://api.example.com/v1/models';
    expect(ProxyService.getProxiedUrlForAI(url)).toBe(url);
  });

  it('Electron 的公网 AI 请求直接发送', () => {
    vi.stubGlobal('window', {
      location: new URL('file:///app/index.html'),
      electronAPI: { isElectron: true },
    });
    const url = 'https://api.example.com/v1/models';
    expect(ProxyService.getProxiedUrlForAI(url, true)).toBe(url);
  });

  it.each(['data:application/json,{}', 'blob:https://translator.example.com/test', 'http://['])(
    '不把非 HTTP 或无效目标转发给代理：%s',
    (url) => {
      expect(ProxyService.getProxiedUrlForAI(url)).toBe(url);
    },
  );

  it('模型列表通过同源 /api/ 请求时，SDK 规范化的绝对 URL 仍直接发送', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'test-model' }] })));
    const models = await listModels('openai', {
      apiKey: 'fixture-key',
      baseUrl: '/api/ai/vendor.example.com/v1',
      useCorsProxy: true,
    });
    expect(models).toMatchObject([{ id: 'test-model' }]);
    expect(fetch).toHaveBeenCalledWith(
      'https://translator.example.com/api/ai/vendor.example.com/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer fixture-key' }),
      }),
    );
  });

  it('isLocalHostname 按字节精确识别裸 IPv6、非规范写法与内嵌 IPv4 私网地址', () => {
    for (const priv of [
      '::1',
      '::',
      '0:0:0:0:0:0:0:1',
      '0000::1',
      '0:0:0:0:0:0:0:0',
      'fe80::1',
      'fe80::1%en0',
      'fc00::1',
      'fd12:3456::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '0:0:0:0:0:ffff:0a00:0001',
      '::ffff:0:127.0.0.1',
      '::127.0.0.1',
      '64:ff9b::127.0.0.1',
      '2002:7f00:0001::1',
      '::ffff:10.0.0.5',
      '0177.0.0.1',
      '2130706433',
    ]) {
      expect(isLocalHostname(priv), `should classify ${priv} as local/private`).toBe(true);
    }
    expect(isLocalHostname('93.184.216.34')).toBe(false);
    expect(isLocalHostname('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
    expect(isLocalHostname('::ffff:8.8.8.8')).toBe(false);
  });

  it('dynamicAIProxy 基于完整上游请求 URL 重写同源 3xx Location 并拦截跨源/私网重定向', () => {
    expect(
      rewriteSafeUpstreamRedirectLocation('/v1/models/', 'https://api.openai.com/v1/models'),
    ).toBe('/api/ai/api.openai.com/v1/models/');
    expect(
      rewriteSafeUpstreamRedirectLocation(
        'https://api.openai.com/v1/models?x=1',
        'https://api.openai.com/v1/models',
      ),
    ).toBe('/api/ai/api.openai.com/v1/models?x=1');
    // 路径相对 Location（如 `next`）基于完整上游路径解析，绝不错误落回根路径切到其他租户
    expect(
      rewriteSafeUpstreamRedirectLocation(
        'next',
        'https://gateway.example.com/tenant-a/v1/chat/completions',
      ),
    ).toBe('/api/ai/gateway.example.com/tenant-a/v1/chat/next');
    // 根相对路径企图切换到另一上游主机时，被牢牢锁定在原上游前缀下
    expect(
      rewriteSafeUpstreamRedirectLocation(
        '/api/ai/victim.example.com/v1',
        'https://evil.example.com/v1/models',
      ),
    ).toBe('/api/ai/evil.example.com/api/ai/victim.example.com/v1');
    expect(
      rewriteSafeUpstreamRedirectLocation(
        'https://attacker.example/steal',
        'https://api.openai.com/v1/models',
      ),
    ).toBeNull();
    expect(
      rewriteSafeUpstreamRedirectLocation(
        'http://127.0.0.1:8080/internal',
        'https://api.openai.com/v1/models',
      ),
    ).toBeNull();
  });

  it('dynamicAIProxy 规范化校验权威段并经 Agent lookup 绑定已校验公网 IP', async () => {
    for (const bad of [
      '127.0.0.1',
      'localhost',
      '169.254.169.254',
      '10.0.0.1',
      '100.64.0.1',
      'service.local:8443',
      'app.localhost:8080',
      '127.1:443',
      '0177.0.0.1',
      '[::1]:8080',
      'user@api.openai.com',
    ]) {
      expect(isAllowedProxyHostname(bad), `should reject ${bad}`).toBe(false);
    }
    expect(isAllowedProxyHostname('api.openai.com')).toBe(true);
    expect(isAllowedProxyHostname('api.openai.com:443')).toBe(true);

    const lookup = vi.fn((host: string) =>
      Promise.resolve(
        host === 'internal.corp.example'
          ? [{ address: '10.0.0.8', family: 4 }]
          : [{ address: '104.18.7.192', family: 4 }],
      ),
    );
    const agentLookup = createValidatedPublicLookup(lookup);

    await expect(
      new Promise((resolve, reject) => {
        agentLookup('internal.corp.example', {}, (err, address, family) => {
          if (err) reject(err);
          else resolve({ address, family });
        });
      }),
    ).rejects.toThrow(/private|local/i);

    await expect(
      new Promise((resolve, reject) => {
        agentLookup('api.openai.com', {}, (err, address, family) => {
          if (err) reject(err);
          else resolve({ address, family });
        });
      }),
    ).resolves.toEqual({ address: '104.18.7.192', family: 4 });

    await expect(
      new Promise((resolve, reject) => {
        agentLookup('api.openai.com', { all: true }, (err, records) => {
          if (err) reject(err);
          else resolve(records);
        });
      }),
    ).resolves.toEqual([{ address: '104.18.7.192', family: 4 }]);
  });
});
