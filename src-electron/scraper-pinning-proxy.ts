import { lookup as dnsLookup } from 'node:dns/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { ClientRequest, IncomingMessage, RequestOptions, ServerResponse } from 'node:http';
import { connect as netConnect } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Socket } from 'node:net';
import { isLocalHostname } from '../src/services/proxy-url-policy';
import type { DnsLookupFn } from './electron-security';

const UPSTREAM_TIMEOUT_MS = 30_000;
const defaultDnsLookup: DnsLookupFn = (hostname) => dnsLookup(hostname, { all: true });

interface PinningProxyDeps {
  lookupFn?: DnsLookupFn;
  connectFn?: (options: { host: string; port: number; family: number }) => Duplex;
  httpRequestFn?: (
    options: RequestOptions,
    callback: (res: IncomingMessage) => void,
  ) => ClientRequest;
}

interface ScraperPinningProxy {
  port: number;
  proxyRules: string;
  close(): Promise<void>;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

async function resolvePinnedPublicAddress(
  hostname: string,
  lookupFn: DnsLookupFn,
): Promise<{ address: string; family: number }> {
  const cleanHost = hostname.trim().replace(/^\[|\]$/g, '');
  if (!cleanHost || isLocalHostname(cleanHost)) {
    throw new Error('Blocked private/local proxy target host');
  }
  const records = await lookupFn(cleanHost);
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('Blocked unresolved proxy target host');
  }
  for (const record of records) {
    if (!record?.address || isLocalHostname(record.address)) {
      throw new Error('Blocked proxy target resolving to private/local address');
    }
  }
  const primary = records[0]!;
  const family =
    primary.family === 4 || primary.family === 6
      ? primary.family
      : primary.address.includes(':')
        ? 6
        : 4;
  return { address: primary.address, family };
}

function parseConnectTarget(rawUrl: string): { host: string; port: number } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let host: string;
  let portStr: string;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']:');
    if (closeIdx === -1) return null;
    host = trimmed.slice(1, closeIdx);
    portStr = trimmed.slice(closeIdx + 2);
  } else {
    const colonIdx = trimmed.lastIndexOf(':');
    if (colonIdx <= 0) return null;
    host = trimmed.slice(0, colonIdx);
    portStr = trimmed.slice(colonIdx + 1);
  }
  const port = Number(portStr);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function stripProxyHeaders(headers: IncomingMessage['headers'], fallbackHost: string) {
  const cleaned: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
    cleaned[key] = value;
  }
  if (!cleaned.host) cleaned.host = fallbackHost;
  return cleaned;
}

function safeDestroy(stream: Duplex | null | undefined): void {
  if (stream && !stream.destroyed) {
    stream.destroy();
  }
}

function handleConnectTunnel(
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  deps: Required<PinningProxyDeps>,
  activeSockets: Set<Duplex>,
): void {
  activeSockets.add(clientSocket);
  clientSocket.once('close', () => activeSockets.delete(clientSocket));

  const target = parseConnectTarget(req.url ?? '');
  if (!target) {
    clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }

  void resolvePinnedPublicAddress(target.host, deps.lookupFn)
    .then((resolved) => {
      if (clientSocket.destroyed) return;
      const upstream = deps.connectFn({
        host: resolved.address,
        port: target.port,
        family: resolved.family,
      });
      activeSockets.add(upstream);
      upstream.once('close', () => {
        activeSockets.delete(upstream);
        safeDestroy(clientSocket);
      });
      clientSocket.once('close', () => safeDestroy(upstream));
      clientSocket.on('error', () => safeDestroy(upstream));
      upstream.on('error', () => {
        if (!clientSocket.destroyed && !clientSocket.writableEnded) {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        }
        safeDestroy(clientSocket);
      });
      const timer = setTimeout(() => {
        safeDestroy(upstream);
        safeDestroy(clientSocket);
      }, UPSTREAM_TIMEOUT_MS);
      timer.unref?.();
      upstream.once('close', () => clearTimeout(timer));

      upstream.once('connect', () => {
        clearTimeout(timer);
        if (clientSocket.destroyed) {
          safeDestroy(upstream);
          return;
        }
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
    })
    .catch(() => {
      if (!clientSocket.destroyed) {
        clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      }
    });
}

function handlePlainHttpProxy(
  req: IncomingMessage,
  res: ServerResponse,
  deps: Required<PinningProxyDeps>,
): void {
  let parsed: URL;
  try {
    parsed = new URL(req.url ?? '');
  } catch {
    res.writeHead(400, { Connection: 'close' });
    res.end('Bad Request');
    return;
  }
  if (parsed.protocol !== 'http:') {
    res.writeHead(403, { Connection: 'close' });
    res.end('Forbidden');
    return;
  }

  void resolvePinnedPublicAddress(parsed.hostname, deps.lookupFn)
    .then((resolved) => {
      const port = parsed.port ? Number(parsed.port) : 80;
      const upstreamOptions: RequestOptions = {
        host: resolved.address,
        port,
        family: resolved.family,
        method: req.method ?? 'GET',
        path: `${parsed.pathname}${parsed.search}`,
        headers: stripProxyHeaders(req.headers, parsed.host),
        timeout: UPSTREAM_TIMEOUT_MS,
      };
      const upstreamReq = deps.httpRequestFn(upstreamOptions, (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      });
      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('Upstream proxy timeout'));
      });
      upstreamReq.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(502, { Connection: 'close' });
        }
        if (!res.writableEnded) res.end('Bad Gateway');
      });
      req.pipe(upstreamReq);
    })
    .catch(() => {
      if (!res.headersSent) {
        res.writeHead(403, { Connection: 'close' });
      }
      if (!res.writableEnded) res.end('Forbidden');
    });
}

/**
 * 为隔离爬虫会话创建一次性本地公网 IP 固定代理（仅监听 127.0.0.1 随机端口）：
 * 在真正打开上游 TCP 连接的瞬间解析并验证 DNS 全部记录为公网 IP，直接连接校验后的公网 IP，
 * 从连接层彻底杜绝 DNS 重绑定（TOCTOU）向内网/本机服务发包，同时保持 Chromium 端到端 TLS。
 */
export async function createScraperPinningProxy(
  deps: PinningProxyDeps = {},
): Promise<ScraperPinningProxy> {
  const resolvedDeps: Required<PinningProxyDeps> = {
    lookupFn: deps.lookupFn ?? defaultDnsLookup,
    connectFn: deps.connectFn ?? ((opts) => netConnect(opts)),
    httpRequestFn: deps.httpRequestFn ?? ((opts, cb) => httpRequest(opts, cb)),
  };
  const activeSockets = new Set<Duplex>();

  const server = createServer((req, res) => {
    handlePlainHttpProxy(req, res, resolvedDeps);
  });
  server.on('connection', (socket: Socket) => {
    activeSockets.add(socket);
    socket.once('close', () => activeSockets.delete(socket));
  });
  server.on('connect', (req, clientSocket, head) => {
    handleConnectTunnel(req, clientSocket, head, resolvedDeps, activeSockets);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind scraper pinning proxy port');
  }
  const { port } = address;

  return {
    port,
    proxyRules: `http=127.0.0.1:${port};https=127.0.0.1:${port}`,
    close(): Promise<void> {
      for (const socket of activeSockets) {
        safeDestroy(socket);
      }
      activeSockets.clear();
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
