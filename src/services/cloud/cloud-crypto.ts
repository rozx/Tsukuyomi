import { gunzipSync, gzipSync } from 'fflate';
import type { CloudKdfAlg, CloudKdfParams } from 'src/models/cloud-sync';
import { LocalizedError } from 'src/utils/localized-error';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const AUTH_INFO = 'tsukuyomi-auth-v1';
const WRAP_INFO = 'tsukuyomi-wrap-v1';
const RECOVERY_AUTH_INFO = 'tsukuyomi-recovery-auth-v1';
const RECOVERY_WRAP_INFO = 'tsukuyomi-recovery-wrap-v1';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const GCM_IV_BYTES = 12;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function randomCryptoBytes(length: number): Uint8Array {
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  return buf;
}

export function generateVaultKey(): Uint8Array {
  return randomCryptoBytes(32);
}

function encodeBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function decodeBase32(cleaned: string): Uint8Array {
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) {
      throw new LocalizedError(
        'CLOUD_INVALID_RECOVERY_KEY',
        'syncUi.cloud.errors.invalidRecoveryKey',
      );
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(bytes);
}

export function formatRecoveryKey(rawBytes: Uint8Array): string {
  const b32 = encodeBase32(rawBytes);
  const groups: string[] = [];
  for (let i = 0; i < b32.length; i += 4) {
    groups.push(b32.slice(i, i + 4));
  }
  return groups.join('-');
}

export function generateRecoveryKey(): { rawBytes: Uint8Array; formatted: string } {
  const rawBytes = randomCryptoBytes(32);
  return { rawBytes, formatted: formatRecoveryKey(rawBytes) };
}

export function parseRecoveryKey(input: string): Uint8Array {
  const cleaned = input.toUpperCase().replace(/[^A-Z2-7]/g, '');
  if (cleaned.length < 52) {
    throw new LocalizedError(
      'CLOUD_INVALID_RECOVERY_KEY',
      'syncUi.cloud.errors.invalidRecoveryKey',
    );
  }
  const bytes = decodeBase32(cleaned);
  if (bytes.byteLength !== 32) {
    throw new LocalizedError(
      'CLOUD_INVALID_RECOVERY_KEY',
      'syncUi.cloud.errors.invalidRecoveryKey',
    );
  }
  return bytes;
}

export async function deriveMasterKey(
  password: string,
  kdfAlg: CloudKdfAlg,
  kdfParams: CloudKdfParams,
  salt: Uint8Array,
): Promise<Uint8Array> {
  if (kdfAlg !== 'pbkdf2-sha256') {
    throw new LocalizedError('CLOUD_UNSUPPORTED_KDF', 'syncUi.cloud.errors.unsupportedKdf', {
      alg: kdfAlg,
    });
  }
  const iterations = 'iterations' in kdfParams ? kdfParams.iterations : 600_000;
  const baseKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(textEncoder.encode(password)),
    { name: 'PBKDF2' },
    false,
    ['deriveBits'],
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: toArrayBuffer(salt),
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    256,
  );
  return new Uint8Array(derived);
}

async function hkdfDerive32(secretBytes: Uint8Array, info: string): Promise<Uint8Array> {
  const ikm = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(secretBytes),
    { name: 'HKDF' },
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),
      info: toArrayBuffer(textEncoder.encode(info)),
    },
    ikm,
    256,
  );
  return new Uint8Array(bits);
}

export async function splitMasterKey(masterKeyBytes: Uint8Array): Promise<{
  authKeyBase64: string;
  wrappingKey: Uint8Array;
}> {
  const [authKey, wrappingKey] = await Promise.all([
    hkdfDerive32(masterKeyBytes, AUTH_INFO),
    hkdfDerive32(masterKeyBytes, WRAP_INFO),
  ]);
  return {
    authKeyBase64: bytesToBase64(authKey),
    wrappingKey,
  };
}

export async function splitRecoveryKey(recoveryKeyBytes: Uint8Array): Promise<{
  recoveryAuthKeyBase64: string;
  recoveryWrappingKey: Uint8Array;
}> {
  const [authKey, wrappingKey] = await Promise.all([
    hkdfDerive32(recoveryKeyBytes, RECOVERY_AUTH_INFO),
    hkdfDerive32(recoveryKeyBytes, RECOVERY_WRAP_INFO),
  ]);
  return {
    recoveryAuthKeyBase64: bytesToBase64(authKey),
    recoveryWrappingKey: wrappingKey,
  };
}

export type CloudVaultKey = Uint8Array | CryptoKey;

