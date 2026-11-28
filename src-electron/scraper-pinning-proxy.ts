import { lookup as dnsLookup } from 'node:dns/promises';
import { Agent, createServer, request as httpRequest } from 'node:http';
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http';
import { connect as netConnect } from 'node:net';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { isLocalHostname } from '../src/services/proxy-url-policy';
import { parsePacRoutes } from './electron-security';
import type { DnsLookupFn, PacProxyRoute } from './electron-security';

const UPSTREAM_TIMEOUT_MS = 30_000;
const MAX_HTTP_REQUEST_BODY_BYTES = 10 * 1024 * 1024;
const defaultDnsLookup: DnsLookupFn = (hostname) => dnsLookup(hostname, { all: true });

interface ResolvedPublicAddress {
  address: string;
  family: number;
}

interface PinningProxyDeps {
  lookupFn?: DnsLookupFn;
  resolveProxyFn?: (targetUrl: string) => Promise<string>;
  connectFn?: (options: { host: string; port: number; family?: number }) => Duplex;
  maxRequestBodyBytes?: number;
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

class ProxyTerminalError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'ProxyTerminalError';
    this.statusCode = statusCode;
  }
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
    throw new ProxyTerminalError('Blocked private/local proxy target host', 403);
  }
  const records = await lookupFn(cleanHost);
  if (!Array.isArray(records) || records.length === 0) {
    throw new ProxyTerminalError('Blocked unresolved proxy target host', 403);
  }
  const verified: ResolvedPublicAddress[] = [];
  for (const record of records) {
    if (!record?.address || isLocalHostname(record.address)) {
      throw new ProxyTerminalError('Blocked proxy target resolving to private/local address', 403);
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
  if (fallbackHost) cleaned.host = fallbackHost;
  return cleaned;
}

function dialSingleDirect(
  addr: ResolvedPublicAddress,
  port: number,
  deps: Required<PinningProxyDeps>,
  state: ProxyState,
  signal: AbortSignal,
): Promise<Duplex> {
  return new Promise<Duplex>((resolve, reject) => {
    if (state.closed || signal.aborted) {
      reject(new Error('Proxy request cancelled'));
      return;
    }
    const upstream = deps.connectFn({ host: addr.address, port, family: addr.family });
    state.activeSockets.add(upstream);
    upstream.once('close', () => state.activeSockets.delete(upstream));
    let settled = false;
    const cleanupListeners = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      upstream.off('connect', onConnect);
      upstream.off('error', onError);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      safeDestroy(upstream);
      reject(err);
    };
    const onAbort = () => fail(new Error('Proxy request cancelled'));
    const timer = setTimeout(
      () => fail(new Error('Upstream connect timeout')),
      UPSTREAM_TIMEOUT_MS,
    );
    timer.unref?.();

    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (state.closed || signal.aborted) {
        safeDestroy(upstream);
        reject(new Error('Proxy request cancelled'));
        return;
      }
      resolve(upstream);
    };
    const onError = (err: Error) => fail(err);
    signal.addEventListener('abort', onAbort, { once: true });
    upstream.once('connect', onConnect);
    upstream.once('error', onError);
  });
}

function parseProxyStatusCode(statusLine: string): number {
  const match = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(statusLine);
  return match ? Number(match[1]) : 502;
}

