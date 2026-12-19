import { ipcMain, safeStorage, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { createCloudVaultKeyHandlers } from './safe-storage-guard';
import { trustedDesktopSender } from './trusted-sender';

export function registerCloudSafeStorageIpc(getWindow: () => BrowserWindow | null): void {
  const handlers = createCloudVaultKeyHandlers<IpcMainInvokeEvent>({
    isTrusted: (event) => trustedDesktopSender(event, getWindow()),
    safeStorage: {
      isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
      ...(typeof safeStorage.getSelectedStorageBackend === 'function'
        ? { getSelectedStorageBackend: () => safeStorage.getSelectedStorageBackend() }
        : {}),
      encryptString: (plain) => safeStorage.encryptString(plain),
      decryptString: (encrypted) => safeStorage.decryptString(encrypted),
    },
  });

  ipcMain.handle('cloud-vault-key:isAvailable', (event) => handlers.isAvailable(event));
  ipcMain.handle('cloud-vault-key:encrypt', (event, rawKeyBase64: unknown) =>
    handlers.encrypt(event, rawKeyBase64),
  );
  ipcMain.handle('cloud-vault-key:decrypt', (event, ciphertextBase64: unknown) =>
    handlers.decrypt(event, ciphertextBase64),
  );
}
