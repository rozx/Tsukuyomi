import { describe, expect, it } from 'vitest';
import { CloudApiError } from 'src/services/cloud/cloud-api-client';
import { CloudSyncSessionInvalidatedError } from 'src/services/cloud/cloud-sync-engine';
import { formatCloudError } from 'src/services/cloud/cloud-error-format';
import { LocalizedError } from 'src/utils/localized-error';

describe('formatCloudError', () => {
  it('never leaks raw backend error.message into UI strings for any known or unknown CloudApiError', () => {
    const rawSecretText = 'RAW_BACKEND_INTERNAL_SQL_OR_SMTP_LEAK_12345';

    const cases: Array<{ err: CloudApiError; expectZhCn: RegExp; expectEnUs: RegExp }> = [
      {
        err: new CloudApiError(500, 'INTERNAL_ERROR', rawSecretText),
        expectZhCn: /服务器|稍后重试/,
        expectEnUs: /server|try again/i,
      },
      {
        err: new CloudApiError(502, 'EMAIL_DELIVERY_FAILED', rawSecretText),
        expectZhCn: /验证码邮件|邮件发送/,
        expectEnUs: /email|verification code/i,
      },
      {
        err: new CloudApiError(500, 'CONFIGURATION_ERROR', rawSecretText),
        expectZhCn: /暂不可用|稍后重试/,
        expectEnUs: /unavailable|try again/i,
      },
      {
        err: new CloudApiError(429, 'RATE_LIMITED', rawSecretText, { retryAfterSeconds: 45 }),
        expectZhCn: /45/,
        expectEnUs: /45/,
      },
      {
        err: new CloudApiError(429, 'OTP_COOLDOWN', rawSecretText, { retryAfterSeconds: 30 }),
        expectZhCn: /30/,
        expectEnUs: /30/,
      },
      {
        err: new CloudApiError(400, 'VALIDATION_ERROR', rawSecretText, {
          issues: [{ path: 'email', message: 'Invalid email address' }],
        }),
        expectZhCn: /邮箱/,
        expectEnUs: /email/i,
      },
      {
        err: new CloudApiError(400, 'VALIDATION_ERROR', rawSecretText, {
          issues: [{ path: 'otpCode', message: 'OTP code must be 6 digits' }],
        }),
        expectZhCn: /验证码|6 位/,
        expectEnUs: /verification code|6-digit/i,
      },
      {
        err: new CloudApiError(409, 'EMAIL_ALREADY_REGISTERED', rawSecretText),
        expectZhCn: /已注册/,
        expectEnUs: /already registered/i,
      },
      {
        err: new CloudApiError(401, 'INVALID_CREDENTIALS', rawSecretText),
        expectZhCn: /密码|恢复密钥|不正确/,
        expectEnUs: /incorrect|invalid/i,
      },
      {
        err: new CloudApiError(400, 'INVALID_OTP', rawSecretText),
        expectZhCn: /验证码/,
        expectEnUs: /verification code/i,
      },
      {
        err: new CloudApiError(400, 'OTP_EXPIRED', rawSecretText),
        expectZhCn: /过期/,
        expectEnUs: /expired/i,
      },
      {
        err: new CloudApiError(507, 'USER_QUOTA_EXCEEDED', rawSecretText),
        expectZhCn: /空间|配额/,
        expectEnUs: /quota|storage/i,
      },
      {
        err: new CloudApiError(507, 'GLOBAL_STORAGE_LIMIT_REACHED', rawSecretText),
        expectZhCn: /只读保护|容量/,
        expectEnUs: /circuit breaker|read-only|storage/i,
      },
      {
        err: new CloudApiError(500, 'SOME_FUTURE_UNKNOWN_CODE', rawSecretText),
        expectZhCn: /服务器|稍后重试/,
        expectEnUs: /server|try again/i,
      },
      {
        err: new CloudApiError(418, 'SOME_FUTURE_4XX_CODE', rawSecretText),
        expectZhCn: /失败|重试/,
        expectEnUs: /failed|try again/i,
      },
    ];

    for (const c of cases) {
      const zhCn = formatCloudError(c.err, 'zh-CN');
      const zhTw = formatCloudError(c.err, 'zh-TW');
      const enUs = formatCloudError(c.err, 'en-US');

      expect(zhCn).not.toContain(rawSecretText);
      expect(zhTw).not.toContain(rawSecretText);
      expect(enUs).not.toContain(rawSecretText);
      expect(zhCn).toMatch(c.expectZhCn);
      expect(enUs).toMatch(c.expectEnUs);
      expect(zhTw.length).toBeGreaterThan(0);
    }
  });

  it('maps WebCrypto OperationError, network TypeError, session invalidation, and LocalizedError cleanly', () => {
    const opErr = new Error('');
    opErr.name = 'OperationError';
    expect(formatCloudError(opErr, 'zh-CN', 'unlock')).toMatch(/主密码/);
    expect(formatCloudError(opErr, 'en-US', 'unlock')).toMatch(/master password/i);
    expect(formatCloudError(opErr, 'zh-CN', 'sync')).toMatch(/解密/);

    const netErr = new TypeError('Failed to fetch');
    const netMsg = formatCloudError(netErr, 'zh-CN');
    expect(netMsg).not.toContain('Failed to fetch');
    expect(netMsg).toMatch(/网络|连接/);

    const sessionErr = new CloudSyncSessionInvalidatedError();
    expect(formatCloudError(sessionErr, 'zh-CN')).toMatch(/会话/);
    expect(formatCloudError(sessionErr, 'en-US')).toMatch(/session/i);

    const locErr = new LocalizedError(
      'CLOUD_INVALID_RECOVERY_KEY',
      'syncUi.cloud.errors.invalidRecoveryKey',
    );
    expect(formatCloudError(locErr, 'zh-CN')).toMatch(/恢复密钥/);
    expect(formatCloudError(locErr, 'en-US')).toMatch(/recovery key/i);

    // Unknown raw Error must not leak raw technical string
    const randomErr = new Error('Uncaught internal driver panic at 0xdeadbeef');
    expect(formatCloudError(randomErr, 'zh-CN')).not.toContain('0xdeadbeef');
  });
});