function dialSingleViaHttpProxy(
  proxyHost: string,
  proxyPort: number,
  pinnedAddr: ResolvedPublicAddress,
  targetPort: number,
  deps: Required<PinningProxyDeps>,
  state: ProxyState,
  signal: AbortSignal,
): Promise<{ upstream: Duplex; leftover: Buffer }> {
  return new Promise((resolve, reject) => {
    if (state.closed || signal.aborted) {
      reject(new Error('Proxy request cancelled'));
      return;
    }
    const upstream = deps.connectFn({ host: proxyHost, port: proxyPort });
    state.activeSockets.add(upstream);
    upstream.once('close', () => state.activeSockets.delete(upstream));
    let settled = false;
    let buf = Buffer.alloc(0);
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      upstream.off('data', onData);
      upstream.off('error', onError);
      upstream.off('close', onClose);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      safeDestroy(upstream);
      reject(err);
    };
    const onAbort = () => fail(new Error('Proxy request cancelled'));
    const timer = setTimeout(
      () => fail(new Error('Upstream proxy handshake timeout')),
      UPSTREAM_TIMEOUT_MS,
    );
    timer.unref?.();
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
      const statusCode = parseProxyStatusCode(statusLine);
      if (statusCode !== 200) {
        // 代理明确返回 4xx 策略拒绝或鉴权要求（含 511 Network Authentication Required）时终结请求，绝不回退到 DIRECT
        if ((statusCode >= 400 && statusCode < 500) || statusCode === 511) {
          fail(new ProxyTerminalError(`Upstream proxy denied CONNECT (${statusCode})`, statusCode));
          return;
        }
        fail(new Error(`Upstream proxy rejected CONNECT: ${statusLine}`));
        return;
      }
      if (settled) return;
      settled = true;
      cleanup();
      if (state.closed || signal.aborted) {
        safeDestroy(upstream);
        reject(new Error('Proxy request cancelled'));
        return;
      }
      resolve({ upstream, leftover: buf.subarray(headerEnd + 4) });
    };

    signal.addEventListener('abort', onAbort, { once: true });
    upstream.once('error', onError);
    upstream.once('close', onClose);
    upstream.on('data', onData);
    upstream.once('connect', () => {
      if (state.closed || signal.aborted) {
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
  signal: AbortSignal,
): Promise<{ upstream: Duplex; leftover: Buffer }> {
  const usableRoutes = routes.filter((r) => r.type !== 'unsupported');
  if (usableRoutes.length === 0) {
    throw new ProxyTerminalError(
      'Unsupported proxy route cannot guarantee public upstream IP',
      403,
    );
  }
  let lastError: unknown = new Error('Failed to connect to verified public address');
  for (const route of usableRoutes) {
    for (const addr of addresses) {
      if (state.closed || signal.aborted) throw new Error('Proxy request cancelled');
      try {
        if (route.type === 'direct') {
          const upstream = await dialSingleDirect(addr, targetPort, deps, state, signal);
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
            signal,
          );
        }
      } catch (err) {
        if (err instanceof ProxyTerminalError) throw err;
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
  // 在进入任何解析或异步 DNS 之前立即注册 error 与取消控制器，防止提前断连崩溃或泄漏在途拨号 socket
  clientSocket.on('error', () => safeDestroy(clientSocket));
  state.activeSockets.add(clientSocket);
  const controller = new AbortController();
  clientSocket.once('close', () => {
    state.activeSockets.delete(clientSocket);
    controller.abort();
  });

  const target = parseConnectTarget(req.url ?? '');
  if (!target) {
    if (!clientSocket.destroyed) clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }

  const isCancelled = () => state.closed || controller.signal.aborted || clientSocket.destroyed;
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
        controller.signal,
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
      const statusCode = err instanceof ProxyTerminalError ? err.statusCode : 502;
      const reason =
        statusCode === 403
          ? 'Forbidden'
          : statusCode === 407
            ? 'Proxy Authentication Required'
            : statusCode === 511
              ? 'Network Authentication Required'
              : 'Bad Gateway';
      if (!clientSocket.destroyed && !clientSocket.writableEnded) {
        clientSocket.end(`HTTP/1.1 ${statusCode} ${reason}\r\n\r\n`);
      }
    }
  })();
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

/**
 * 将已暂停的客户端 HTTP 请求体以背压流式转发至上游请求，同时强制实时字节上限（含无 Content-Length 场景）。
 * 绝不依赖 `req.complete` 误判空体，确保异步 DNS/建连期间已缓冲的 POST body 完整转发。
 */
function streamBoundedRequestBody(
  req: IncomingMessage,
  res: ServerResponse,
  upstreamReq: ClientRequest,
  maxBytes: number,
  isCancelled: () => boolean,
): void {
  if (req.readableEnded) {
    upstreamReq.end();
    return;
  }
  let receivedBytes = 0;
  let overflowed = false;
  const onDrain = () => {
    if (!overflowed && !isCancelled()) req.resume();
  };
  const onData = (chunk: Buffer) => {
    if (overflowed || isCancelled()) {
      req.destroy();
      upstreamReq.destroy();
      return;
    }
    receivedBytes += chunk.length;
    if (receivedBytes > maxBytes) {
      overflowed = true;
      req.off('data', onData);
      upstreamReq.off('drain', onDrain);
      upstreamReq.destroy();
      endPlainError(res, 413, 'Payload Too Large');
      req.resume();
      return;
    }
    if (!upstreamReq.write(chunk)) {
      req.pause();
    }
  };
  const onEnd = () => {
    upstreamReq.off('drain', onDrain);
    if (!overflowed && !upstreamReq.writableEnded && !upstreamReq.destroyed) {
      upstreamReq.end();
    }
  };
  upstreamReq.on('drain', onDrain);
  upstreamReq.once('close', () => {
    req.off('data', onData);
    req.off('end', onEnd);
    upstreamReq.off('drain', onDrain);
  });
  req.on('data', onData);
  req.once('end', onEnd);
  req.resume();
}

function forwardPlainHttpOverTunnel(
  req: IncomingMessage,
  res: ServerResponse,
  parsed: URL,
  upstreamSocket: Duplex,
  maxBodyBytes: number,
  state: ProxyState,
  isCancelled: () => boolean,
): void {
  const targetPort = parsed.port ? Number(parsed.port) : 80;
  const headers = sanitizeHeaders(req.headers, parsed.host);
  // 复用已经建连到已校验公网 IP 的 TCP 通道（直连或经由上游 CONNECT 隧道）发标准源站 HTTP 请求：
  // 1) 始终保留原始虚拟主机 Host 头（RFC 9112），不会被正向代理改写成 IP；
  // 2) 发包之后不再重试其他地址，杜绝非幂等 POST 重复提交。
  headers.connection = 'close';

  const tunnelAgent = new Agent({ keepAlive: false });
  tunnelAgent.createConnection = () => {
    // 隧道握手阶段可能通过 on/off('data') 将 socket 切入 paused 状态，绑定给 ClientRequest 后需恢复读取
    queueMicrotask(() => {
      if (!upstreamSocket.destroyed) upstreamSocket.resume();
    });
    return upstreamSocket as Socket;
  };

  let headersForwarded = false;
  const upstreamReq = httpRequest(
    {
      host: parsed.hostname,
      port: targetPort,
      method: req.method ?? 'GET',
      path: `${parsed.pathname}${parsed.search}`,
      headers,
      agent: tunnelAgent,
      timeout: UPSTREAM_TIMEOUT_MS,
    },
    (upstreamRes) => {
      if (isCancelled()) {
        safeDestroy(upstreamRes);
        return;
      }
      upstreamRes.on('error', () => safeDestroy(res.socket));
      try {
        const cleanHeaders = sanitizeHeaders(upstreamRes.headers);
        res.writeHead(upstreamRes.statusCode ?? 502, cleanHeaders);
        headersForwarded = true;
      } catch {
        safeDestroy(upstreamRes);
        if (!res.headersSent) endPlainError(res, 502, 'Bad Gateway');
        else safeDestroy(res.socket);
        return;
      }
      upstreamRes.pipe(res);
    },
  );

  state.activeRequests.add(upstreamReq);
  const release = () => state.activeRequests.delete(upstreamReq);
  upstreamReq.once('close', release);
  const abortOnClientClose = () => {
    if (!res.writableEnded) upstreamReq.destroy();
  };
  res.once('close', abortOnClientClose);
  upstreamReq.once('close', () => res.off('close', abortOnClientClose));

  upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('Upstream HTTP timeout')));
  upstreamReq.on('error', () => {
    release();
    if (!headersForwarded) endPlainError(res, 502, 'Bad Gateway');
    else safeDestroy(res.socket);
  });

  streamBoundedRequestBody(req, res, upstreamReq, maxBodyBytes, isCancelled);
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
  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > deps.maxRequestBodyBytes) {
    endPlainError(res, 413, 'Payload Too Large');
    return;
  }

  // 在拨号/代理握手之前即绑定客户端关闭事件，客户端提前取消时立即销毁在途 upstream socket 防止 FD 泄漏
  const dialController = new AbortController();
  const onClientAbort = () => {
    if (!res.writableEnded) dialController.abort();
  };
  res.once('close', onClientAbort);

  const isCancelled = () =>
    state.closed ||
    dialController.signal.aborted ||
    res.destroyed ||
    res.writableEnded ||
    (req.destroyed && !req.complete);
  const targetPort = parsed.port ? Number(parsed.port) : 80;

  void (async () => {
    let addresses: ResolvedPublicAddress[];
    let routes: PacProxyRoute[];
    try {
      addresses = await resolvePinnedPublicAddresses(parsed.hostname, deps.lookupFn);
      if (isCancelled()) return;
      routes = parsePacRoutes(await deps.resolveProxyFn(parsed.href));
      if (isCancelled()) return;
    } catch {
      endPlainError(res, 403, 'Forbidden');
      return;
    }

    let upstreamSocket: Duplex;
    try {
      const tunnel = await openPinnedConnectTunnel(
        routes,
        addresses,
        targetPort,
        deps,
        state,
        dialController.signal,
      );
      upstreamSocket = tunnel.upstream;
      if (tunnel.leftover.length > 0) upstreamSocket.unshift(tunnel.leftover);
    } catch (err) {
      const statusCode = err instanceof ProxyTerminalError ? err.statusCode : 502;
      endPlainError(res, statusCode, statusCode === 403 ? 'Forbidden' : 'Bad Gateway');
      return;
    } finally {
      res.off('close', onClientAbort);
    }

    if (isCancelled()) {
      safeDestroy(upstreamSocket);
      return;
    }
    forwardPlainHttpOverTunnel(
      req,
      res,
      parsed,
      upstreamSocket,
      deps.maxRequestBodyBytes,
      state,
      isCancelled,
    );
  })();
}

/**
 * 为隔离爬虫会话创建一次性本地公网 IP 固定代理（仅监听 127.0.0.1 随机端口）：
 * - 对每次请求按目标 URL 实时查询系统代理路由，直连与经由系统 HTTP 代理均通过校验公网 IP 建连；
 * - 所有多地址/路由回退均在发包前的建连阶段完成，代理策略拒绝（403/407）立即终结绝不回退 DIRECT；
 * - 明文 HTTP 经统一通道流式背压转发（含 10 MiB 请求体上限），保留原始虚拟主机 Host 头且绝不重复提交非幂等请求。
 */
export async function createScraperPinningProxy(
  deps: PinningProxyDeps = {},
): Promise<ScraperPinningProxy> {
  const resolvedDeps: Required<PinningProxyDeps> = {
    lookupFn: deps.lookupFn ?? defaultDnsLookup,
    resolveProxyFn: deps.resolveProxyFn ?? (() => Promise.resolve('DIRECT')),
    connectFn: deps.connectFn ?? ((opts) => netConnect(opts)),
    maxRequestBodyBytes: deps.maxRequestBodyBytes ?? MAX_HTTP_REQUEST_BODY_BYTES,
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
