import { app } from 'electron';
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import { isTrustedDesktopOriginUrl } from './electron-security';

function resolveCurrentDevUrl(): string {
  const configured = import.meta.env.QUASAR_APP_URL;
  if (configured) return configured;
  const port = Number(process.env.PORT) || 9000;
  return `http://localhost:${port}`;
}

/** 原生能力仅提供给本应用主窗口顶层页面。 */
export function trustedDesktopSender(
  event: IpcMainInvokeEvent | IpcMainEvent,
  window: BrowserWindow | null,
) {
  return (
    window !== null &&
    !window.isDestroyed() &&
    event.sender === window.webContents &&
    event.senderFrame === window.webContents.mainFrame &&
    isTrustedDesktopOriginUrl(event.senderFrame.url, {
      isPackaged: app.isPackaged,
      devUrl: resolveCurrentDevUrl(),
    })
  );
}
