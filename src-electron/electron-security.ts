import { isPublicHttpUrl } from '../src/services/proxy-url-policy';

const DEFAULT_MAX_PENDING_EXPORTS = 32;

export interface PendingExportRegistry {
  register(filePath: string): void;
  consume(filePath: string): boolean;
}

/**
 * 登记经主进程原生保存对话框选中的导出路径，供 `export-settings-save` IPC 一次性消费。
 * 防止渲染进程或任意脚本向磁盘任意路径写入文件。
 */
export function createPendingExportRegistry(
  maxEntries = DEFAULT_MAX_PENDING_EXPORTS,
): PendingExportRegistry {
  const pending = new Set<string>();
  return {
    register(filePath: string): void {
      if (typeof filePath !== 'string' || !filePath) return;
      if (pending.has(filePath)) pending.delete(filePath);
      pending.add(filePath);
      while (pending.size > maxEntries) {
        const oldest = pending.values().next().value;
        if (oldest === undefined) break;
        pending.delete(oldest);
      }
    },
    consume(filePath: string): boolean {
      if (typeof filePath !== 'string' || !filePath) return false;
      return pending.delete(filePath);
    },
  };
}

/**
 * 校验 Electron 爬虫抓取目标：仅允许公网 http(s) 地址，拒绝 file://、javascript: 及本机/私网地址。
 */
export function assertSafeElectronFetchUrl(url: string): URL {
  if (typeof url !== 'string' || !isPublicHttpUrl(url)) {
    throw new Error('Blocked unsafe Electron fetch target URL');
  }
  return new URL(url);
}

export interface MainWindowUrlOptions {
  isDev: boolean;
  devUrl?: string;
  appFilePrefix?: string;
}

/**
 * 判断主窗口顶层导航目标是否属于本应用自身页面。
 */
export function isAllowedMainWindowUrl(url: string, options: MainWindowUrlOptions): boolean {
  try {
    const parsed = new URL(url);
    if (options.isDev && options.devUrl) {
      const devOrigin = new URL(options.devUrl).origin;
      if (parsed.origin === devOrigin) return true;
    }
    if (parsed.protocol === 'file:') {
      if (!options.appFilePrefix) return false;
      return parsed.href.startsWith(options.appFilePrefix);
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 生成仅使用 textContent 的调试错误页脚本，避免通过 innerHTML 拼接路径或错误信息引入注入。
 */
export function buildDebugErrorScript(title: string, lines: string[], color?: string): string {
  const payload = JSON.stringify({ title, lines, color: color ?? '' });
  return `(() => {
    const data = ${payload};
    const root = document.createElement('div');
    root.style.padding = '20px';
    root.style.fontFamily = 'monospace';
    if (data.color) root.style.color = data.color;
    const h1 = document.createElement('h1');
    h1.textContent = data.title;
    root.appendChild(h1);
    for (const line of data.lines) {
      const p = document.createElement('p');
      p.textContent = line;
      root.appendChild(p);
    }
    document.body.replaceChildren(root);
  })();`;
}
