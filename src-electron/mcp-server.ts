import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  DesktopMcpMethod,
  DesktopMcpServerStatus,
  DesktopMcpStartConfig,
} from '../src/models/desktop-mcp';

const MODERN_MCP_PROTOCOL_VERSION = '2026-07-28';
const LEGACY_MCP_PROTOCOL_VERSION = '2025-03-26';
const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  MODERN_MCP_PROTOCOL_VERSION,
  LEGACY_MCP_PROTOCOL_VERSION,
] as const;

const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB
const DISCOVER_TTL_MS = 30_000;
const TOOLS_LIST_TTL_MS = 5_000;
const PROMPTS_LIST_TTL_MS = 30_000;

export type ElectronMcpDispatchFn = (
  method: DesktopMcpMethod,
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export interface CreateElectronMcpServerOptions {
  version: string;
  dispatch: ElectronMcpDispatchFn;
  onStatusChange?: (status: DesktopMcpServerStatus) => void;
}

export interface RawHttpRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface RawHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface ElectronMcpServerInstance {
  start: (config: DesktopMcpStartConfig) => Promise<DesktopMcpServerStatus>;
  stop: () => Promise<DesktopMcpServerStatus>;
  /**
   * 应用新的配置。令牌立即生效；端口变化排在进行中的启动、停止之后，
   * 轮到时按当时的状态决定是否重启，返回那时的状态。
   */
  applyConfig: (config: DesktopMcpStartConfig) => Promise<DesktopMcpServerStatus>;
  getStatus: () => DesktopMcpServerStatus;
  handleRawRequest: (req: RawHttpRequest) => Promise<RawHttpResponse>;
}

export class McpJsonRpcError extends Error {
  readonly code: number;
  readonly httpStatus: number;
  readonly data?: unknown;

  constructor(code: number, message: string, httpStatus = 200, data?: unknown) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.data = data;
  }
}

interface JsonRpcRequest {
  jsonrpc: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

function getHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  return /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(trimmed);
}

function isAllowedOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true;
  try {
    const parsed = new URL(originHeader.trim());
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    );
  } catch {
    return false;
  }
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isAuthorized(
  headers: Record<string, string | string[] | undefined>,
  expectedToken: string,
): boolean {
  if (!expectedToken) return false;
  const auth = getHeader(headers, 'authorization');
  if (!auth) return false;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match?.[1]) return false;
  return constantTimeEquals(match[1].trim(), expectedToken);
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): RawHttpResponse {
  return {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  };
}

function jsonRpcErrorResponse(
  httpStatus: number,
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): RawHttpResponse {
  return jsonResponse(httpStatus, {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  });
}

