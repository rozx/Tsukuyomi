import axios from 'axios';
import type webFeedback from 'src/i18n/zh-CN/web-feedback';
import { FirecrawlClient } from 'src/services/firecrawl/firecrawl-client';
import {
  FirecrawlEmptyContentError,
  FirecrawlError,
  FirecrawlQuotaError,
  FirecrawlRateLimitError,
  FirecrawlTargetError,
} from 'src/services/firecrawl/firecrawl-errors';
import { GlobalConfig } from 'src/services/global-config-cache';
import { isPublicHttpUrl } from 'src/services/proxy-url-policy';

/**
 * 基底 · 网络搜索与网页读取（站内的 search_web / fetch_webpage，导入时的元信息搜索也用）。
 * 配置 Tavily Key 时优先 Tavily；Tavily 出错（额度 / 限速 / 5xx / 网络 / Key 无效）或未配置时，
 * 若开启 Firecrawl 回退则改用 Firecrawl。结果形状与提供方无关，并标注 provider。
 * 失败只给错误码与说明的身份（aiWebFeedback 下的 key 与参数），句子由调用方按自己的语言写。
 */

const TAVILY_API_URL = 'https://api.tavily.com';
const WEBPAGE_TEXT_LIMIT = 50000;
const SEARCH_RESULT_LIMIT = 5;

export type WebProvider = 'tavily' | 'firecrawl';

type WebFeedbackKey = keyof typeof webFeedback.aiWebFeedback;

/** 自有失败说明的身份（aiWebFeedback 下的 key 与参数）。 */
export interface WebFeedbackEntry {
  key: WebFeedbackKey;
  values: Record<string, string | number>;
}

/**
 * 失败说明的结构化身份。error 缺省表示错误原因是外部原始诊断（见 WebFailure.detail），保持原文。
 */
export interface WebFailureFeedback {
  error?: WebFeedbackEntry;
  message: WebFeedbackEntry;
}

export interface WebFailure {
  success: false;
  error_code: string;
  feedback: WebFailureFeedback;
  /** 外部原始诊断：feedback.error 缺省时，错误原因就是它 */
  detail?: string;
}

export interface WebSearchItem {
  title: string;
  snippet: string;
  url: string;
}

export type WebSearchResult =
  | { success: true; provider: WebProvider; results: WebSearchItem[]; answer?: string }
  | WebFailure;

export type WebPageResult =
  | { success: true; provider: WebProvider; title: string; text: string }
  | WebFailure;

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 判断错误是否为 Tavily API Key 鉴权失败（401 / unauthorized）
 */
function isUnauthorizedError(error: unknown, errorMessage: string): boolean {
  return (
    errorMessage.includes('401') ||
    errorMessage.includes('unauthorized') ||
    (axios.isAxiosError(error) && error.response?.status === 401)
  );
}

/**
 * Tavily 错误是否可回退 Firecrawl：Key 无效、额度（432/433）、限速、5xx、网络 / 超时。
 * 其它 4xx（如请求参数错误）不回退。
 */
function isTavilyFallbackEligible(error: unknown): boolean {
  if (!axios.isAxiosError(error)) return false;
  const status = error.response?.status;
  if (status === undefined) return true;
  return status === 401 || status === 429 || status === 432 || status === 433 || status >= 500;
}

/**
 * 从 HTML 原文中提取 <title>，未命中时回退到 fallback
 */
function extractHtmlTitle(rawContent: string, fallback: string): string {
  const titleMatch = rawContent.match(/<title[^>]*>([^<]*)<\/title>/i);
  if (titleMatch && titleMatch[1]) {
    return titleMatch[1].trim();
  }
  return fallback;
}

/** 错误原因与说明都是自有文字的失败 */
function webFailure(
  code: string,
  errorKey: WebFeedbackKey,
  messageKey: WebFeedbackKey,
  values: Record<string, string | number> = {},
): WebFailure {
  return {
    success: false,
    error_code: code,
    feedback: { error: { key: errorKey, values }, message: { key: messageKey, values } },
  };
}

