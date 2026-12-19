import { describe, expect, it } from 'vitest';
import {
  decryptVaultItem,
  deriveMasterKey,
  encryptVaultItem,
  formatRecoveryKey,
  generateRecoveryKey,
  generateVaultKey,
  parseRecoveryKey,
  splitMasterKey,
  splitRecoveryKey,
  unwrapVaultKey,
  wrapVaultKey,
} from 'src/services/cloud/cloud-crypto';

describe('cloud-crypto (zero-knowledge E2EE primitives)', () => {
  it('derives deterministic masterKey via PBKDF2-SHA256 and domain-separates authKey vs wrappingKey', async () => {
    const salt = new Uint8Array(16).fill(7);
    const m1 = await deriveMasterKey(
      'correct-horse-battery-staple',
      'pbkdf2-sha256',
      { iterations: 10_000 },
      salt,
    );
    const m2 = await deriveMasterKey(
      'correct-horse-battery-staple',
      'pbkdf2-sha256',
      { iterations: 10_000 },
      salt,
    );
    const m3 = await deriveMasterKey(
      'wrong-password',
      'pbkdf2-sha256',
      { iterations: 10_000 },
      salt,
    );

    expect(m1.byteLength).toBe(32);
    expect(Array.from(m1)).toEqual(Array.from(m2));
    expect(Array.from(m1)).not.toEqual(Array.from(m3));

    const split1 = await splitMasterKey(m1);
    const split2 = await splitMasterKey(m2);
    expect(split1.authKeyBase64).toBe(split2.authKeyBase64);
    expect(Array.from(split1.wrappingKey)).toEqual(Array.from(split2.wrappingKey));
    expect(split1.authKeyBase64).not.toBe(Buffer.from(split1.wrappingKey).toString('base64'));
  });

  it('wraps and unwraps a 256-bit DEK vaultKey and rejects wrong wrapping key', async () => {
    const dek = generateVaultKey();
    expect(dek.byteLength).toBe(32);

    const wrapKeyA = generateVaultKey();
    const wrapKeyB = generateVaultKey();

    const wrapped = await wrapVaultKey(dek, wrapKeyA);
    const unwrapped = await unwrapVaultKey(wrapped, wrapKeyA);
    expect(Array.from(unwrapped)).toEqual(Array.from(dek));

    await expect(unwrapVaultKey(wrapped, wrapKeyB)).rejects.toThrow();
  });

  it('generates human-readable Recovery Key and tolerates case/spaces/hyphens on parse', async () => {
    const rec = generateRecoveryKey();
    expect(rec.rawBytes.byteLength).toBe(32);
    expect(rec.formatted).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4})+$/);
    expect(formatRecoveryKey(rec.rawBytes)).toBe(rec.formatted);

    const messy = `  ${rec.formatted.toLowerCase().replace(/-/g, ' ')}  `;
    const parsed = parseRecoveryKey(messy);
    expect(Array.from(parsed)).toEqual(Array.from(rec.rawBytes));

    const split = await splitRecoveryKey(parsed);
    const dek = generateVaultKey();
    const wrappedByRec = await wrapVaultKey(dek, split.recoveryWrappingKey);
    const restored = await unwrapVaultKey(wrappedByRec, split.recoveryWrappingKey);
    expect(Array.from(restored)).toEqual(Array.from(dek));
  });

  it('encrypts with gzip + AES-256-GCM bound to AAD and rejects swapped keys or users', async () => {
    const dek = generateVaultKey();
    const payload = {
      chapterId: 'ch01',
      paragraphs: [
        {
          id: 'p1',
          text: '月が綺麗ですね。'.repeat(20),
          translations: [{ id: 't1', translation: '今晚月色真美。' }],
        },
      ],
    };

    const ciphertext = await encryptVaultItem(dek, 'user-a', 'chapter:book1:ch01', 1, payload);
    const decrypted = await decryptVaultItem<typeof payload>(
      dek,
      'user-a',
      'chapter:book1:ch01',
      1,
      ciphertext,
    );
    expect(decrypted).toEqual(payload);

    // Swapped item key must fail AAD verification
    await expect(
      decryptVaultItem(dek, 'user-a', 'chapter:book1:ch02', 1, ciphertext),
    ).rejects.toThrow();

    // Swapped userId must fail AAD verification
    await expect(
      decryptVaultItem(dek, 'user-b', 'chapter:book1:ch01', 1, ciphertext),
    ).rejects.toThrow();
  });
});
