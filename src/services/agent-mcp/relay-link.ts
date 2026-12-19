/**
 * 判断本页是否真的接上了本机的 WebMCP 中继。
 *
 * 随应用分发的中继脚本（public/webmcp-relay）不会把连接状态告诉页面，但有两处可以观察：
 * - 中继接受本页后，脚本会在 sessionStorage 里记下它连上的地址；被拒绝时会删掉这条记录。
 *   脚本运行在本页创建的同源 iframe 里，所以本页读得到。
 * - 中继支持一个只用于「发现」的 WebSocket 子协议：连上后中继先发一条问候。
 *   用它探测不会把本页登记成工具来源。
 *
 * 这两处都是中继脚本的内部约定，升级依赖时由 agent-mcp-relay-link.test.ts 校验。
 */

import type { WebMcpRelayLinkStatus } from 'src/models/agent-mcp';

/** 中继默认监听的端口；多个 Agent 客户端各自启动的中继会汇聚到同一个端口上 */
export const RELAY_DEFAULT_PORT = 9333;
const DISCOVERY_PROTOCOL = 'webmcp-discovery.v1';
/**
 * 等中继问候的时间。本机连接本身只要几毫秒，但 Chromium 在同一页面多次连接失败之后
 * （中继组件扫描端口时会连着失败几十次）会把新的 WebSocket 连接推迟 1～5 秒才握手，
 * 等得太短就会把正在运行的中继当成没有。
 */
const PROBE_TIMEOUT_MS = 6000;

export type RelayLinkStatus = WebMcpRelayLinkStatus;

export interface RelayEndpoint {
  host: string;
  port: number;
}

/** 中继脚本记录「已接入的中继地址」所用的 sessionStorage 键 */
export function relayEndpointStorageKey(origin: string): string {
  // 后两段是中继 ID 与工作区，本应用没有配置，为空
  return `__webmcp_relay_endpoint:${[origin, '', ''].map(encodeURIComponent).join(':')}`;
}

const ALLOWED_RELAY_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export function normalizeRelayHost(host: unknown): string {
  if (typeof host !== 'string') return '127.0.0.1';
  const trimmed = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return ALLOWED_RELAY_HOSTS.has(trimmed) ? trimmed : '127.0.0.1';
}

function formatRelayWsUrl(host: string, port: number): string {
  const safeHost = normalizeRelayHost(host);
  const hostLiteral = safeHost.includes(':') ? `[${safeHost}]` : safeHost;
  return `ws://${hostLiteral}:${port}`;
}

/** 读取中继脚本在 sessionStorage 里记下的「已接入本机端点」；异常或无效时返回 null */
export function readAcceptedRelayEndpoint(
  storage: Pick<Storage, 'getItem'>,
  origin: string,
): RelayEndpoint | null {
  try {
    const raw = storage.getItem(relayEndpointStorageKey(origin));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { host?: unknown; port?: unknown };
    const port = parsed.port;
    if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return null;
    }
    return { host: normalizeRelayHost(parsed.host), port };
  } catch {
    return null;
  }
}

interface ProbeSocket {
  addEventListener: (type: string, listener: (event: { data?: unknown }) => void) => void;
  close: () => void;
}

function isRelayGreeting(data: unknown): boolean {
  try {
    const message = JSON.parse(String(data)) as { type?: unknown; service?: unknown };
    return message.type === 'server-hello' && message.service === 'webmcp-local-relay';
  } catch {
    return false;
  }
}

/** 探测本机某个端口上是否有中继在运行 */
export function probeRelay(
  port: number,
  options: {
    host?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    createSocket?: (url: string, protocols: string[]) => ProbeSocket;
  } = {},
): Promise<boolean> {
  if (options.signal?.aborted) return Promise.resolve(false);
  const createSocket = options.createSocket ?? ((url, protocols) => new WebSocket(url, protocols));
  const wsUrl = formatRelayWsUrl(options.host ?? '127.0.0.1', port);
  return new Promise((resolve) => {
    let socket: ProbeSocket;
    try {
      socket = createSocket(wsUrl, [DISCOVERY_PROTOCOL]);
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    const onAbort = (): void => finish(false);
    const finish = (found: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      try {
        socket.close();
      } catch {
        // 连接没有建立时关闭可能抛错，不影响结果
      }
      resolve(found);
    };
    const timer = setTimeout(() => finish(false), options.timeoutMs ?? PROBE_TIMEOUT_MS);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    socket.addEventListener('message', (event) => {
      if (isRelayGreeting(event.data)) finish(true);
    });
    socket.addEventListener('error', () => finish(false));
    socket.addEventListener('close', () => finish(false));
  });
}

export async function checkRelayLink(deps: {
  origin: string;
  storage: Pick<Storage, 'getItem'>;
  signal?: AbortSignal;
  probe?: (port: number, host?: string) => Promise<boolean>;
}): Promise<RelayLinkStatus> {
  if (deps.signal?.aborted) return { state: 'not-found', port: null };
  const probe =
    deps.probe ??
    ((port: number, host?: string) =>
      probeRelay(port, {
        ...(host ? { host } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
      }));
  const accepted = readAcceptedRelayEndpoint(deps.storage, deps.origin);
  if (accepted !== null && (await probe(accepted.port, accepted.host))) {
    return { state: 'connected', port: accepted.port };
  }
  if (deps.signal?.aborted) return { state: 'not-found', port: null };
  // 没有接入记录，或记录里的中继已经停了：看默认端口上有没有中继
  const alreadyProbedDefault =
    accepted?.port === RELAY_DEFAULT_PORT && accepted.host === '127.0.0.1';
  if (!alreadyProbedDefault && (await probe(RELAY_DEFAULT_PORT))) {
    return { state: 'not-linked', port: RELAY_DEFAULT_PORT };
  }
  return { state: 'not-found', port: null };
}