/** 错误原因为外部原始诊断（保持原文）时，只有说明带有自有身份。 */
function rawFailure(
  code: string,
  detail: string,
  messageKey: WebFeedbackKey,
  values: Record<string, string | number>,
): WebFailure {
  return {
    success: false,
    error_code: code,
    detail,
    feedback: { message: { key: messageKey, values } },
  };
}

/** Firecrawl 的失败：区分额度（有 Key / keyless）、限速与目标网页错误 */
function firecrawlFailure(error: unknown): WebFailure {
  if (error instanceof FirecrawlQuotaError)
    return webFailure(
      'FIRECRAWL_QUOTA_EXHAUSTED',
      'quota',
      error.keyless ? 'quotaKeyless' : 'quotaKey',
    );
  if (error instanceof FirecrawlRateLimitError)
    return webFailure('FIRECRAWL_RATE_LIMITED', 'rate', 'retryLater');
  if (error instanceof FirecrawlTargetError)
    return webFailure('FIRECRAWL_TARGET_FAILED', 'targetError', 'targetMessage', {
      status: error.targetStatus,
    });
  if (error instanceof FirecrawlEmptyContentError)
    return webFailure('FIRECRAWL_EMPTY_CONTENT', 'empty', 'empty');
  if (
    error instanceof FirecrawlError &&
    error.status !== undefined &&
    error.diagnostic !== undefined
  ) {
    return webFailure('FIRECRAWL_HTTP_FAILED', 'httpError', 'httpMessage', {
      status: error.status,
      detail: error.diagnostic,
    });
  }
  const detail = errorMessageOf(error);
  return rawFailure('FIRECRAWL_FAILED', detail, 'failed', { detail });
}

async function tavilySearch(
  apiKey: string,
  query: string,
  signal?: AbortSignal,
): Promise<WebSearchResult> {
  const response = await axios.post(
    `${TAVILY_API_URL}/search`,
    {
      api_key: apiKey,
      query,
      search_depth: 'basic',
      max_results: SEARCH_RESULT_LIMIT,
      include_answer: true,
      include_raw_content: false,
      include_images: false,
    },
    {
      timeout: 30000,
      ...(signal ? { signal } : {}),
      headers: {
        'Content-Type': 'application/json',
      },
    },
  );
  const results: WebSearchItem[] =
    response.data.results?.map((result: { title: string; content: string; url: string }) => ({
      title: result.title,
      snippet: result.content,
      url: result.url,
    })) || [];
  return {
    success: true,
    provider: 'tavily',
    results,
    ...(response.data.answer ? { answer: response.data.answer } : {}),
  };
}

function tavilySearchFailure(error: unknown, query: string): WebFailure {
  const detail = errorMessageOf(error);
  if (isUnauthorizedError(error, detail))
    return webFailure('TAVILY_UNAUTHORIZED', 'keyInvalid', 'checkSearchKey');
  return rawFailure('WEB_SEARCH_FAILED', detail, 'searchFailed', { detail, query });
}

async function firecrawlSearch(query: string, signal?: AbortSignal): Promise<WebSearchResult> {
  try {
    const results = await FirecrawlClient.search(query, {
      limit: SEARCH_RESULT_LIMIT,
      ...(signal ? { signal } : {}),
    });
    return { success: true, provider: 'firecrawl', results };
  } catch (error) {
    if (signal?.aborted) throw error;
    console.error('[WebSearch] ❌ Firecrawl 搜索失败', { query, error: errorMessageOf(error) });
    return firecrawlFailure(error);
  }
}

/** 网络搜索 */
export async function searchWeb(query: string, signal?: AbortSignal): Promise<WebSearchResult> {
  await GlobalConfig.ensureInitialized({ ensureSettings: true, ensureBooks: false });
  const apiKey = GlobalConfig.getTavilyApiKey();
  const fallbackEnabled = GlobalConfig.getFirecrawlFallbackEnabled();

  if (apiKey) {
    try {
      return await tavilySearch(apiKey, query, signal);
    } catch (error) {
      console.error('[WebSearch] ❌ Tavily 搜索失败', { query, error: errorMessageOf(error) });
      if (!fallbackEnabled || !isTavilyFallbackEligible(error)) {
        return tavilySearchFailure(error, query);
      }
    }
  } else if (!fallbackEnabled) {
    return webFailure('WEB_SEARCH_NOT_CONFIGURED', 'searchMissing', 'searchConfigure');
  }
  return firecrawlSearch(query, signal);
}

