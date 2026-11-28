import { lookup as dnsLookup } from 'node:dns/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { ClientRequest, IncomingMessage, RequestOptions, ServerResponse } from 'node:http';
import { connect as netConnect } from 'node:net';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { isLocalHostname } from '../src/services/proxy-url-policy';
import { parsePacRoutes } from './electron-security';
import type { DnsLookupFn, PacProxyRoute } from './electron-security';

const UPSTREAM_TIMEOUT_MS = 30_000;
const defaultDnsLookup: DnsLookupFn = (hostname) => dnsLookup(hostname, { all: true });

interface ResolvedPublicAddress {
  address: string;
  family: number;
}

interface PinningProxyDeps {
  lookupFn?: DnsLookupFn;
  resolveProxyFn?: (targetUrl: string) => Promise<string>;
  connectFn?: (options: { host: string; port: number; family?: number }) => Duplex;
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

interface ProxyState {
  closed: boolean;
  activeSockets: Set<Duplex>;
  activeRequests: Set<ClientRequest>;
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

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const INVALID_HEADER_VALUE_RE = /[\r\n\0]/;

function formatIpAuthority(ip: string, port: number): string {
  return ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`;
}

function safeDestroy(
  stream: { destroyed?: boolean; destroy: () => unknown } | null | undefined,
): void {
  if (stream && !stream.destroyed) {
    stream.destroy();
  }
}

/** 解析目标主机并确认其所有 DNS 记录均为公网地址；返回全部已校验公网 IP 以便按序连接回退 */
async function resolvePinnedPublicAddresses(
  hostname: string,
  lookupFn: DnsLookupFn,
): Promise<ResolvedPublicAddress[]> {
  const cleanHost = hostname.trim().replace(/^\[|\]$/g, '');
  if (!cleanHost || isLocalHostname(cleanHost)) {
    throw new Error('Blocked private/local proxy target host');
  }
  const records = await lookupFn(cleanHost);
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('Blocked unresolved proxy target host');
  }
  const verified: ResolvedPublicAddress[] = [];
  for (const record of records) {
    if (!record?.address || isLocalHostname(record.address)) {
      throw new Error('Blocked proxy target resolving to private/local address');
    }
    const family =
      record.family === 4 || record.family === 6
        ? record.family
        : record.address.includes(':')
          ? 6
          : 4;
    verified.push({ address: record.address, family });
  }
  return verified;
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

function collectConnectionHopHeaders(headers: IncomingMessage['headers']): Set<string> {
  const extra = new Set<string>();
  const conn = headers.connection;
  const raw = Array.isArray(conn) ? conn.join(',') : (conn ?? '');
  for (const token of raw.split(',')) {
    const name = token.trim().toLowerCase();
    if (name) extra.add(name);
  }
  return extra;
}

function sanitizeHeaders(
  headers: IncomingMessage['headers'],
  fallbackHost?: string,
): Record<string, string | string[]> {
  const extraHop = collectConnectionHopHeaders(headers);
  const cleaned: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || extraHop.has(lower) || !HEADER_NAME_RE.test(key)) continue;
    const values = Array.isArray(value) ? value : [value];
    if (values.some((v) => INVALID_HEADER_VALUE_RE.test(v))) continue;
    cleaned[key] = value;
  }
  if (fallbackHost && !cleaned.host) cleaned.host = fallbackHost;
  return cleaned;
}

function dialSingleDirect(
  addr: ResolvedPublicAddress,
  port: number,
  deps: Required<PinningProxyDeps>,
  state: ProxyState,
  isCancelled: () => boolean,
): Promise<Duplex> {
  return new Promise<Duplex>((resolve, reject) => {
    if (isCancelled()) {
      reject(new Error('Proxy request cancelled'));
      return;
    }
    const upstream = deps.connectFn({ host: addr.address, port, family: addr.family });
    state.activeSockets.add(upstream);
    upstream.once('close', () => state.activeSockets.delete(upstream));
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      safeDestroy(upstream);
      reject(new Error('Upstream connect timeout'));
    }, UPSTREAM_TIMEOUT_MS);
    timer.unref?.();

    const cleanupListeners = () => {
      clearTimeout(timer);
      upstream.off('connect', onConnect);
      upstream.off('error', onError);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (isCancelled()) {
        safeDestroy(upstream);
        reject(new Error('Proxy request cancelled'));
        return;
      }
      resolve(upstream);
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      safeDestroy(upstream);
      reject(err);
    };
    upstream.once('connect', onConnect);
    upstream.once('error', onError);
  });
}

function dialSingleViaHttpProxy(
  proxyHost: string,
  proxyPort: number,
  pinnedAddr: ResolvedPublicAddress,
  targetPort: number,
  deps: Required<PinningProxyDeps>,
  state: ProxyState,
  isCancelled: () => boolean,
): Promise<{ upstream: Duplex; leftover: Buffer }> {
  return new Promise((resolve, reject) => {
    if (isCancelled()) {
      reject(new Error('Proxy request cancelled'));
      return;
    }
    const upstream = deps.connectFn({ host: proxyHost, port: proxyPort });
    state.activeSockets.add(upstream);
    upstream.once('close', () => state.activeSockets.delete(upstream));
    let settled = false;
    let buf = Buffer.alloc(0);
    const timer = setTimeout(
      () => fail(new Error('Upstream proxy handshake timeout')),
      UPSTREAM_TIMEOUT_MS,
    );
    timer.unref?.();

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      upstream.off('data', onData);
      upstream.off('error', onError);
      upstream.off('close', onClose);
      safeDestroy(upstream);
      reject(err);
    };
    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error('Upstream proxy closed before tunnel established'));
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (buf.length > 16_384) fail(new Error('Upstream proxy response header too large'));
        return;
      }
      const statusLine = buf.subarray(0, headerEnd).toString('latin1').split('\r\n')[0] ?? '';
      if (!/^HTTP\/1\.[01]\s+200\b/.test(statusLine)) {
        fail(new Error(`Upstream proxy rejected CONNECT: ${statusLine}`));
        return;
      }
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      upstream.off('data', onData);
      upstream.off('error', onError);
      upstream.off('close', onClose);
      if (isCancelled()) {
        safeDestroy(upstream);
        reject(new Error('Proxy request cancelled'));
        return;
      }
      resolve({ upstream, leftover: buf.subarray(headerEnd + 4) });
    };

    upstream.once('error', onError);
    upstream.once('close', onClose);
    upstream.on('data', onData);
    upstream.once('connect', () => {
      if (isCancelled()) {
        fail(new Error('Proxy request cancelled'));
        return;
      }
      // 仅向系统 HTTP 代理发送本地校验后的公网 IP，防止上游代理解析域名连向私网服务
      const authority = formatIpAuthority(pinnedAddr.address, targetPort);
      upstream.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
  });
}

async function openPinnedConnectTunnel(
  routes: PacProxyRoute[],
  addresses: ResolvedPublicAddress[],
  targetPort: number,
  deps: Required<PinningProxyDeps>,
  state: ProxyState,
  isCancelled: () => boolean,
): Promise<{ upstream: Duplex; leftover: Buffer }> {
  const usableRoutes = routes.filter((r) => r.type !== 'unsupported');
  if (usableRoutes.length === 0) {
    throw Object.assign(new Error('Unsupported proxy route cannot guarantee public upstream IP'), {
      statusCode: 403,
    });
  }
  let lastError: unknown = new Error('Failed to connect to verified public address');
  for (const route of usableRoutes) {
    for (const addr of addresses) {
      if (isCancelled()) throw new Error('Proxy request cancelled');
      try {
        if (route.type === 'direct') {
          const upstream = await dialSingleDirect(addr, targetPort, deps, state, isCancelled);
          return { upstream, leftover: Buffer.alloc(0) };
        }
        if (route.type === 'http-proxy') {
          return await dialSingleViaHttpProxy(
            route.host,
            route.port,
            addr,
            targetPort,
            deps,
            state,
            isCancelled,
          );
        }
      } catch (err) {
        lastError = err;
      }
    }
  }
  throw lastError;
}

function handleConnectTunnel(
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  deps: Required<PinningProxyDeps>,
  state: ProxyState,
): void {
  // 在进入任何解析或异步 DNS 之前立即注册 error 处理器，防止客户端提前 TCP RST 导致主进程未捕获崩溃
  clientSocket.on('error', () => safeDestroy(clientSocket));
  state.activeSockets.add(clientSocket);
  clientSocket.once('close', () => state.activeSockets.delete(clientSocket));

  const target = parseConnectTarget(req.url ?? '');
  if (!target) {
    if (!clientSocket.destroyed) clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }

  const isCancelled = () => state.closed || clientSocket.destroyed;
  const targetUrl = `https://${formatIpAuthority(target.host, target.port)}/`;

  void (async () => {
    let addresses: ResolvedPublicAddress[];
    let routes: PacProxyRoute[];
    try {
      addresses = await resolvePinnedPublicAddresses(target.host, deps.lookupFn);
      if (isCancelled()) return;
      routes = parsePacRoutes(await deps.resolveProxyFn(targetUrl));
      if (isCancelled()) return;
    } catch {
      if (!clientSocket.destroyed) clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }

    try {
      const { upstream, leftover } = await openPinnedConnectTunnel(
        routes,
        addresses,
        target.port,
        deps,
        state,
        isCancelled,
      );
      if (isCancelled()) {
        safeDestroy(upstream);
        return;
      }
      upstream.on('error', () => safeDestroy(clientSocket));
      upstream.once('close', () => safeDestroy(clientSocket));
      clientSocket.once('close', () => safeDestroy(upstream));

      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (leftover.length > 0) clientSocket.write(leftover);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    } catch (err) {
      const code = (err as { statusCode?: number })?.statusCode === 403 ? 403 : 502;
      if (!clientSocket.destroyed && !clientSocket.writableEnded) {
        clientSocket.end(
          code === 403 ? 'HTTP/1.1 403 Forbidden\r\n\r\n' : 'HTTP/1.1 502 Bad Gateway\r\n\r\n',
        );
      }
    }
  })();
}

function buildUpstreamHttpOptions(
  route: Extract<PacProxyRoute, { type: 'direct' | 'http-proxy' }>,
  addr: ResolvedPublicAddress,
  parsed: URL,
  req: IncomingMessage,
): RequestOptions {
  const targetPort = parsed.port ? Number(parsed.port) : 80;
  const headers = sanitizeHeaders(req.headers, parsed.host);
  if (route.type === 'http-proxy') {
    const authority = formatIpAuthority(addr.address, targetPort);
    return {
      host: route.host,
      port: route.port,
      method: req.method ?? 'GET',
      path: `http://${authority}${parsed.pathname}${parsed.search}`,
      headers,
      timeout: UPSTREAM_TIMEOUT_MS,
    };
  }
  return {
    host: addr.address,
    port: targetPort,
    family: addr.family,
    method: req.method ?? 'GET',
    path: `${parsed.pathname}${parsed.search}`,
    headers,
    timeout: UPSTREAM_TIMEOUT_MS,
  };
}

function sendSingleHttpAttempt(
  options: RequestOptions,
  reqBody: Buffer,
  res: ServerResponse,
  deps: Required<PinningProxyDeps>,
  state: ProxyState,
  isCancelled: () => boolean,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (isCancelled()) {
      reject(new Error('Proxy request cancelled'));
      return;
    }
    let settled = false;
    let headersForwarded = false;
    const upstreamReq = deps.httpRequestFn(options, (upstreamRes) => {
      if (isCancelled()) {
        safeDestroy(upstreamRes);
        if (!settled) {
          settled = true;
          resolve();
        }
        return;
      }
      upstreamRes.on('error', () => {
        safeDestroy(res.socket);
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      try {
        const cleanHeaders = sanitizeHeaders(upstreamRes.headers);
        res.writeHead(upstreamRes.statusCode ?? 502, cleanHeaders);
        headersForwarded = true;
      } catch {
        safeDestroy(upstreamRes);
        if (!res.headersSent && !res.writableEnded) {
          try {
            res.writeHead(502, { Connection: 'close' });
            res.end('Bad Gateway');
          } catch {
            safeDestroy(res.socket);
          }
        } else {
          safeDestroy(res.socket);
        }
        if (!settled) {
          settled = true;
          resolve();
        }
        return;
      }
      upstreamRes.pipe(res);
      res.once('finish', () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
    });

    state.activeRequests.add(upstreamReq);
    const release = () => state.activeRequests.delete(upstreamReq);
    upstreamReq.once('close', release);
    const abortOnClientClose = () => {
      if (!res.writableEnded) upstreamReq.destroy();
    };
    res.once('close', abortOnClientClose);
    upstreamReq.once('close', () => res.off('close', abortOnClientClose));

    upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('Upstream HTTP timeout')));
    upstreamReq.on('error', (err) => {
      release();
      if (settled) return;
      settled = true;
      if (headersForwarded) {
        safeDestroy(res.socket);
        resolve();
      } else {
        reject(err);
      }
    });
    if (reqBody.length > 0) upstreamReq.write(reqBody);
    upstreamReq.end();
  });
}

function readSmallRequestBody(req: IncomingMessage, isCancelled: () => boolean): Promise<Buffer> {
  if (req.readableEnded || req.complete) {
    return Promise.resolve(Buffer.alloc(0));
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      if (isCancelled()) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.once('end', () => resolve(Buffer.concat(chunks)));
    req.once('error', reject);
    req.resume();
  });
}

