import { lookup as dnsLookup } from 'node:dns/promises';
import type { Plugin } from 'vite';
import { createProxyMiddleware } from 'http-proxy-middleware';
import type { IncomingMessage, ServerResponse } from 'http';
import { isLocalHostname } from '../src/services/proxy-url-policy';

export type ProxyDnsLookupFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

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

/** 在发起上游转发前校验目标主机名解析出的所有 IP 均非本机/私网地址，防止内网域名与 DNS 重绑定 */
export async function assertResolvedPublicProxyHost(
  authority: string,
  lookupFn: ProxyDnsLookupFn = defaultProxyDnsLookup,
): Promise<void> {
  const parsed = parseCanonicalProxyAuthority(authority);
  if (!parsed || isLocalHostname(parsed.hostname)) {
    throw new Error('Blocked unsafe proxy target host');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const records = await lookupFn(host);
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('Unresolved proxy target host');
  }
  if (records.some((record) => !record?.address || isLocalHostname(record.address))) {
    throw new Error('Blocked proxy target resolving to private/local address');
  }
}

// 内联定义以避免声明 `connect` 依赖（运行期由 vite 传递带入 @types/connect）
type NextFunction = (err?: unknown) => void;

/**
 * 扩展的请求类型，包含动态代理目标
 */
interface ExtendedIncomingMessage extends IncomingMessage {
  _dynamicProxyTarget?: string;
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

  try {
    await assertResolvedPublicProxyHost(parsed.hostname);
  } catch {
    writeProxyError(res, 403, 'Blocked proxy target resolving to private or local address');
    return;
  }

  req.url = ensureV1Prefix(parsed.restPath || '/');
  (req as ExtendedIncomingMessage)._dynamicProxyTarget = `https://${parsed.hostname}`;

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
 * 动态 AI API 代理插件
 * 根据路径中的 hostname 动态设置代理目标
 */
export function dynamicAIProxy(): Plugin {
  return {
    name: 'dynamic-ai-proxy',
    configureServer(server) {
      // 创建共享的代理中间件实例
      const proxy = createProxyMiddleware({
        target: 'http://localhost', // 默认目标，会被 router 覆盖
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
          proxyRes: (proxyRes) => {
            // 代理仅承载 API 响应，强制沙箱与禁嗅探，阻止上游 HTML 在开发服务器同源执行脚本
            proxyRes.headers['x-content-type-options'] = 'nosniff';
            proxyRes.headers['content-security-policy'] = "default-src 'none'; sandbox";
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