async function tavilyExtract(
  apiKey: string,
  url: string,
  signal?: AbortSignal,
): Promise<WebPageResult> {
  const response = await axios.post(
    `${TAVILY_API_URL}/extract`,
    {
      api_key: apiKey,
      urls: [url],
      extract_depth: 'basic',
      include_images: false,
    },
    {
      timeout: 30000,
      ...(signal ? { signal } : {}),
      headers: {
        'Content-Type': 'application/json',
      },
    },
  );
  // Tavily extract 返回 results 数组，取第一个结果
  const firstResult = response.data.results?.[0];
  if (!firstResult) {
    return webFailure('WEB_EXTRACT_EMPTY', 'extractEmpty', 'extractMessage', { url });
  }
  const rawContent: string = firstResult.rawContent || '';
  const text = rawContent
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return {
    success: true,
    provider: 'tavily',
    title: extractHtmlTitle(rawContent, url),
    text: text.substring(0, WEBPAGE_TEXT_LIMIT),
  };
}

function tavilyExtractFailure(error: unknown, url: string): WebFailure {
  const detail = errorMessageOf(error);
  if (isUnauthorizedError(error, detail))
    return webFailure('TAVILY_UNAUTHORIZED', 'keyInvalid', 'checkFetchKey');
  return rawFailure('WEB_FETCH_FAILED', detail, 'fetchFailed', { url, detail });
}

async function firecrawlExtract(url: string, signal?: AbortSignal): Promise<WebPageResult> {
  try {
    const page = await FirecrawlClient.scrape(url, {
      format: 'markdown',
      onlyMainContent: true,
      ...(signal ? { signal } : {}),
    });
    return {
      success: true,
      provider: 'firecrawl',
      title: page.title || url,
      text: page.content.substring(0, WEBPAGE_TEXT_LIMIT),
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    console.error('[WebPage] ❌ Firecrawl 网页读取失败', { url, error: errorMessageOf(error) });
    return firecrawlFailure(error);
  }
}

/**
 * 读取指定网页内容（Tavily Extract 优先，按条件回退 Firecrawl）。只读公网 HTTP(S) 地址。
 */
export async function fetchWebPage(url: string, signal?: AbortSignal): Promise<WebPageResult> {
  if (!isPublicHttpUrl(url)) {
    return webFailure('WEB_URL_INVALID', 'urlInvalid', 'urlParse', {
      url,
    });
  }
  await GlobalConfig.ensureInitialized({ ensureSettings: true, ensureBooks: false });
  const apiKey = GlobalConfig.getTavilyApiKey();
  const fallbackEnabled = GlobalConfig.getFirecrawlFallbackEnabled();

  if (apiKey) {
    try {
      return await tavilyExtract(apiKey, url, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      console.error('[WebPage] ❌ Tavily 网页获取失败', { url, error: errorMessageOf(error) });
      if (!fallbackEnabled || !isTavilyFallbackEligible(error)) {
        return tavilyExtractFailure(error, url);
      }
    }
  } else if (!fallbackEnabled) {
    return webFailure('WEB_FETCH_NOT_CONFIGURED', 'fetchMissing', 'fetchConfigure');
  }
  return firecrawlExtract(url, signal);
}

/**
 * 网络搜索 / 网页读取现在能不能用：配置了 Tavily Key 时可用；
 * allowFirecrawlOnly 时，没有 Key 但开启了 Firecrawl 回退也算可用。
 */
export function isWebSearchAvailable(options: { allowFirecrawlOnly?: boolean }): boolean {
  if (GlobalConfig.getTavilyApiKey()) return true;
  return options.allowFirecrawlOnly === true && GlobalConfig.getFirecrawlFallbackEnabled();
}