function endPlainError(res: ServerResponse, status: number, message: string): void {
  if (res.destroyed || res.writableEnded) return;
  try {
    if (!res.headersSent) res.writeHead(status, { Connection: 'close' });
    res.end(message);
  } catch {
    safeDestroy(res.socket);
  }
}

function handlePlainHttpProxy(
  req: IncomingMessage,
  res: ServerResponse,
  deps: Required<PinningProxyDeps>,
  state: ProxyState,
): void {
  req.pause();
  req.on('error', () => safeDestroy(res.socket));
  res.on('error', () => safeDestroy(res.socket));

  let parsed: URL;
  try {
    parsed = new URL(req.url ?? '');
  } catch {
    endPlainError(res, 400, 'Bad Request');
    return;
  }
  if (parsed.protocol !== 'http:') {
    endPlainError(res, 403, 'Forbidden');
    return;
  }

  const isCancelled = () => state.closed || req.destroyed || res.destroyed || res.writableEnded;

  void (async () => {
    let addresses: ResolvedPublicAddress[];
    let routes: PacProxyRoute[];
    let reqBody: Buffer;
    try {
      addresses = await resolvePinnedPublicAddresses(parsed.hostname, deps.lookupFn);
      if (isCancelled()) return;
      routes = parsePacRoutes(await deps.resolveProxyFn(parsed.href));
      if (isCancelled()) return;
      reqBody = await readSmallRequestBody(req, isCancelled);
      if (isCancelled()) return;
    } catch {
      endPlainError(res, 403, 'Forbidden');
      return;
    }

    const usableRoutes = routes.filter(
      (r): r is Extract<PacProxyRoute, { type: 'direct' | 'http-proxy' }> =>
        r.type !== 'unsupported',
    );
    if (usableRoutes.length === 0) {
      endPlainError(res, 403, 'Forbidden');
      return;
    }

    for (const route of usableRoutes) {
      for (const addr of addresses) {
        if (isCancelled()) return;
        try {
          await sendSingleHttpAttempt(
            buildUpstreamHttpOptions(route, addr, parsed, req),
            reqBody,
            res,
            deps,
            state,
            isCancelled,
          );
          return;
        } catch {
          // 尝试下一个已校验公网 IP 或下一条回退路由
        }
      }
    }
    endPlainError(res, 502, 'Bad Gateway');
  })();
}

