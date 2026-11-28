import { lookup as dnsLookup } from 'node:dns/promises';
import { isLocalHostname, isPublicHttpUrl } from '../src/services/proxy-url-policy';

const DEFAULT_MAX_PENDING_EXPORTS = 32;
const DNS_CACHE_TTL_MS = 5_000;
const LOOPBACK_DEV_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const SAFE_DATA_SUBRESOURCE_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif|avif|bmp|x-icon|vnd\.microsoft\.icon);/i;

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupFn = (hostname) => dnsLookup(hostname, { all: true });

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

/**
 * 校验目标 URL 经 DNS 解析后的所有真实连接地址均为公网 IP，防范 DNS 重绑定或内网域名穿透。
 */
export async function assertResolvedPublicUrl(
  url: string,
  lookupFn: DnsLookupFn = defaultDnsLookup,
): Promise<URL> {
  const parsed = assertSafeElectronFetchUrl(url);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const records = await lookupFn(host);
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('Blocked unresolved Electron fetch target host');
  }
  for (const record of records) {
    if (!record?.address || isLocalHostname(record.address)) {
      throw new Error('Blocked Electron fetch target resolving to private/local address');
    }
  }
  return parsed;
}

/**
 * 校验爬虫隔离会话中的页面与子资源请求 URL。
 * 允许公网 http(s)/ws(s)、about:blank、blob: 与安全位图 data: URL；拒绝私网地址及 file: 等危险协议。
 */
export function isSafeScraperRequestUrl(url: string): boolean {
  if (typeof url !== 'string' || !url) return false;
  if (url === 'about:blank' || url.startsWith('blob:')) return true;
  if (url.startsWith('data:')) return SAFE_DATA_SUBRESOURCE_RE.test(url);
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'ws:' ||
      parsed.protocol === 'wss:'
    ) {
      return Boolean(parsed.hostname) && !isLocalHostname(parsed.hostname);
    }
    return false;
  } catch {
    return false;
  }
}

export interface ScraperSessionLike {
  webRequest: {
    onBeforeRequest: (
      listener: (
        details: { url: string },
        callback: (response: { cancel?: boolean }) => void,
      ) => void,
    ) => void;
  };
}

/**
 * 在独立爬虫 Session 上拦截一切不安全请求（含页面脚本 fetch/XHR、子资源、WebSocket 及重定向），
 * 并对公网域名校验真实 DNS 解析地址，阻断本地/内网探测与 DNS 重绑定。
 */
export function installScraperSessionGuards(
  session: ScraperSessionLike,
  lookupFn: DnsLookupFn = defaultDnsLookup,
): void {
  const verifiedHosts = new Map<string, number>();

  const checkHostPublic = async (hostname: string): Promise<boolean> => {
    const now = Date.now();
    const expiresAt = verifiedHosts.get(hostname);
    if (expiresAt !== undefined && expiresAt > now) return true;
    try {
      const records = await lookupFn(hostname);
      if (!Array.isArray(records) || records.length === 0) return false;
      if (records.some((record) => !record?.address || isLocalHostname(record.address))) {
        return false;
      }
      verifiedHosts.set(hostname, now + DNS_CACHE_TTL_MS);
      return true;
    } catch {
      return false;
    }
  };

  session.webRequest.onBeforeRequest((details, callback) => {
    const targetUrl = details.url;
    if (!isSafeScraperRequestUrl(targetUrl)) {
      callback({ cancel: true });
      return;
    }
    if (
      targetUrl === 'about:blank' ||
      targetUrl.startsWith('data:') ||
      targetUrl.startsWith('blob:')
    ) {
      callback({ cancel: false });
      return;
    }
    const hostname = new URL(targetUrl).hostname.replace(/^\[|\]$/g, '');
    void checkHostPublic(hostname)
      .then((allowed) => callback({ cancel: !allowed }))
      .catch(() => callback({ cancel: true }));
  });
}

interface RemoteResponseLike {
  url(): string;
  remoteAddress(): { ip?: string };
}

interface RemoteAddressGuard {
  checkResponse(response: RemoteResponseLike): boolean;
  assertClean(): void;
}

/**
 * 监控 Chromium/Puppeteer 实际建立连接后收到的远端 IP 地址：
 * 即使发生 DNS 重绑定导致 Chromium 独立解析到了本机/私网 IP，也会立即记录违规并在交付内容前中止返回。
 */
export function createRemoteAddressGuard(
  onViolation?: (ip: string, url: string) => void,
): RemoteAddressGuard {
  let violation: { ip: string; url: string } | null = null;
  return {
    checkResponse(response: RemoteResponseLike): boolean {
      const ip = response.remoteAddress()?.ip?.trim();
      if (!ip) return true;
      if (isLocalHostname(ip)) {
        if (!violation) {
          violation = { ip, url: response.url() };
          onViolation?.(ip, response.url());
        }
        return false;
      }
      return true;
    },
    assertClean(): void {
      if (violation) {
        throw new Error(
          `Blocked Electron fetch response from private/local address (${violation.ip})`,
        );
      }
    },
  };
}

/** 拒绝把开发服务器同源挂载的代理路径（如 /api/ai/...）加载进特权主窗口 */
function isBlockedMainWindowPath(pathname: string): boolean {
  const normalized = pathname.toLowerCase();
  return normalized === '/api' || normalized.startsWith('/api/');
}

/** 解析开发服务器允许的本机 origin（仅限本机回环地址，支持动态 PORT / QUASAR_APP_URL） */
function resolveDevServerOrigin(devUrl?: string): string | null {
  if (!devUrl) return null;
  try {
    const parsed = new URL(devUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!LOOPBACK_DEV_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export interface MainWindowUrlOptions {
  isDev: boolean;
  devUrl?: string;
  appFilePrefix?: string;
}

/**
 * 判断主窗口顶层导航目标是否属于本应用自身页面（并排除开发服务器的代理路径）。
 */
export function isAllowedMainWindowUrl(url: string, options: MainWindowUrlOptions): boolean {
  try {
    const parsed = new URL(url);
    if (options.isDev && options.devUrl) {
      const devOrigin = resolveDevServerOrigin(options.devUrl);
      if (devOrigin && parsed.origin === devOrigin && !isBlockedMainWindowPath(parsed.pathname)) {
        return true;
      }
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

export interface TrustedDesktopOriginOptions {
  isPackaged: boolean;
  devUrl?: string;
}

/**
 * 判断 IPC 调用方顶层页面 URL 是否属于可信桌面应用页面：
 * - 打包及文件加载模式允许 file: 协议；
 * - 非打包开发模式仅允许当前配置的本机开发服务 origin，且排除 /api/ 代理路径。
 */
export function isTrustedDesktopOriginUrl(
  url: string,
  options: TrustedDesktopOriginOptions,
): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'file:') return true;
    if (!options.isPackaged) {
      const devOrigin = resolveDevServerOrigin(options.devUrl);
      return Boolean(
        devOrigin && parsed.origin === devOrigin && !isBlockedMainWindowPath(parsed.pathname),
      );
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