async function readBody(req: IncomingMessage): Promise<string> {
  const rawLength = req.headers['content-length'];
  const declaredLength = typeof rawLength === 'string' ? Number(rawLength) : NaN;
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    throw new McpJsonRpcError(-32600, 'Request body exceeds 10 MiB limit.', 413);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        req.pause();
        reject(new McpJsonRpcError(-32600, 'Request body exceeds 10 MiB limit.', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function extractMetaProtocolVersion(
  params: Record<string, unknown> | undefined,
): string | undefined {
  if (!params || typeof params !== 'object') return undefined;
  const meta = params._meta;
  if (!meta || typeof meta !== 'object') return undefined;
  const version = (meta as Record<string, unknown>)['io.modelcontextprotocol/protocolVersion'];
  return typeof version === 'string' ? version.trim() : undefined;
}

function parseJsonRpcPayload(
  body: string,
): { ok: true; rpc: JsonRpcRequest } | { ok: false; response: RawHttpResponse } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return {
      ok: false,
      response: jsonRpcErrorResponse(400, null, -32700, 'Parse error: invalid JSON payload.'),
    };
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    (parsed as { jsonrpc?: unknown }).jsonrpc !== '2.0' ||
    typeof (parsed as { method?: unknown }).method !== 'string'
  ) {
    return {
      ok: false,
      response: jsonRpcErrorResponse(400, null, -32600, 'Invalid JSON-RPC 2.0 request.'),
    };
  }
  const rawParams = (parsed as { params?: unknown }).params;
  if (
    rawParams !== undefined &&
    (typeof rawParams !== 'object' || rawParams === null || Array.isArray(rawParams))
  ) {
    const rawId = (parsed as { id?: string | number | null }).id ?? null;
    return {
      ok: false,
      response: jsonRpcErrorResponse(400, rawId, -32602, 'Invalid params: expected JSON object.'),
    };
  }
  return { ok: true, rpc: parsed as JsonRpcRequest };
}

export function createElectronMcpServer(
  options: CreateElectronMcpServerOptions,
): ElectronMcpServerInstance {
  let server: Server | null = null;
  let activeToken = '';
  let status: DesktopMcpServerStatus = {
    state: 'stopped',
    port: null,
    error: null,
  };

  const setStatus = (next: DesktopMcpServerStatus): DesktopMcpServerStatus => {
    status = { ...next };
    options.onStatusChange?.({ ...status });
    return { ...status };
  };

  const handleModernRequest = async (
    headers: Record<string, string | string[] | undefined>,
    rpc: JsonRpcRequest,
    metaVersion: string | undefined,
  ): Promise<RawHttpResponse> => {
    const id = rpc.id ?? null;
    const headerVersion = getHeader(headers, 'mcp-protocol-version')?.trim();
    const headerMethod = getHeader(headers, 'mcp-method')?.trim();
    const headerName = getHeader(headers, 'mcp-name')?.trim();

    if (!headerVersion || (metaVersion && headerVersion !== metaVersion)) {
      return jsonRpcErrorResponse(
        400,
        id,
        -32020,
        'HeaderMismatch: MCP-Protocol-Version header missing or does not match _meta protocolVersion.',
      );
    }

    // 先检查协议版本是否受支持，避免旧代或未知版本客户端因缺少现代头而被 -32020 抢先报错
    if (headerVersion !== MODERN_MCP_PROTOCOL_VERSION) {
      return jsonRpcErrorResponse(
        400,
        id,
        -32022,
        `Unsupported protocol version: ${headerVersion}`,
        {
          supported: [...SUPPORTED_MCP_PROTOCOL_VERSIONS],
        },
      );
    }

    if (!headerMethod || headerMethod !== rpc.method) {
      return jsonRpcErrorResponse(
        400,
        id,
        -32020,
        'HeaderMismatch: Mcp-Method header missing or does not match JSON-RPC method.',
      );
    }

    const params =
      rpc.params && typeof rpc.params === 'object' && !Array.isArray(rpc.params) ? rpc.params : {};
    if (rpc.method === 'tools/call' || rpc.method === 'prompts/get') {
      const bodyName = typeof params.name === 'string' ? params.name : '';
      if (!headerName || headerName !== bodyName) {
        return jsonRpcErrorResponse(
          400,
          id,
          -32020,
          'HeaderMismatch: Mcp-Name header missing or does not match params.name.',
        );
      }
    }

    const responseHeaders = { 'MCP-Protocol-Version': MODERN_MCP_PROTOCOL_VERSION };

    if (rpc.method === 'server/discover') {
      return jsonResponse(
        200,
        {
          jsonrpc: '2.0',
          id,
          result: {
            resultType: 'complete',
            supportedVersions: [...SUPPORTED_MCP_PROTOCOL_VERSIONS],
            serverInfo: {
              name: 'tsukuyomi-translator',
              version: options.version,
            },
            capabilities: {
              tools: {},
              prompts: {},
            },
            ttlMs: DISCOVER_TTL_MS,
            cacheScope: 'private',
          },
        },
        responseHeaders,
      );
    }

    if (
      rpc.method === 'tools/list' ||
      rpc.method === 'tools/call' ||
      rpc.method === 'prompts/list' ||
      rpc.method === 'prompts/get'
    ) {
      const dispatched = await options.dispatch(rpc.method, params);
      const result: Record<string, unknown> = {
        resultType: 'complete',
        ...dispatched,
      };
      if (rpc.method === 'tools/list') {
        result.ttlMs = TOOLS_LIST_TTL_MS;
        result.cacheScope = 'private';
      } else if (rpc.method === 'prompts/list') {
        result.ttlMs = PROMPTS_LIST_TTL_MS;
        result.cacheScope = 'private';
      }
      return jsonResponse(200, { jsonrpc: '2.0', id, result }, responseHeaders);
    }

    return jsonRpcErrorResponse(404, id, -32601, `Method not found: ${rpc.method}`);
  };

  const handleLegacyRequest = async (rpc: JsonRpcRequest): Promise<RawHttpResponse> => {
    const isNotification = rpc.id === undefined || rpc.method === 'notifications/initialized';
    if (isNotification) {
      return { status: 202, headers: { 'Cache-Control': 'no-store' }, body: '' };
    }

    const id = rpc.id ?? null;
    const params =
      rpc.params && typeof rpc.params === 'object' && !Array.isArray(rpc.params) ? rpc.params : {};

    if (rpc.method === 'initialize') {
      return jsonResponse(200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: LEGACY_MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: {},
            prompts: {},
          },
          serverInfo: {
            name: 'tsukuyomi-translator',
            version: options.version,
          },
        },
      });
    }

    if (rpc.method === 'ping') {
      return jsonResponse(200, { jsonrpc: '2.0', id, result: {} });
    }

    if (
      rpc.method === 'tools/list' ||
      rpc.method === 'tools/call' ||
      rpc.method === 'prompts/list' ||
      rpc.method === 'prompts/get'
    ) {
      const result = await options.dispatch(rpc.method, params);
      return jsonResponse(200, { jsonrpc: '2.0', id, result });
    }

    return jsonRpcErrorResponse(200, id, -32601, `Method not found: ${rpc.method}`);
  };

  const validateRequestHead = (req: {
    method: string;
    url: string;
    headers: Record<string, string | string[] | undefined>;
  }): RawHttpResponse | null => {
    // 1. Host 与 Origin 防 DNS Rebinding / CSRF
    if (
      !isLoopbackHost(getHeader(req.headers, 'host')) ||
      !isAllowedOrigin(getHeader(req.headers, 'origin'))
    ) {
      return jsonResponse(403, { error: 'Forbidden host or origin.' });
    }

    // 2. Bearer Token 鉴权
    if (!isAuthorized(req.headers, activeToken)) {
      return jsonResponse(
        401,
        { error: 'Unauthorized: invalid or missing Bearer token.' },
        { 'WWW-Authenticate': 'Bearer realm="tsukuyomi-mcp"' },
      );
    }

    // 3. 路径检查（畸形 URL 返回 400，避免抛出 500）
    let pathname: string;
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      return jsonResponse(400, { error: 'Bad Request: malformed URL.' });
    }
    if (pathname !== '/mcp') {
      return jsonResponse(404, { error: 'Not Found' });
    }

    // 4. 方法检查：GET / DELETE 返回 405
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') {
      return jsonResponse(405, { error: 'Method Not Allowed. Use POST /mcp.' }, { Allow: 'POST' });
    }

    return null;
  };

  const handleRawRequest = async (req: RawHttpRequest): Promise<RawHttpResponse> => {
    const headRejection = validateRequestHead(req);
    if (headRejection) return headRejection;

    // 5. 解析 JSON-RPC 2.0 载荷
    const parsed = parseJsonRpcPayload(req.body);
    if (!parsed.ok) return parsed.response;
    const { rpc } = parsed;

    // 6. 按双代规则分流处理
    try {
      const metaVersion = extractMetaProtocolVersion(rpc.params);
      const headerVersion = getHeader(req.headers, 'mcp-protocol-version')?.trim();
      const isModern =
        rpc.method === 'server/discover' ||
        Boolean(metaVersion) ||
        (Boolean(headerVersion) &&
          headerVersion !== LEGACY_MCP_PROTOCOL_VERSION &&
          rpc.method !== 'initialize');

      if (isModern) {
        return await handleModernRequest(req.headers, rpc, metaVersion);
      }
      return await handleLegacyRequest(rpc);
    } catch (error) {
      const id = rpc.id ?? null;
      if (error instanceof McpJsonRpcError) {
        return jsonRpcErrorResponse(error.httpStatus, id, error.code, error.message, error.data);
      }
      const message = error instanceof Error ? error.message : String(error);
      return jsonRpcErrorResponse(200, id, -32002, message);
    }
  };

  const endAndClose = (
    req: IncomingMessage,
    res: ServerResponse,
    response: RawHttpResponse,
  ): void => {
    // 立即丢弃客户端继续写入的剩余字节（不入内存缓冲），并带 Connection: close 发送响应，
    // 避免立刻 destroy socket 导致客户端收到 RST 而丢失 401/413 响应体
    req.resume();
    res.writeHead(response.status, { ...response.headers, Connection: 'close' });
    res.end(response.body, () => {
      const killer = setTimeout(() => {
        if (!req.socket?.destroyed) req.socket?.destroy();
      }, 1_000);
      killer.unref?.();
    });
  };

  const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const method = req.method ?? 'GET';
      const url = req.url ?? '/';
      // 在读取请求体之前先执行 Host/Origin/Bearer/路径/方法校验，拒绝未授权大包消耗内存
      const headRejection = validateRequestHead({ method, url, headers: req.headers });
      if (headRejection) {
        endAndClose(req, res, headRejection);
        return;
      }

      const body = await readBody(req);
      const response = await handleRawRequest({
        method,
        url,
        headers: req.headers,
        body,
      });
      res.writeHead(response.status, response.headers);
      res.end(response.body);
    } catch (error) {
      const isPayloadTooLarge = error instanceof McpJsonRpcError && error.httpStatus === 413;
      const response =
        error instanceof McpJsonRpcError
          ? jsonRpcErrorResponse(error.httpStatus, null, error.code, error.message, error.data)
          : jsonRpcErrorResponse(500, null, -32603, 'Internal server error.');
      if (isPayloadTooLarge) {
        endAndClose(req, res, response);
      } else {
        res.writeHead(response.status, response.headers);
        res.end(response.body);
      }
    }
  };

  /**
   * 启动与停止按调用顺序一个接一个执行。`server` 要到开始监听后才赋值，
   * 交错执行时「停止」会在启动完成前看到空值而直接报告已停止，随后启动仍然绑定端口。
   */
  let lifecycle: Promise<unknown> = Promise.resolve();
  const inOrder = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = lifecycle.then(operation, operation);
    lifecycle = run.catch(() => undefined);
    return run;
  };

  const stopNow = async (): Promise<DesktopMcpServerStatus> => {
    const current = server;
    server = null;
    if (!current) {
      return setStatus({ state: 'stopped', port: null, error: null });
    }
    await new Promise<void>((resolve) => {
      current.close(() => resolve());
      // 主动关闭空闲与活跃 Keep-Alive 连接，避免 server.close() 被长连接挂住
      current.closeIdleConnections?.();
      current.closeAllConnections?.();
    });
    return setStatus({ state: 'stopped', port: null, error: null });
  };

  /** 更换令牌的次数：排队中的启动据此判断自己带来的令牌是否已经过时 */
  let tokenUpdates = 0;

  const startNow = async (
    config: DesktopMcpStartConfig,
    tokenUpdatesWhenRequested: number,
  ): Promise<DesktopMcpServerStatus> => {
    if (server) {
      await stopNow();
    }
    if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
      return setStatus({
        state: 'error',
        port: null,
        error: `Invalid port number: ${String(config.port)}.`,
      });
    }
    // 启动排队期间令牌被更换过的话，以更换后的为准，不能用启动请求里的旧令牌盖回去
    if (tokenUpdates === tokenUpdatesWhenRequested) {
      activeToken = config.authToken.trim();
    }
    setStatus({ state: 'starting', port: config.port, error: null });

    const nextServer = createServer((req, res) => {
      void handleHttpRequest(req, res);
    });

    return new Promise<DesktopMcpServerStatus>((resolve) => {
      const onError = (err: NodeJS.ErrnoException) => {
        nextServer.removeListener('listening', onListening);
        server = null;
        const message =
          err.code === 'EADDRINUSE'
            ? `Port ${config.port} is already in use.`
            : err.message || 'Failed to start local MCP server.';
        resolve(setStatus({ state: 'error', port: null, error: message }));
      };

      const onListening = () => {
        nextServer.removeListener('error', onError);
        // 挂载运行期 error 监听器，防止底层 socket 异常造成未捕获异常崩溃主进程
        nextServer.on('error', (runtimeErr) => {
          console.error('[Electron MCP] Runtime HTTP server error:', runtimeErr);
        });
        server = nextServer;
        const address = nextServer.address() as AddressInfo | null;
        const boundPort = address?.port ?? config.port;
        resolve(setStatus({ state: 'running', port: boundPort, error: null }));
      };

      nextServer.once('error', onError);
      nextServer.once('listening', onListening);
      try {
        nextServer.listen(config.port, '127.0.0.1');
      } catch (err) {
        onError(err as NodeJS.ErrnoException);
      }
    });
  };

  const start = (config: DesktopMcpStartConfig): Promise<DesktopMcpServerStatus> => {
    const tokenUpdatesWhenRequested = tokenUpdates;
    return inOrder(() => startNow(config, tokenUpdatesWhenRequested));
  };
  const stop = (): Promise<DesktopMcpServerStatus> => inOrder(stopNow);

  const updateAuthToken = (token: string): void => {
    tokenUpdates += 1;
    activeToken = token.trim();
  };

  const applyConfig = (config: DesktopMcpStartConfig): Promise<DesktopMcpServerStatus> => {
    // 令牌马上换掉，旧令牌立即失效；不等排在前面的启动或停止
    updateAuthToken(config.authToken);
    // 入队时就记下令牌的版本：轮到执行时再读的话，之后又换过的令牌会被这次重启用旧令牌盖回去
    const tokenUpdatesWhenRequested = tokenUpdates;
    return inOrder(async () => {
      // 服务在运行且端口变了才需要重启；没有运行时只更新令牌，下次启动用新配置
      if (server && status.port !== config.port) {
        return startNow(config, tokenUpdatesWhenRequested);
      }
      return { ...status };
    });
  };

  const getStatus = (): DesktopMcpServerStatus => ({ ...status });

  return {
    start,
    stop,
    applyConfig,
    getStatus,
    handleRawRequest,
  };
}
