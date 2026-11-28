import { lookup as dnsLookup } from 'node:dns/promises';
import https from 'node:https';
import type { LookupAddress } from 'node:dns';
import type { Plugin } from 'vite';
import { createProxyMiddleware } from 'http-proxy-middleware';
import type { IncomingMessage, ServerResponse } from 'http';
import { isLocalHostname } from '../src/services/proxy-url-policy';

export type ProxyDnsLookupFn = (hostname: string) => Promise<LookupAddress[]>;

const defaultProxyDnsLookup: ProxyDnsLookupFn = (hostname) => dnsLookup(hostname, { all: true });

function parseCanonicalProxyAuthority(authority: string): URL | null {
  const trimmed = authority.trim();
  if (!trimmed || /[\s/@\\?#]/.test(trimmed)) return null;
  try {
    const parsed = new URL(`https://${trimmed}`);
    if (parsed.username || parsed.password) return null;
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
    if (!parsed.hostname || !parsed.hostname.includes('.')) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 校验开发代理目标权威段（host 或 host:port）：经 URL 规范化后拒绝本机/私网及非规范 IP，防范 dev server SSRF */
export function isAllowedProxyHostname(hostname: string): boolean {
  const parsed = parseCanonicalProxyAuthority(hostname);
  if (!parsed) return false;
  return !isLocalHostname(parsed.hostname);
}

type NodeLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

type NodeLookupOptions = { all?: boolean; family?: number };

/**
 * 构造绑定到 `https.Agent` 的自定义 DNS lookup：
 * 在建立真实 TCP 连接的同一刻校验解析结果，仅把已验证为公网的 IP 地址交给 socket 连接，
 * 同时保持原始 hostname 用于 TLS SNI 与证书验证，彻底消除 DNS 重绑定 TOCTOU 竞态。
 */
export function createValidatedPublicLookup(
  lookupFn: ProxyDnsLookupFn = defaultProxyDnsLookup,
): (hostname: string, options: NodeLookupOptions, callback: NodeLookupCallback) => void {
  return (hostname, options, callback) => {
    const cleanHost = hostname.trim().replace(/^\[|\]$/g, '');
    if (!cleanHost || isLocalHostname(cleanHost)) {
      callback(new Error('Blocked proxy target resolving to private/local address'), '');
      return;
    }
    void lookupFn(cleanHost)
      .then((records) => {
        if (!Array.isArray(records) || records.length === 0) {
          callback(new Error('Unresolved proxy target host'), '');
          return;
        }
        if (records.some((record) => !record?.address || isLocalHostname(record.address))) {
          callback(new Error('Blocked proxy target resolving to private/local address'), '');
          return;
        }
        if (options && options.all) {
          callback(null, records);
          return;
        }
        const first = records[0]!;
        callback(null, first.address, first.family);
      })
      .catch((error: unknown) => {
        callback(error instanceof Error ? error : new Error(String(error)), '');
      });
  };
}

// 内联定义以避免声明 `connect` 依赖（运行期由 vite 传递带入 @types/connect）
type NextFunction = (err?: unknown) => void;

/**
 * 扩展的请求类型，包含动态代理目标
 */
interface ExtendedIncomingMessage extends IncomingMessage {
  _dynamicProxyTarget?: string;
  _dynamicProxyUpstreamUrl?: string;
}

const OPENAI_V1_ENDPOINTS = [
  '/models',
  '/chat/completions',
  '/completions',
  '/embeddings',
  '/audio',
  '/files',
  '/fine-tunes',
  '/moderations',
];

function parseHostnameAndRest(path: string): { hostname: string; restPath: string } | null {
  const standard = path.match(/^\/api\/ai\/([^/]+)(\/.*)?$/);
  if (standard && standard[1]) {
    return { hostname: standard[1].trim(), restPath: standard[2] || '/' };
  }
  const rewritten = path.match(/^\/([^/]+)(\/.*)?$/);
  if (rewritten && rewritten[1] && rewritten[1].includes('.')) {
    return { hostname: rewritten[1].trim(), restPath: rewritten[2] || '/' };
  }
  return null;
}

function ensureV1Prefix(finalPath: string): string {
  if (finalPath.startsWith('/v1') || finalPath.startsWith('/v1/')) return finalPath;
  if (OPENAI_V1_ENDPOINTS.some((endpoint) => finalPath.startsWith(endpoint))) {
    return `/v1${finalPath}`;
  }
  return finalPath;
}

function writeProxyError(res: ServerResponse, status: number, message: string): void {
  if (!res || !('statusCode' in res)) return;
  if ('headersSent' in res && res.headersSent) return;
  res.statusCode = status;
  res.end(message);
}

async function handleAiProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  next: NextFunction,
  proxy: (req: IncomingMessage, res: ServerResponse, next: NextFunction) => Promise<void> | void,
): Promise<void> {
  const parsed = parseHostnameAndRest(req.url || '');
  if (!parsed || !isAllowedProxyHostname(parsed.hostname)) {
    writeProxyError(res, 404, 'Invalid proxy path format. Expected: /api/ai/{hostname}/...');
    return;
  }

  req.url = ensureV1Prefix(parsed.restPath || '/');
  (req as ExtendedIncomingMessage)._dynamicProxyTarget = `https://${parsed.hostname}`;
  (req as ExtendedIncomingMessage)._dynamicProxyUpstreamUrl =
    `https://${parsed.hostname}${req.url}`;

  try {
    await proxy(req, res, next);
  } catch (error) {
    writeProxyError(
      res,
      500,
      `Proxy middleware error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * 校验并重写代理上游返回的 3xx Location：
 * - 基于完整上游请求 URL（含原始路径，如 `/tenant-a/v1/chat/completions`）解析相对跳转，
 *   防止路径相对 `Location`（如 `next`）被错误解析到根路径而切到其他租户/后端；
 * - 仅允许与原上游同源且为公网的跳转目标，并重写回 `/api/ai/<原上游主机><path><search>`；
 * - 跨源、私网或无法解析的目标返回 null（由调用方移除 Location 并改为 502）。
 */
export function rewriteSafeUpstreamRedirectLocation(
  locationHeader: string | undefined,
  upstreamRequestUrl: string,
): string | null {
  if (!locationHeader) return null;
  try {
    const base = new URL(upstreamRequestUrl);
    if (base.protocol !== 'https:' || !isAllowedProxyHostname(base.host)) return null;
    const resolved = new URL(locationHeader, base);
    if (resolved.origin !== base.origin || isLocalHostname(resolved.hostname)) return null;
    return `/api/ai/${base.host}${resolved.pathname}${resolved.search}`;
  } catch {
    return null;
  }
}

/**
 * 动态 AI API 代理插件
 * 根据路径中的 hostname 动态设置代理目标
 */
export function dynamicAIProxy(): Plugin {
  return {
    name: 'dynamic-ai-proxy',
    configureServer(server) {
      // 使用绑定已校验公网 IP 的 HTTPS Agent，在真实连接时校验 DNS 并保留原 hostname 做 TLS 校验证书
      const publicOnlyAgent = new https.Agent({
        keepAlive: false,
        lookup: createValidatedPublicLookup() as unknown as NonNullable<
          https.AgentOptions['lookup']
        >,
      });
      // 创建共享的代理中间件实例
      const proxy = createProxyMiddleware({
        target: 'http://localhost', // 默认目标，会被 router 覆盖
        agent: publicOnlyAgent,
        changeOrigin: true,
        secure: true,
        router: (req) => {
          return (req as ExtendedIncomingMessage)._dynamicProxyTarget;
        },
        on: {
          proxyReq: (proxyReq, _req, _res) => {
            // 保留原始请求头，特别是 Authorization
            // 移除可能暴露代理的头部
            proxyReq.removeHeader('x-forwarded-for');
            proxyReq.removeHeader('x-forwarded-host');
            proxyReq.removeHeader('x-forwarded-proto');
          },
          proxyRes: (proxyRes, req) => {
            // 代理仅承载 API 响应，强制沙箱与禁嗅探，阻止上游 HTML 在开发服务器同源执行脚本
            proxyRes.headers['x-content-type-options'] = 'nosniff';
            proxyRes.headers['content-security-policy'] = "default-src 'none'; sandbox";
            const status = proxyRes.statusCode ?? 0;
            const extReq = req as ExtendedIncomingMessage;
            const upstreamRequestUrl =
              extReq._dynamicProxyUpstreamUrl ?? extReq._dynamicProxyTarget;
            if (status >= 300 && status < 400 && upstreamRequestUrl) {
              const rawLocation = Array.isArray(proxyRes.headers.location)
                ? proxyRes.headers.location[0]
                : proxyRes.headers.location;
              const rewritten = rewriteSafeUpstreamRedirectLocation(
                rawLocation,
                upstreamRequestUrl,
              );
              if (rewritten) {
                proxyRes.headers.location = rewritten;
              } else {
                delete proxyRes.headers.location;
                proxyRes.statusCode = 502;
              }
            }
          },
          error: (err, _req, res) => {
            if (res && 'headersSent' in res && !res.headersSent) {
              res.statusCode = 500;
              res.end(`Proxy error: ${err.message}`);
            }
          },
        },
      });

      server.middlewares.use('/api/ai', (req, res, next) => {
        handleAiProxyRequest(req, res, next, proxy).catch((err) => {
          console.error('Proxy middleware error:', err);
          if (res && 'headersSent' in res && !res.headersSent) {
            res.statusCode = 500;
            res.end('Internal Server Error');
          }
        });
      });
    },
  };
}
