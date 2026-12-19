import type { AppLocale } from 'src/models/locale';
import type { MessageKey } from 'src/i18n/types';
import { translateText } from 'src/i18n/translate';
import { LocalizedError } from 'src/utils/localized-error';
import { CloudApiError } from './cloud-api-client';
import { CloudSyncSessionInvalidatedError } from './cloud-sync-engine';

export type CloudErrorContext = 'auth' | 'unlock' | 'sync' | 'general';

const SIMPLE_API_ERROR_KEYS: Readonly<Record<string, MessageKey>> = {
  BAD_REQUEST: 'syncUi.cloud.errors.badRequest',
  UNAUTHORIZED: 'syncUi.cloud.errors.unauthorized',
  TOKEN_EXPIRED: 'syncUi.cloud.errors.tokenExpired',
  TOKEN_REVOKED: 'syncUi.cloud.errors.tokenRevoked',
  TOKEN_REUSE_DETECTED: 'syncUi.cloud.errors.tokenReuseDetected',
  FORBIDDEN: 'syncUi.cloud.errors.forbidden',
  FORBIDDEN_ORIGIN: 'syncUi.cloud.errors.forbidden',
  NOT_FOUND: 'syncUi.cloud.errors.notFound',
  CONFLICT: 'syncUi.cloud.errors.conflict',
  EMAIL_ALREADY_REGISTERED: 'syncUi.cloud.errors.emailAlreadyRegistered',
  DISPOSABLE_EMAIL_NOT_ALLOWED: 'syncUi.cloud.errors.disposableEmailNotAllowed',
  INVALID_CREDENTIALS: 'syncUi.cloud.errors.invalidCredentials',
  INVALID_OTP: 'syncUi.cloud.errors.invalidOtp',
  OTP_EXPIRED: 'syncUi.cloud.errors.otpExpired',
  OTP_TOO_MANY_ATTEMPTS: 'syncUi.cloud.errors.otpTooManyAttempts',
  REGISTRATION_CLOSED: 'syncUi.cloud.errors.registrationClosed',
  EMAIL_QUOTA_EXCEEDED: 'syncUi.cloud.errors.emailQuotaExceeded',
  TURNSTILE_REQUIRED: 'syncUi.cloud.turnstileRequired',
  TURNSTILE_FAILED: 'syncUi.cloud.turnstileFailed',
  DAILY_WRITE_LIMIT_EXCEEDED: 'syncUi.cloud.errors.dailyWriteLimitExceeded',
  ITEM_TOO_LARGE: 'syncUi.cloud.errors.itemTooLarge',
  USER_QUOTA_EXCEEDED: 'syncUi.cloud.errors.userQuotaExceeded',
  GLOBAL_STORAGE_LIMIT_REACHED: 'syncUi.cloud.errors.globalStorageLimitReached',
  STORAGE_FULL: 'syncUi.cloud.errors.storageFull',
  MAINTENANCE_IN_PROGRESS: 'syncUi.cloud.errors.serviceUnavailable',
  EMAIL_DELIVERY_FAILED: 'syncUi.cloud.errors.emailDeliveryFailed',
  CONFIGURATION_ERROR: 'syncUi.cloud.errors.serviceUnavailable',
  INTERNAL_ERROR: 'syncUi.cloud.errors.serverError',
};

function readRetryAfterSeconds(details?: Record<string, unknown>): number | null {
  const raw = details?.retryAfterSeconds;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.max(1, Math.ceil(raw));
  }
  return null;
}

function resolveValidationErrorKey(details?: Record<string, unknown>): MessageKey {
  const issues = details?.issues;
  if (Array.isArray(issues)) {
    for (const issue of issues) {
      if (issue && typeof issue === 'object' && 'path' in issue) {
        const path = (issue as { path?: unknown }).path;
        if (path === 'email') return 'syncUi.cloud.errors.invalidEmail';
        if (path === 'otpCode') return 'syncUi.cloud.errors.invalidOtpFormat';
      }
    }
  }
  return 'syncUi.cloud.errors.validationError';
}

function resolveFallbackKeyByStatus(status: number): MessageKey {
  if (status >= 500) return 'syncUi.cloud.errors.serverError';
  if (status === 429) return 'syncUi.cloud.errors.rateLimited';
  if (status === 401) return 'syncUi.cloud.errors.unauthorized';
  if (status === 403) return 'syncUi.cloud.errors.forbidden';
  if (status === 404) return 'syncUi.cloud.errors.notFound';
  if (status === 409) return 'syncUi.cloud.errors.conflict';
  if (status === 413) return 'syncUi.cloud.errors.itemTooLarge';
  return 'syncUi.cloud.errors.unknown';
}

function formatCloudApiError(err: CloudApiError, locale: AppLocale): string {
  if (err.code === 'VALIDATION_ERROR') {
    return translateText(locale, resolveValidationErrorKey(err.details));
  }
  if (err.code === 'OTP_COOLDOWN') {
    const seconds = readRetryAfterSeconds(err.details);
    return seconds !== null
      ? translateText(locale, 'syncUi.cloud.errors.otpCooldownWithSeconds', { seconds })
      : translateText(locale, 'syncUi.cloud.errors.otpCooldown');
  }
  if (err.code === 'RATE_LIMITED') {
    const seconds = readRetryAfterSeconds(err.details);
    return seconds !== null
      ? translateText(locale, 'syncUi.cloud.errors.rateLimitedWithSeconds', { seconds })
      : translateText(locale, 'syncUi.cloud.errors.rateLimited');
  }
  if (err.code === 'ACCOUNT_LOCKED') {
    const seconds = readRetryAfterSeconds(err.details);
    return seconds !== null
      ? translateText(locale, 'syncUi.cloud.errors.accountLockedWithSeconds', { seconds })
      : translateText(locale, 'syncUi.cloud.errors.accountLocked');
  }
  const mapped = SIMPLE_API_ERROR_KEYS[err.code];
  if (mapped) {
    return translateText(locale, mapped);
  }
  return translateText(locale, resolveFallbackKeyByStatus(err.status));
}

function isNamedError(err: unknown, name: string): boolean {
  return err instanceof Error && err.name === name;
}

/**
 * 将云同步相关的服务端错误、网络异常与本地加密异常统一映射为面向用户的本地化提示。
 * 严格按稳定错误码与结构化 details 映射，绝不将后端原始英文 message 或底层异常文本透传至界面。
 */
export function formatCloudError(
  error: unknown,
  locale: AppLocale,
  context: CloudErrorContext = 'general',
): string {
  if (error instanceof LocalizedError) {
    return error.messageFor(locale);
  }
  if (error instanceof CloudApiError) {
    return formatCloudApiError(error, locale);
  }
  if (error instanceof CloudSyncSessionInvalidatedError) {
    return translateText(locale, 'syncUi.cloud.errors.sessionInvalidated');
  }
  if (isNamedError(error, 'OperationError')) {
    return translateText(
      locale,
      context === 'unlock'
        ? 'syncUi.cloud.errors.unlockInvalidPassword'
        : 'syncUi.cloud.errors.decryptFailed',
    );
  }
  if (isNamedError(error, 'AbortError')) {
    return translateText(locale, 'syncUi.cloud.errors.requestAborted');
  }
  if (error instanceof TypeError) {
    return translateText(locale, 'syncUi.cloud.errors.networkError');
  }
  return translateText(locale, 'syncUi.cloud.errors.unknown');
}