/**
 * 将原始 32 字节 DEK 导入为不可导出（extractable: false）的 AES-256-GCM WebCrypto CryptoKey，
 * 供内存加解密与浏览器 IndexedDB Structured Clone 受保护持久化复用。
 */
export async function importNonExtractableVaultKey(rawKeyBytes: Uint8Array): Promise<CryptoKey> {
  if (rawKeyBytes.byteLength !== 32) {
    throw new Error('DEK 长度异常');
  }
  return crypto.subtle.importKey('raw', toArrayBuffer(rawKeyBytes), { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

async function resolveAesGcmKey(
  vaultKey: CloudVaultKey,
  usage: 'encrypt' | 'decrypt',
): Promise<CryptoKey> {
  if (!(vaultKey instanceof Uint8Array)) {
    return vaultKey;
  }
  return crypto.subtle.importKey('raw', toArrayBuffer(vaultKey), { name: 'AES-GCM' }, false, [
    usage,
  ]);
}

async function aesGcmEncrypt(
  keyInput: CloudVaultKey,
  plaintext: Uint8Array,
  aad?: Uint8Array,
): Promise<Uint8Array> {
  const key = await resolveAesGcmKey(keyInput, 'encrypt');
  const iv = randomCryptoBytes(GCM_IV_BYTES);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(iv),
        ...(aad ? { additionalData: toArrayBuffer(aad) } : {}),
      },
      key,
      toArrayBuffer(plaintext),
    ),
  );
  const combined = new Uint8Array(GCM_IV_BYTES + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(ciphertext, GCM_IV_BYTES);
  return combined;
}

async function aesGcmDecrypt(
  keyInput: CloudVaultKey,
  envelope: Uint8Array,
  aad?: Uint8Array,
): Promise<Uint8Array> {
  if (envelope.byteLength <= GCM_IV_BYTES + 16) {
    throw new LocalizedError('CLOUD_DECRYPT_FAILED', 'syncUi.cloud.errors.decryptFailed');
  }
  const iv = envelope.subarray(0, GCM_IV_BYTES);
  const ciphertext = envelope.subarray(GCM_IV_BYTES);
  const key = await resolveAesGcmKey(keyInput, 'decrypt');
  const plain = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      ...(aad ? { additionalData: toArrayBuffer(aad) } : {}),
    },
    key,
    toArrayBuffer(ciphertext),
  );
  return new Uint8Array(plain);
}

export async function wrapVaultKey(
  vaultKeyBytes: Uint8Array,
  wrappingKeyBytes: Uint8Array,
): Promise<string> {
  const envelope = await aesGcmEncrypt(wrappingKeyBytes, vaultKeyBytes);
  return bytesToBase64(envelope);
}

export async function unwrapVaultKey(
  wrappedVaultKeyBase64: string,
  wrappingKeyBytes: Uint8Array,
): Promise<Uint8Array> {
  const raw = await aesGcmDecrypt(wrappingKeyBytes, base64ToBytes(wrappedVaultKeyBase64));
  if (raw.byteLength !== 32) {
    throw new LocalizedError('CLOUD_DECRYPT_FAILED', 'syncUi.cloud.errors.decryptFailed');
  }
  return raw;
}

function makeItemAad(userId: string, vaultKey: string, cipherVersion: number): Uint8Array {
  return textEncoder.encode(`${userId}:${vaultKey}:v${cipherVersion}`);
}

/**
 * 加密单条云端密文项：JSON → UTF-8 → gzip → AES-256-GCM（AAD 绑定 userId:key:v<cipherVersion>）→ Base64
 */
export async function encryptVaultItem(
  vaultKey: CloudVaultKey,
  userId: string,
  itemKey: string,
  cipherVersion: number,
  payload: unknown,
): Promise<string> {
  const compressed = gzipSync(textEncoder.encode(JSON.stringify(payload)));
  const envelope = await aesGcmEncrypt(
    vaultKey,
    compressed,
    makeItemAad(userId, itemKey, cipherVersion),
  );
  return bytesToBase64(envelope);
}

/**
 * 解密单条云端密文项：Base64 → AES-256-GCM（校验 AAD + Tag）→ gunzip → UTF-8 → JSON
 */
export async function decryptVaultItem<T>(
  vaultKey: CloudVaultKey,
  userId: string,
  itemKey: string,
  cipherVersion: number,
  ciphertextBase64: string,
): Promise<T> {
  const compressed = await aesGcmDecrypt(
    vaultKey,
    base64ToBytes(ciphertextBase64),
    makeItemAad(userId, itemKey, cipherVersion),
  );
  const jsonText = textDecoder.decode(gunzipSync(compressed));
  return JSON.parse(jsonText) as T;
}

export async function sha256HexString(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(textEncoder.encode(input)));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
