import type { AIProvider } from 'src/services/ai/types/ai-model';
import type { AIServiceConfig, ModelInfo } from 'src/services/ai/types/ai-service';
import { normalizeBaseUrl } from 'src/services/ai/providers/ai-sdk/messages';
import { createProxyFetch } from 'src/services/ai/providers/ai-sdk/request';
import {
  ANTHROPIC_BASE_URL,
  ANTHROPIC_VERSION,
  anthropicHeaders,
} from 'src/services/ai/providers/ai-sdk/anthropic';
import {
  collectRequestSecrets,
  sanitizeSensitiveText,
} from 'src/services/ai/providers/ai-sdk/errors';
import { LocalizedError } from 'src/utils/localized-error';

const MAX_ANTHROPIC_MODEL_PAGES = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * 发起携带认证头的模型列表请求：
 * 浏览器 Fetch 在 `redirect: 'manual'` 下会把同源 30x 包装为不可读的 `opaqueredirect`（status=0），
 * 因此保持正常同源跟随，并校验最终 `response.url`（直连）与显式 3xx 重定向不得跨源；
 * 受控代理层的跨源 3xx 校验在服务端代理（如 dynamic-ai-proxy）中执行。
 */
async function fetchModelListSafe(
  fetchFn: typeof fetch,
  initialUrl: string,
  init: RequestInit,
  useCorsProxy?: boolean,
): Promise<Response> {
  const initialOrigin = new URL(initialUrl).origin;
  const response = await fetchFn(initialUrl, init);
  if (REDIRECT_STATUSES.has(response.status)) {
    const location = response.headers.get('location');
    if (!location || new URL(location, initialUrl).origin !== initialOrigin) {
      throw new Error('Blocked cross-origin redirect on credentialed model list request');
    }
  }
  if (!useCorsProxy && response.url) {
    try {
      if (new URL(response.url).origin !== initialOrigin) {
        throw new Error('Blocked cross-origin redirect on credentialed model list request');
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('Blocked cross-origin redirect')) {
        throw error;
      }
    }
  }
  return response;
}

type ListConfig = Pick<
  AIServiceConfig,
  'apiKey' | 'baseUrl' | 'customHeaders' | 'useCorsProxy' | 'signal'
>;

interface ModelList {
  data?: { id: string; owned_by?: string }[];
  models?: { name: string; displayName?: string; supportedGenerationMethods?: string[] }[];
}

interface AnthropicModelPage {
  data?: { id: string; display_name?: string; max_input_tokens?: number; max_tokens?: number }[];
  has_more?: boolean;
  last_id?: string | null;
}

async function listFailed(
  response: Response,
  secrets?: readonly (string | undefined)[],
): Promise<never> {
  throw new LocalizedError('AI_MODEL_LIST_FAILED', 'settingsUi.models.errors.modelListFailed', {
    status: response.status,
    detail: sanitizeSensitiveText(await response.text(), secrets),
  });
}

/** GET /v1/models 按 after_id 翻页；上限字段来自官方，可直接填入模型配置。 */
async function listAnthropicModels(config: ListConfig): Promise<ModelInfo[]> {
  const base = normalizeBaseUrl(config.baseUrl, ANTHROPIC_BASE_URL);
  const secrets = collectRequestSecrets(config);
  const fetch = createProxyFetch(config.useCorsProxy, undefined, secrets);
  const models: ModelInfo[] = [];
  const seenCursors = new Set<string>();
  let after: string | null | undefined;
  for (let pageIndex = 0; pageIndex < MAX_ANTHROPIC_MODEL_PAGES; pageIndex++) {
    const response = await fetchModelListSafe(
      fetch,
      `${base}/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}`,
      {
        headers: {
          'x-api-key': config.apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
          ...anthropicHeaders(base, config),
        },
        ...(config.signal ? { signal: config.signal } : {}),
      },
      config.useCorsProxy,
    );
    if (!response.ok) await listFailed(response, secrets);
    const page = (await response.json()) as AnthropicModelPage;
    for (const model of page.data ?? []) {
      models.push({
        id: model.id,
        name: model.id,
        displayName: model.display_name || model.id,
        ownedBy: 'Anthropic',
        ...(model.max_input_tokens ? { maxInputTokens: model.max_input_tokens } : {}),
        ...(model.max_tokens ? { maxOutputTokens: model.max_tokens } : {}),
      });
    }
    const nextCursor = page.has_more && page.last_id ? page.last_id : undefined;
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    after = nextCursor;
  }
  return models;
}

export async function listModels(provider: AIProvider, config: ListConfig): Promise<ModelInfo[]> {
  if (provider === 'anthropic') return listAnthropicModels(config);
  const base = (config.baseUrl?.trim() || 'https://generativelanguage.googleapis.com').replace(
    /\/+$/,
    '',
  );
  const url =
    provider === 'openai' ? `${normalizeBaseUrl(config.baseUrl)}/models` : `${base}/v1beta/models`;
  const secrets = collectRequestSecrets(config);
  const response = await fetchModelListSafe(
    createProxyFetch(config.useCorsProxy, undefined, secrets),
    url,
    {
      headers: {
        'Content-Type': 'application/json',
        ...(provider === 'openai'
          ? { Authorization: `Bearer ${config.apiKey}` }
          : { 'x-goog-api-key': config.apiKey }),
        ...config.customHeaders,
      },
      ...(config.signal ? { signal: config.signal } : {}),
    },
    config.useCorsProxy,
  );
  if (!response.ok) await listFailed(response, secrets);
  const data = (await response.json()) as ModelList;
  if (provider === 'openai')
    return (data.data ?? []).map((model) => ({
      id: model.id,
      name: model.id,
      displayName: model.id,
      ...(model.owned_by ? { ownedBy: model.owned_by } : {}),
    }));
  return (data.models ?? [])
    .filter((model) => model.supportedGenerationMethods?.includes('generateContent'))
    .map((model) => ({
      id: model.name.replace(/^models\//, ''),
      name: model.name.replace(/^models\//, ''),
      displayName: model.displayName || model.name.replace(/^models\//, ''),
      ownedBy: 'Google',
    }));
}
