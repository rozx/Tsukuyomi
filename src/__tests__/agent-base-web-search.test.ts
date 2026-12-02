import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import axios, { AxiosError, AxiosHeaders } from 'axios';
import { GlobalConfig } from 'src/services/global-config-cache';
import { FirecrawlClient } from 'src/services/firecrawl/firecrawl-client';
import {
  FirecrawlEmptyContentError,
  FirecrawlError,
  FirecrawlQuotaError,
  FirecrawlRateLimitError,
  FirecrawlTargetError,
} from 'src/services/firecrawl/firecrawl-errors';
import {
  fetchWebPage,
  isWebSearchAvailable,
  searchWeb,
} from 'src/services/agent-base/app/web-search';

let tavilyKey: string | undefined;
let fallbackEnabled: boolean;

beforeEach(() => {
  tavilyKey = 'tvly-abc';
  fallbackEnabled = true;
  vi.spyOn(GlobalConfig, 'ensureInitialized').mockResolvedValue(undefined);
  vi.spyOn(GlobalConfig, 'getTavilyApiKey').mockImplementation(() => tavilyKey);
  vi.spyOn(GlobalConfig, 'getFirecrawlFallbackEnabled').mockImplementation(() => fallbackEnabled);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function tavilyError(status: number | undefined, message?: string) {
  return new AxiosError(
    message ?? (status ? `Request failed with status code ${status}` : 'Network Error'),
    status ? 'ERR_BAD_RESPONSE' : 'ERR_NETWORK',
    undefined,
    {},
    status
      ? { status, statusText: '', headers: {}, config: { headers: new AxiosHeaders() }, data: {} }
      : undefined,
  );
}

describe('基底 · 网络搜索', () => {
  it('Tavily 成功：带回结果与摘要答案，标明提供方', async () => {
    vi.spyOn(axios, 'post').mockResolvedValue({
      data: { results: [{ title: 't', content: 'c', url: 'https://a.test' }], answer: 'ans' },
    });
    expect(await searchWeb('q')).toEqual({
      success: true,
      provider: 'tavily',
      results: [{ title: 't', snippet: 'c', url: 'https://a.test' }],
      answer: 'ans',
    });
  });

  it('Tavily 出错且允许回退：改用 Firecrawl', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue(tavilyError(500));
    const results = [{ title: 't', url: 'https://a.test', snippet: 's' }];
    const firecrawl = vi.spyOn(FirecrawlClient, 'search').mockResolvedValue(results);
    expect(await searchWeb('q')).toEqual({ success: true, provider: 'firecrawl', results });
    expect(firecrawl).toHaveBeenCalledWith('q', { limit: 5 });
  });

  it('失败只给错误码与说明的身份，不带写好的句子', async () => {
    tavilyKey = undefined;
    fallbackEnabled = false;
    expect(await searchWeb('q')).toEqual({
      success: false,
      error_code: 'WEB_SEARCH_NOT_CONFIGURED',
      feedback: {
        error: { key: 'searchMissing', values: {} },
        message: { key: 'searchConfigure', values: {} },
      },
    });
  });

  it('Tavily Key 无效且不回退：TAVILY_UNAUTHORIZED', async () => {
    fallbackEnabled = false;
    vi.spyOn(axios, 'post').mockRejectedValue(tavilyError(401));
    expect(await searchWeb('q')).toMatchObject({
      success: false,
      error_code: 'TAVILY_UNAUTHORIZED',
      feedback: { error: { key: 'keyInvalid' }, message: { key: 'checkSearchKey' } },
    });
  });

  it('外部原始诊断放在 detail，错误原因没有自有身份', async () => {
    fallbackEnabled = false;
    vi.spyOn(axios, 'post').mockRejectedValue(tavilyError(400, '原始诊断'));
    expect(await searchWeb('查询')).toEqual({
      success: false,
      error_code: 'WEB_SEARCH_FAILED',
      detail: '原始诊断',
      feedback: { message: { key: 'searchFailed', values: { detail: '原始诊断', query: '查询' } } },
    });
  });

  it.each([
    [new FirecrawlQuotaError(true), 'FIRECRAWL_QUOTA_EXHAUSTED', 'quota', 'quotaKeyless'],
    [new FirecrawlQuotaError(false), 'FIRECRAWL_QUOTA_EXHAUSTED', 'quota', 'quotaKey'],
    [new FirecrawlRateLimitError(), 'FIRECRAWL_RATE_LIMITED', 'rate', 'retryLater'],
    [new FirecrawlTargetError(403), 'FIRECRAWL_TARGET_FAILED', 'targetError', 'targetMessage'],
    [new FirecrawlEmptyContentError(), 'FIRECRAWL_EMPTY_CONTENT', 'empty', 'empty'],
    [FirecrawlError.http(503, '诊断'), 'FIRECRAWL_HTTP_FAILED', 'httpError', 'httpMessage'],
  ] as const)('Firecrawl 失败 %#：错误码 %s', async (error, code, errorKey, messageKey) => {
    tavilyKey = undefined;
    vi.spyOn(FirecrawlClient, 'search').mockRejectedValue(error);
    expect(await searchWeb('q')).toMatchObject({
      success: false,
      error_code: code,
      feedback: { error: { key: errorKey }, message: { key: messageKey } },
    });
  });

  it('取消时把 Firecrawl 的错误原样抛出', async () => {
    tavilyKey = undefined;
    const controller = new AbortController();
    controller.abort();
    const error = new Error('aborted');
    vi.spyOn(FirecrawlClient, 'search').mockRejectedValue(error);
    await expect(searchWeb('q', controller.signal)).rejects.toBe(error);
  });
});

describe('基底 · 读取网页', () => {
  it('只读公网 HTTP(S) 地址', async () => {
    const post = vi.spyOn(axios, 'post');
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'http://127.0.0.1:8080/']) {
      expect(await fetchWebPage(url)).toEqual({
        success: false,
        error_code: 'WEB_URL_INVALID',
        feedback: {
          error: { key: 'urlInvalid', values: { url } },
          message: { key: 'urlParse', values: { url } },
        },
      });
    }
    expect(post).not.toHaveBeenCalled();
  });

  it('Tavily 成功：取标题，正文去掉脚本、样式与注释', async () => {
    vi.spyOn(axios, 'post').mockResolvedValue({
      data: {
        results: [
          {
            rawContent:
              '<title>标题</title><!-- 注释 --><script>alert(1)</script><style>p{}</style><p>正文</p>',
          },
        ],
      },
    });
    expect(await fetchWebPage('https://a.test/')).toEqual({
      success: true,
      provider: 'tavily',
      title: '标题',
      text: '标题 正文',
    });
  });

  it('Tavily 没有提取到内容：WEB_EXTRACT_EMPTY', async () => {
    vi.spyOn(axios, 'post').mockResolvedValue({ data: { results: [] } });
    expect(await fetchWebPage('https://a.test/')).toMatchObject({
      success: false,
      error_code: 'WEB_EXTRACT_EMPTY',
      feedback: { message: { key: 'extractMessage', values: { url: 'https://a.test/' } } },
    });
  });

  it('回退 Firecrawl：没有标题时用地址，正文截到 50000 字', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue(tavilyError(502));
    const scrape = vi
      .spyOn(FirecrawlClient, 'scrape')
      .mockResolvedValue({ content: 'x'.repeat(60000), statusCode: 200 });
    const result = await fetchWebPage('https://example.com/');
    expect(scrape).toHaveBeenCalledWith('https://example.com/', {
      format: 'markdown',
      onlyMainContent: true,
    });
    expect(result).toMatchObject({
      success: true,
      provider: 'firecrawl',
      title: 'https://example.com/',
    });
    expect(result.success && result.text.length).toBe(50000);
  });

  it('未配置且不回退：WEB_FETCH_NOT_CONFIGURED', async () => {
    tavilyKey = undefined;
    fallbackEnabled = false;
    expect(await fetchWebPage('https://a.test/')).toMatchObject({
      success: false,
      error_code: 'WEB_FETCH_NOT_CONFIGURED',
    });
  });
});

describe('基底 · 网络搜索是否可用', () => {
  it('配置了 Tavily Key 时可用', () => {
    expect(isWebSearchAvailable({})).toBe(true);
  });

  it('没有 Key 时只有允许仅用 Firecrawl 且回退开启才可用', () => {
    tavilyKey = undefined;
    expect(isWebSearchAvailable({})).toBe(false);
    expect(isWebSearchAvailable({ allowFirecrawlOnly: true })).toBe(true);
    fallbackEnabled = false;
    expect(isWebSearchAvailable({ allowFirecrawlOnly: true })).toBe(false);
  });
});
