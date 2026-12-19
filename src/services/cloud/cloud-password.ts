import type { MessageKey } from 'src/i18n/types';
import { LocalizedError } from 'src/utils/localized-error';

export const MIN_MASTER_PASSWORD_LENGTH = 10;
const MAX_MASTER_PASSWORD_LENGTH = 256;
const PASSPHRASE_MIN_LENGTH = 16;

export type MasterPasswordRejectReason =
  'empty' | 'too_short' | 'too_long' | 'common_or_pattern' | 'low_variety';

export interface MasterPasswordValidationResult {
  valid: boolean;
  reason?: MasterPasswordRejectReason;
  message?: string;
}

const COMMON_WEAK_PASSWORDS = new Set([
  '1234567890',
  '0123456789',
  '0987654321',
  '9876543210',
  'password123',
  'password1234',
  'qwerty1234',
  'qwerty12345',
  'qwertyuiop',
  'admin12345',
  'iloveyou123',
  'letmein123',
  'welcome123',
  'tsukuyomi123',
  'abcdefghij',
  'zyxwvutsrq',
]);

function isAllSameChar(value: string): boolean {
  const chars = [...value];
  return chars.length > 0 && chars.every((c) => c === chars[0]);
}

function isSimpleSequence(value: string): boolean {
  const lower = value.toLowerCase();
  if (lower.length < 4) return false;
  let asc = true;
  let desc = true;
  for (let i = 1; i < lower.length; i++) {
    const diff = lower.charCodeAt(i) - lower.charCodeAt(i - 1);
    if (diff !== 1) asc = false;
    if (diff !== -1) desc = false;
  }
  return asc || desc;
}

function countCharacterClasses(value: string): number {
  let classes = 0;
  if (/[a-z]/.test(value)) classes += 1;
  if (/[A-Z]/.test(value)) classes += 1;
  if (/\d/.test(value)) classes += 1;
  if (/[^A-Za-z0-9\s]/.test(value)) classes += 1;
  return classes;
}

/**
 * 零知识主密码强度校验（仅用于注册、修改主密码及恢复重设密码，不阻断既有账号登录与解锁）：
 * - 长度须在 10–256 个字符之间
 * - 拒绝纯空白、单一重复字符、纯顺序字符与常见弱口令
 * - 长度不足 16 位时至少包含 2 类字符（大小写字母 / 数字 / 符号或非 ASCII 字符）；16 位以上长口令直接放行
 */
export function validateMasterPassword(password: string): MasterPasswordValidationResult {
  if (!password || !password.trim()) {
    return {
      valid: false,
      reason: 'empty',
      message: '主密码不能为空',
    };
  }

  const chars = [...password];
  if (chars.length < MIN_MASTER_PASSWORD_LENGTH) {
    return {
      valid: false,
      reason: 'too_short',
      message: `主密码长度至少需要 ${MIN_MASTER_PASSWORD_LENGTH} 个字符`,
    };
  }

  if (chars.length > MAX_MASTER_PASSWORD_LENGTH) {
    return {
      valid: false,
      reason: 'too_long',
      message: `主密码长度不能超过 ${MAX_MASTER_PASSWORD_LENGTH} 个字符`,
    };
  }

  const normalized = password.trim().toLowerCase();
  if (
    isAllSameChar(password.trim()) ||
    isSimpleSequence(password.trim()) ||
    COMMON_WEAK_PASSWORDS.has(normalized)
  ) {
    return {
      valid: false,
      reason: 'common_or_pattern',
      message: '主密码过于简单，请避免纯重复、顺序字符或常见弱口令',
    };
  }

  if (chars.length < PASSPHRASE_MIN_LENGTH && countCharacterClasses(password) < 2) {
    return {
      valid: false,
      reason: 'low_variety',
      message: '主密码至少需包含字母、数字或符号中的两类（或使用 16 位以上长口令）',
    };
  }

  return { valid: true };
}

export function assertStrongMasterPassword(password: string): void {
  const result = validateMasterPassword(password);
  if (!result.valid) {
    throw new LocalizedError('WEAK_MASTER_PASSWORD', getMasterPasswordReasonI18nKey(result.reason));
  }
}

export function getMasterPasswordReasonI18nKey(
  reason: MasterPasswordRejectReason | undefined,
): MessageKey {
  switch (reason) {
    case 'empty':
      return 'syncUi.cloud.passwordReasonEmpty';
    case 'too_short':
      return 'syncUi.cloud.passwordReasonTooShort';
    case 'too_long':
      return 'syncUi.cloud.passwordReasonTooLong';
    case 'common_or_pattern':
      return 'syncUi.cloud.passwordReasonCommon';
    case 'low_variety':
      return 'syncUi.cloud.passwordReasonLowVariety';
    default:
      return 'syncUi.cloud.passwordRuleHint';
  }
}
