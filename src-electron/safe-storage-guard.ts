interface CloudSafeStorageBackend {
  isEncryptionAvailable: () => boolean;
  getSelectedStorageBackend?: () => string;
  encryptString: (plainText: string) => Buffer;
  decryptString: (encrypted: Buffer) => string;
}

const CANONICAL_BASE64_RE = /^[A-Za-z0-9+/]+=*$/;
const MAX_DEK_BASE64_LENGTH = 64;
const MAX_CIPHERTEXT_BASE64_LENGTH = 4096;
const DEK_BYTE_LENGTH = 32;

function isValidDekBase64(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_DEK_BASE64_LENGTH ||
    !CANONICAL_BASE64_RE.test(value)
  ) {
    return false;
  }
  const decoded = Buffer.from(value, 'base64');
  return decoded.byteLength === DEK_BYTE_LENGTH && decoded.toString('base64') === value;
}

/**
 * 构造受信任 IPC 守卫后的云同步 DEK 本机密钥保护处理器：
 * - 拒绝非主窗口/非受信任来源；
 * - 排除 Linux `basic_text` 明文回退，仅在系统真实钥匙串可用时启用；
 * - 仅允许加密/解密规范的 32 字节 Base64 DEK，防止被当作任意数据加解密预言机。
 */
export function createCloudVaultKeyHandlers<TEvent>(deps: {
  isTrusted: (event: TEvent) => boolean;
  safeStorage: CloudSafeStorageBackend;
}) {
  const assertTrusted = (event: TEvent) => {
    if (!deps.isTrusted(event)) {
      throw new Error('Untrusted IPC sender');
    }
  };

  const hasRealEncryption = (): boolean => {
    if (!deps.safeStorage.isEncryptionAvailable()) {
      return false;
    }
    if (typeof deps.safeStorage.getSelectedStorageBackend === 'function') {
      const backend = deps.safeStorage.getSelectedStorageBackend();
      if (backend === 'basic_text') {
        return false;
      }
    }
    return true;
  };

  return {
    isAvailable(event: TEvent): boolean {
      assertTrusted(event);
      return hasRealEncryption();
    },

    encrypt(event: TEvent, rawKeyBase64: unknown): string | null {
      assertTrusted(event);
      if (!isValidDekBase64(rawKeyBase64)) {
        throw new Error('Invalid vault key payload');
      }
      if (!hasRealEncryption()) {
        return null;
      }
      try {
        return deps.safeStorage.encryptString(rawKeyBase64).toString('base64');
      } catch {
        return null;
      }
    },

    decrypt(event: TEvent, ciphertextBase64: unknown): string | null {
      assertTrusted(event);
      if (!hasRealEncryption()) {
        return null;
      }
      if (
        typeof ciphertextBase64 !== 'string' ||
        ciphertextBase64.length === 0 ||
        ciphertextBase64.length > MAX_CIPHERTEXT_BASE64_LENGTH ||
        !CANONICAL_BASE64_RE.test(ciphertextBase64)
      ) {
        return null;
      }
      try {
        const plain = deps.safeStorage.decryptString(Buffer.from(ciphertextBase64, 'base64'));
        return isValidDekBase64(plain) ? plain : null;
      } catch {
        return null;
      }
    },
  };
}
