import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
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
  remoteAddress(): { ip?: string; port?: number };
}

interface RemoteAddressGuard {
  checkResponse(response: RemoteResponseLike): boolean;
  assertClean(): void;
}

interface RemoteAddressGuardOptions {
  allowedProxyEndpoints?: ReadonlySet<string>;
  onViolation?: (ip: string, url: string) => void;
}

const DEFAULT_PROXY_PORTS: Record<string, number> = {
  PROXY: 80,
  HTTP: 80,
  HTTPS: 443,
  SOCKS: 1080,
  SOCKS4: 1080,
  SOCKS5: 1080,
};

function normalizeIpLiteral(ip: string | undefined): string {
  if (!ip) return '';
  return ip
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
}

function parsePacHostPort(
  rawHostPort: string,
  defaultPort: number,
): { host: string; port: number } | null {
  const trimmed = rawHostPort.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('[')) {
    const closeBracket = trimmed.indexOf(']');
    if (closeBracket === -1) return null;
    const host = trimmed.slice(1, closeBracket).toLowerCase();
    const rest = trimmed.slice(closeBracket + 1);
    const port = rest.startsWith(':') ? Number(rest.slice(1)) : defaultPort;
    return host && Number.isInteger(port) && port > 0 && port <= 65535 ? { host, port } : null;
  }
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx === -1) {
    return { host: trimmed.toLowerCase(), port: defaultPort };
  }
  const host = trimmed.slice(0, colonIdx).toLowerCase();
  const port = Number(trimmed.slice(colonIdx + 1));
  return host && Number.isInteger(port) && port > 0 && port <= 65535 ? { host, port } : null;
}

/**
 * 判断 `session.resolveProxy(url)` 返回的 PAC 结果是否配置了非 DIRECT 系统代理。
 */
export function hasConfiguredSystemProxy(proxyString: string | null | undefined): boolean {
  if (!proxyString) return false;
  return proxyString
    .split(';')
    .map((part) => part.trim())
    .some((part) => {
      if (!part) return false;
      const scheme = part.split(/\s+/)[0]?.toUpperCase();
      return Boolean(scheme && scheme !== 'DIRECT' && scheme in DEFAULT_PROXY_PORTS);
    });
}

/**
 * 解析 `session.resolveProxy(url)` 返回的 PAC 代理列表，得到精确的 `ip:port` 合法代理端点集合，
 * 使本地/局域网系统代理（如 Clash / v2ray）不会误触发私网远端 IP 阻断，同时仍拦截其他私网端口。
 */
export async function parseProxyEndpoints(
  proxyString: string | null | undefined,
  lookupFn: DnsLookupFn = defaultDnsLookup,
): Promise<Set<string>> {
  const endpoints = new Set<string>();
  if (!proxyString) return endpoints;

  for (const rawEntry of proxyString.split(';')) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const [rawScheme, rawHostPort] = entry.split(/\s+/);
    const scheme = rawScheme?.toUpperCase();
    if (!scheme || scheme === 'DIRECT' || !rawHostPort) continue;
    const defaultPort = DEFAULT_PROXY_PORTS[scheme];
    if (!defaultPort) continue;
    const parsed = parsePacHostPort(rawHostPort, defaultPort);
    if (!parsed) continue;

    if (parsed.host === 'localhost') {
      endpoints.add(`127.0.0.1:${parsed.port}`);
      endpoints.add(`::1:${parsed.port}`);
      continue;
    }
    if (isIP(parsed.host) !== 0) {
      endpoints.add(`${parsed.host}:${parsed.port}`);
      continue;
    }
    try {
      const records = await lookupFn(parsed.host);
      for (const record of records) {
        const ip = normalizeIpLiteral(record?.address);
        if (ip) endpoints.add(`${ip}:${parsed.port}`);
      }
    } catch {
      // 无法解析的代理主机名不加入白名单
    }
  }
  return endpoints;
}

function isAllowedProxyPeer(
  ip: string,
  port: number | undefined,
  allowedProxyEndpoints: ReadonlySet<string> | undefined,
): boolean {
  if (!allowedProxyEndpoints || allowedProxyEndpoints.size === 0) return false;
  if (typeof port === 'number' && Number.isInteger(port)) {
    return allowedProxyEndpoints.has(`${ip}:${port}`);
  }
  return false;
}

/**
 * 监控 Chromium/Puppeteer 实际建立连接后收到的远端 IP 地址：
 * 放行与已配置代理精确匹配的 `ip:port` peer，拦截任何未授权的本机/私网地址并在交付内容前中止返回。
 */
export function createRemoteAddressGuard(
  optionsOrCallback?: RemoteAddressGuardOptions | ((ip: string, url: string) => void),
): RemoteAddressGuard {
  const options: RemoteAddressGuardOptions =
    typeof optionsOrCallback === 'function'
      ? { onViolation: optionsOrCallback }
      : (optionsOrCallback ?? {});
  let violation: { ip: string; url: string } | null = null;
  return {
    checkResponse(response: RemoteResponseLike): boolean {
      const remote = response.remoteAddress();
      const ip = normalizeIpLiteral(remote?.ip);
      if (!ip) return true;
      if (!isLocalHostname(ip)) return true;
      if (isAllowedProxyPeer(ip, remote?.port, options.allowedProxyEndpoints)) {
        return true;
      }
      if (!violation) {
        violation = { ip, url: response.url() };
        options.onViolation?.(ip, response.url());
      }
      return false;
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