/**
 * 为隔离爬虫会话创建一次性本地公网 IP 固定代理（仅监听 127.0.0.1 随机端口）：
 * - 对每次请求按目标 URL 实时查询系统代理路由，直连与经由系统 HTTP 代理均只连接本地校验过的公网 IP；
 * - 保留全部校验通过的公网 IP 并在首个地址不可达时按序回退；
 * - 完整管理客户端与上游请求生命周期，支持立即取消与安全响应头过滤。
 */
export async function createScraperPinningProxy(
  deps: PinningProxyDeps = {},
): Promise<ScraperPinningProxy> {
  const resolvedDeps: Required<PinningProxyDeps> = {
    lookupFn: deps.lookupFn ?? defaultDnsLookup,
    resolveProxyFn: deps.resolveProxyFn ?? (() => Promise.resolve('DIRECT')),
    connectFn: deps.connectFn ?? ((opts) => netConnect(opts)),
    httpRequestFn: deps.httpRequestFn ?? ((opts, cb) => httpRequest(opts, cb)),
  };
  const state: ProxyState = {
    closed: false,
    activeSockets: new Set<Duplex>(),
    activeRequests: new Set<ClientRequest>(),
  };

  const server = createServer((req, res) => {
    handlePlainHttpProxy(req, res, resolvedDeps, state);
  });
  server.on('clientError', (_err, socket) => safeDestroy(socket));
  server.on('connection', (socket: Socket) => {
    socket.on('error', () => safeDestroy(socket));
    state.activeSockets.add(socket);
    socket.once('close', () => state.activeSockets.delete(socket));
  });
  server.on('connect', (req, clientSocket, head) => {
    handleConnectTunnel(req, clientSocket, head, resolvedDeps, state);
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

  let closePromise: Promise<void> | null = null;

  return {
    port,
    proxyRules: `http=127.0.0.1:${port};https=127.0.0.1:${port}`,
    close(): Promise<void> {
      if (closePromise) return closePromise;
      state.closed = true;
      for (const req of state.activeRequests) {
        req.destroy();
      }
      state.activeRequests.clear();
      for (const socket of state.activeSockets) {
        safeDestroy(socket);
      }
      state.activeSockets.clear();
      closePromise = new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      return closePromise;
    },
  };
}
