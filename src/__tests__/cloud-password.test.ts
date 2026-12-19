import { describe, expect, it } from 'vitest';
import {
  MIN_MASTER_PASSWORD_LENGTH,
  assertStrongMasterPassword,
  validateMasterPassword,
} from 'src/services/cloud/cloud-password';

describe('cloud master password strength validation', () => {
  it('rejects empty, short, whitespace-only, repeated, sequential, and common weak passwords', () => {
    expect(MIN_MASTER_PASSWORD_LENGTH).toBe(10);

    for (const weak of [
      '',
      '   ',
      'short9!',
      '123456789',
      '1234567890',
      'abcdefghij',
      'aaaaaaaaaa',
      'password123',
      'qwerty12345',
      'onlylowercase',
      '111111111111',
    ]) {
      const res = validateMasterPassword(weak);
      expect(res.valid, `expected "${weak}" to be rejected`).toBe(false);
      expect(() => assertStrongMasterPassword(weak)).toThrow();
    }
  });

  it('rejects excessively long passwords over 256 characters', () => {
    const res = validateMasterPassword('Aa1!' + 'x'.repeat(260));
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('too_long');
  });

  it('accepts passwords >= 10 chars with at least 2 character classes and passphrases >= 16 chars', () => {
    for (const strong of [
      'Moonlit2026',
      'tsukuyomi-key!',
      'correct horse battery staple',
      '月詠云同步测试密码123',
      'S3cur3#V@ultKey!',
    ]) {
      const res = validateMasterPassword(strong);
      expect(res.valid, `expected "${strong}" to be accepted`).toBe(true);
      expect(() => assertStrongMasterPassword(strong)).not.toThrow();
    }
  });
});
