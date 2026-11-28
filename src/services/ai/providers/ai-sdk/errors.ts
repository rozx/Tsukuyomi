import { RetryError } from 'ai';

const SENSITIVE_QUERY_RE = /([?&](?:key|api_key|apikey|token|access_token)=)[^&#\s'"]+/gi;
const SENSITIVE_TOKEN_RE =
  /\b(sk-[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{12,}|tvly-[a-zA-Z0-9_-]{8,}|fc-[a-zA-Z0-9_-]{8,}|ghp_[a-zA-Z0-9]{12,}|github_pat_[a-zA-Z0-9_]{12,})\b/g;
const AUTH_SCHEME_PREFIX_RE = /^(?:bearer|basic|token|apikey|api-key)\s+/i;
/** 明确不承载凭据的标准内容协商/来源请求头，避免短值（如 "*\/*"）误伤错误可读性 */
const NON_SECRET_HEADER_NAMES = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-type',
  'http-referer',
  'origin',
  'pragma',
  'referer',
  'user-agent',
  'x-title',
]);

/** 收集请求配置中可能携带凭据的字段（apiKey 与自定义请求头值），无论长度均用于错误消息脱敏 */
export function collectRequestSecrets(config: {
  apiKey?: string | undefined;
  customHeaders?: Record<string, string> | undefined;
}): string[] {
  const secrets: string[] = [];
  if (config.apiKey?.trim()) secrets.push(config.apiKey.trim());
  if (config.customHeaders) {
    for (const [name, value] of Object.entries(config.customHeaders)) {
      if (typeof value !== 'string') continue;
      if (NON_SECRET_HEADER_NAMES.has(name.trim().toLowerCase())) continue;
      const trimmed = value.trim();
      if (!trimmed) continue;
      secrets.push(trimmed);
      const stripped = trimmed.replace(AUTH_SCHEME_PREFIX_RE, '').trim();
      if (stripped && stripped !== trimmed) secrets.push(stripped);
    }
  }
  return secrets;
}

function redactConfiguredSecrets(
  text: string,
  secrets: readonly (string | undefined)[] | undefined,
): string {
  if (!secrets || secrets.length === 0) return text;
  const candidates = new Set<string>();
  for (const raw of secrets) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    candidates.add(trimmed);
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed) candidates.add(encoded);
  }
  const sorted = [...candidates].sort((a, b) => b.length - a.length);
  let output = text;
  for (const secret of sorted) {
    if (output.includes(secret)) {
      output = output.split(secret).join('[REDACTED]');
    }
  }
  return output;
}

/** 脱敏错误文本和 URL 中的常见 API 密钥、查询参数凭据及已配置的不透明密钥值 */
export function sanitizeSensitiveText(
  text: string,
  secrets?: readonly (string | undefined)[],
): string {
  const patternRedacted = text
    .replace(SENSITIVE_QUERY_RE, '$1[REDACTED]')
    .replace(SENSITIVE_TOKEN_RE, '[REDACTED]');
  return redactConfiguredSecrets(patternRedacted, secrets);
}

const SDK_SENSITIVE_ERROR_KEYS = [
  'responseBody',
  'url',
  'requestBodyValues',
  'requestHeaders',
  'responseHeaders',
  'data',
  'cause',
] as const;

function isErrorLike(value: unknown): value is { name?: unknown; message: string } {
  return (
    value instanceof Error ||
    (typeof value === 'object' &&
      value !== null &&
      'message' in value &&
      typeof (value as { message?: unknown }).message === 'string')
  );
}

/** 部分兼容端点的错误 JSON 不满足 SDK 厂商 schema，仍保留厂商原文，同时彻底脱敏且丢弃原始响应体。 */
export function providerError(error: unknown, secrets?: readonly (string | undefined)[]): Error {
  if (RetryError.isInstance(error)) return providerError(error.lastError, secrets);
  if (!isErrorLike(error)) return new Error(sanitizeSensitiveText(String(error), secrets));

  let nextMessage = error.message;
  if ('responseBody' in error && typeof error.responseBody === 'string') {
    let detail = error.responseBody;
    try {
      const parsed = JSON.parse(detail) as { error?: { message?: unknown }; message?: unknown };
      const message = parsed.error?.message ?? parsed.message;
      if (typeof message === 'string') detail = message;
    } catch {
      /* 非 JSON 的错误响应也保留原文。 */
    }
    if (detail && !nextMessage.includes(detail)) {
      nextMessage = [nextMessage, detail].filter(Boolean).join(': ');
    }
  }

  const sanitizedMessage = sanitizeSensitiveText(nextMessage, secrets);
  const hasSensitiveSdkFields = SDK_SENSITIVE_ERROR_KEYS.some(
    (key) => key in error && (error as Record<string, unknown>)[key] !== undefined,
  );
  // 纯应用内错误子类（如 AIEmptyResponseError）不含敏感 SDK 字段且消息无需脱敏时，原样保留原型链
  if (error instanceof Error && !hasSensitiveSdkFields && sanitizedMessage === error.message) {
    return error;
  }

  const clean = new Error(sanitizedMessage) as Error & {
    statusCode?: number;
    isRetryable?: boolean;
    url?: string;
  };
  clean.name = typeof error.name === 'string' && error.name ? error.name : 'Error';
  if ('statusCode' in error && typeof error.statusCode === 'number') {
    clean.statusCode = error.statusCode;
  }
  if ('isRetryable' in error && typeof error.isRetryable === 'boolean') {
    clean.isRetryable = error.isRetryable;
  }
  if ('url' in error && typeof error.url === 'string') {
    clean.url = sanitizeSensitiveText(error.url, secrets);
  }
  return clean;
}
