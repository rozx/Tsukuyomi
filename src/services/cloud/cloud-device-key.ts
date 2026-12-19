import type {
  CloudDeviceUnlockRecord,
  CloudSyncMetaRecord,
  DesktopCloudVaultKeyAPI,
} from 'src/models/cloud-sync';
import { getDB } from 'src/utils/indexed-db';
import {
  base64ToBytes,
  bytesToBase64,
  importNonExtractableVaultKey,
  type CloudVaultKey,
} from './cloud-crypto';

const DEVICE_UNLOCK_KEY = 'device-unlock';

let writeChain: Promise<void> = Promise.resolve();

function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
  const result = writeChain.then(task, task);
  writeChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function getElectronVaultKeyApi(): DesktopCloudVaultKeyAPI | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.electronAPI?.cloudVaultKey;
}

function isDeviceUnlockRecord(
  record: CloudSyncMetaRecord | undefined,
): record is CloudDeviceUnlockRecord {
  return record !== undefined && record.key === DEVICE_UNLOCK_KEY;
}

function isUsableAesGcmKey(value: unknown): value is CryptoKey {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { type?: unknown; algorithm?: { name?: unknown } };
  return candidate.type === 'secret' && candidate.algorithm?.name === 'AES-GCM';
}

async function deleteIfSameTimestamp(expectedSavedAt: number): Promise<void> {
  await enqueueWrite(async () => {
    try {
      const db = await getDB();
      const current = await db.get('cloud-sync-meta', DEVICE_UNLOCK_KEY);
      if (isDeviceUnlockRecord(current) && current.savedAt === expectedSavedAt) {
        await db.delete('cloud-sync-meta', DEVICE_UNLOCK_KEY);
      }
    } catch {
      // 忽略清理异常，不影响应用降级回锁定态
    }
  });
}

async function tryEncryptViaElectron(rawKeyBytes: Uint8Array): Promise<string | null> {
  const api = getElectronVaultKeyApi();
  if (!api) return null;
  try {
    if (!(await api.isAvailable())) return null;
    const encrypted = await api.encrypt(bytesToBase64(rawKeyBytes));
    return encrypted && encrypted.length > 0 ? encrypted : null;
  } catch {
    return null;
  }
}

async function restoreFromElectronRecord(
  record: CloudDeviceUnlockRecord,
): Promise<CryptoKey | null> {
  if (!record.encryptedVaultKey) {
    await deleteIfSameTimestamp(record.savedAt);
    return null;
  }
  const api = getElectronVaultKeyApi();
  if (!api) return null;
  try {
    if (!(await api.isAvailable())) return null;
    const plainBase64 = await api.decrypt(record.encryptedVaultKey);
    if (!plainBase64) {
      await deleteIfSameTimestamp(record.savedAt);
      return null;
    }
    const raw = base64ToBytes(plainBase64);
    try {
      if (raw.byteLength !== 32) {
        await deleteIfSameTimestamp(record.savedAt);
        return null;
      }
      return await importNonExtractableVaultKey(raw);
    } finally {
      raw.fill(0);
    }
  } catch {
    await deleteIfSameTimestamp(record.savedAt);
    return null;
  }
}

/**
 * 本机受保护云同步解锁密钥存储服务（零 Pinia 依赖）：
 * - Electron 桌面端优先使用系统钥匙串 `safeStorage` 加密后落盘；
 * - Web 端及无系统钥匙串的桌面环境自动使用不可导出（`extractable: false`）WebCrypto `CryptoKey`
 *   直接通过 IndexedDB Structured Clone 持久化；
 * - 全部写/清操作串行排队，杜绝未 await 的 `clear()` 与后续 `save()`/`load()` 竞态。
 */
export class CloudDeviceKeyService {
  static save(userId: string, vaultKey: CloudVaultKey): Promise<boolean> {
    return enqueueWrite(async () => {
      try {
        const db = await getDB();
        const savedAt = Date.now();
        if (vaultKey instanceof Uint8Array) {
          const encryptedVaultKey = await tryEncryptViaElectron(vaultKey);
          if (encryptedVaultKey) {
            const record: CloudDeviceUnlockRecord = {
              key: DEVICE_UNLOCK_KEY,
              userId,
              backend: 'electron-safe-storage',
              encryptedVaultKey,
              savedAt,
            };
            await db.put('cloud-sync-meta', record);
            return true;
          }
        }

        const cryptoKey =
          vaultKey instanceof Uint8Array ? await importNonExtractableVaultKey(vaultKey) : vaultKey;
        const record: CloudDeviceUnlockRecord = {
          key: DEVICE_UNLOCK_KEY,
          userId,
          backend: 'webcrypto-key',
          cryptoKey,
          savedAt,
        };
        await db.put('cloud-sync-meta', record);
        return true;
      } catch (err) {
        console.warn('[cloud-sync] 保存本机解锁密钥失败，已降级为仅内存解锁:', err);
        return false;
      }
    });
  }

  static async load(userId: string): Promise<CryptoKey | null> {
    await writeChain;
    try {
      const db = await getDB();
      const record = await db.get('cloud-sync-meta', DEVICE_UNLOCK_KEY);
      if (!isDeviceUnlockRecord(record)) return null;
      if (record.userId !== userId) {
        await deleteIfSameTimestamp(record.savedAt);
        return null;
      }
      if (record.backend === 'electron-safe-storage') {
        return await restoreFromElectronRecord(record);
      }
      if (!isUsableAesGcmKey(record.cryptoKey)) {
        await deleteIfSameTimestamp(record.savedAt);
        return null;
      }
      return record.cryptoKey;
    } catch {
      return null;
    }
  }

  static clear(): Promise<void> {
    return enqueueWrite(async () => {
      try {
        const db = await getDB();
        await db.delete('cloud-sync-meta', DEVICE_UNLOCK_KEY);
      } catch {
        // 忽略数据库未就绪或已关闭时的清理错误
      }
    });
  }
}
