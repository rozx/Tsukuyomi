import { RetryError } from 'ai';

const SENSITIVE_QUERY_RE = /([?&](?:key|api_key|apikey|token|access_token)=)[^&#\s'"]+/gi;
const SENSITIVE_TOKEN_RE =
  /\b(sk-[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{12,}|tvly-[a-zA-Z0-9_-]{8,}|fc-[a-zA-Z0-9_-]{8,}|ghp_[a-zA-Z0-9]{12,}|github_pat_[a-zA-Z0-9_]{12,})\b/g;

/** 脱敏错误文本和 URL 中的常见 API 密钥与查询参数凭据 */
export function sanitizeSensitiveText(text: string): string {
  return text.replace(SENSITIVE_QUERY_RE, '$1[REDACTED]').replace(SENSITIVE_TOKEN_RE, '[REDACTED]');
}

/** 部分兼容端点的错误 JSON 不满足 SDK 厂商 schema，仍保留厂商原文。 */
export function providerError(error: unknown): Error {
  if (RetryError.isInstance(error)) return providerError(error.lastError);
  if (!(error instanceof Error)) return new Error(sanitizeSensitiveText(String(error)));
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
  const sanitized = sanitizeSensitiveText(nextMessage);
  if (sanitized !== error.message) {
    try {
      error.message = sanitized;
    } catch {
      // DOMException（如 AbortError）的 message 为只读 getter，不可原地改写时包装为新 Error
      const wrapped = new Error(sanitized, { cause: error });
      wrapped.name = error.name;
      return wrapped;
    }
  }
  return error;
}
