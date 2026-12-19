import type { WebMcpRelayState } from 'src/models/agent-mcp';
import { normalizeRelayHost, RELAY_DEFAULT_PORT, type RelayEndpoint } from './relay-link';

/**
 * 浏览器版的 WebMCP 本地中继桥接（@mcp-b/webmcp-local-relay）。
 *
 * 拆成两个阶段：
 * 1. `enable()`：动态加载页面运行时 @mcp-b/global，让 `document.modelContext` 存在（不依赖浏览器实验开关），
 *    但不立即注入中继脚本，避免本机未运行中继时组件并发扫描 32 个本地端口；
 * 2. `attachRelay()` / `detachRelay()`：由中继监视器在探测到本机中继运行后再注入 embed.js（定向指向探测到的端点，
 *    已注入时唤醒重连）；中继停止后卸载脚本与隐藏 iframe，同时保留页面运行时与已注册工具。
 *
 * embed.js 与 widget.html 随应用分发在 public/webmcp-relay/，不从 CDN 加载。
 */

/** 中继 embed 脚本相对应用根路径的位置；同目录下必须有 widget.html */
export const WEBMCP_RELAY_EMBED_PATH = 'webmcp-relay/embed.js';

const SCRIPT_MARKER = 'data-agent-mcp-relay';
/** embed.js 给它创建的隐藏 iframe 打的标记 */
const WIDGET_FRAME_SELECTOR = '[data-webmcp-relay]';

export interface WebMcpPageRuntime {
  initializeWebModelContext: (options?: {
    transport?: {
      tabServer?: { allowedOrigins: string[] } | false;
      iframeServer?: { allowedOrigins: string[] } | false;
    };
  }) => void;
  cleanupWebModelContext: () => void;
}

/**
 * - `insecure`：页面不在安全上下文，无法提供 WebMCP
 * - `legacy-native`：浏览器自带旧版 WebMCP 且无法在本页替换，中继转发不了工具
 * - `failed`：运行时加载或初始化失败
 * - `idle`：开启还没完成就被 disable() 取消了
 */
export type WebMcpRelayEnableResult = WebMcpRelayState;

export interface WebMcpRelayBridge {
  /** 开启页面 WebMCP 运行时（不注入中继脚本） */
  enable: () => Promise<WebMcpRelayEnableResult>;
  /** 探测到本机中继后挂载中继脚本（未挂载或端点变化时注入，已挂载同一端点时唤醒重连） */
  attachRelay: (endpoint?: Partial<RelayEndpoint>) => void;
  /** 本机中继不可达时卸载中继脚本与隐藏 iframe，保留页面运行时 */
  detachRelay: () => void;
  disable: () => void;
  isEnabled: () => boolean;
}

export interface CreateWebMcpRelayBridgeOptions {
  /** 加载页面运行时；默认动态 import @mcp-b/global（不进主 bundle） */
  loadRuntime?: () => Promise<WebMcpPageRuntime>;
  /** 应用部署的根路径，默认取构建时的 BASE_URL */
  baseUrl?: string;
  /** 探测浏览器自带的 WebMCP 是否为中继无法使用的旧版；默认做一次真实探测 */
  detectLegacyNative?: () => Promise<boolean>;
  /** 在本页移除旧版原生接口，成功返回 true；默认从 Document.prototype 上删除 */
  removeLegacyNative?: () => boolean;
}

const PROBE_TOOL_NAME = 'tsukuyomi_webmcp_probe';

interface NativeModelContextLike {
  registerTool?: (tool: unknown, options?: { signal?: AbortSignal }) => unknown;
  getTools?: () => Promise<Array<{ name?: string; inputSchema?: unknown }>>;
}

/**
 * 开着 WebMCP 实验开关的旧版 Chromium（155 之前）自带的 `document.modelContext`，
 * `getTools()` 会把工具的 inputSchema 以 JSON 字符串返回。中继组件遇到这种格式会拒绝转发，
 * 页面运行时也无法把这些工具暴露出去。这里临时注册一个探测工具来判断，用完即注销。
 */
async function detectLegacyNativeWebMcp(): Promise<boolean> {
  if (typeof document === 'undefined' || !('modelContext' in document)) return false;
  const native = (document as unknown as { modelContext?: NativeModelContextLike }).modelContext;
  if (typeof native?.registerTool !== 'function' || typeof native.getTools !== 'function') {
    return false;
  }
  const controller = new AbortController();
  try {
    await native.registerTool(
      {
        name: PROBE_TOOL_NAME,
        description: 'Temporary capability probe. Ignore.',
        inputSchema: { type: 'object', properties: {} },
        execute: () => Promise.resolve('ok'),
      },
      { signal: controller.signal },
    );
    const tools = await native.getTools();
    return typeof tools.find((tool) => tool.name === PROBE_TOOL_NAME)?.inputSchema === 'string';
  } catch {
    // 探测不了就按新版处理，交给运行时自己判断
    return false;
  } finally {
    controller.abort();
  }
}

/** 从 Document.prototype 上移除原生接口，让运行时在本页安装 polyfill；刷新页面后恢复 */
function removeLegacyNativeWebMcp(): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'modelContext');
  if (!descriptor?.configurable) return false;
  delete (Document.prototype as { modelContext?: unknown }).modelContext;
  return !('modelContext' in document);
}

/**
 * 让已挂载的中继组件立即重新寻找本机中继。组件已经连着或正在扫端口时不起作用。
 */
function wakeWebMcpRelayWidget(): void {
  if (typeof document === 'undefined') return;
  const frame = document.querySelector<HTMLIFrameElement>(WIDGET_FRAME_SELECTOR);
  // 组件只接受来自本页来源的消息
  frame?.contentWindow?.postMessage({ type: 'webmcp.connect' }, window.location.origin);
}

function normalizeEndpoint(endpoint?: Partial<RelayEndpoint>): RelayEndpoint {
  const host = normalizeRelayHost(endpoint?.host);
  const rawPort = endpoint?.port;
  const port =
    typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
      ? rawPort
      : RELAY_DEFAULT_PORT;
  return { host, port };
}

function defaultBaseUrl(): string {
  const base = import.meta.env?.BASE_URL;
  return typeof base === 'string' && base ? base : '/';
}

export function createWebMcpRelayBridge(
  options: CreateWebMcpRelayBridgeOptions = {},
): WebMcpRelayBridge {
  const loadRuntime = options.loadRuntime ?? (() => import('@mcp-b/global'));
  const baseUrl = options.baseUrl ?? defaultBaseUrl();
  const detectLegacyNative = options.detectLegacyNative ?? detectLegacyNativeWebMcp;
  const removeLegacyNative = options.removeLegacyNative ?? removeLegacyNativeWebMcp;
  /** 原生接口只需探测一次；替换成 polyfill 之后再探测没有意义 */
  let nativeChecked = false;
  let runtime: WebMcpPageRuntime | null = null;
  let enabled = false;
  /** 当前是否已挂载 embed.js，以及其指向的本机中继端点 */
  let relayAttached = false;
  let attachedEndpointKey: string | null = null;
  /** 每次 disable() 加一：开启途中发现它变了，说明这次开启已经被取消 */
  let disableCount = 0;
  /** 进行中的开启；同一时间只跑一个 */
  let inFlight: Promise<WebMcpRelayEnableResult> | null = null;
  /** 卸载或关闭后短时间监听 DOM，防止异步加载中的 embed.js 晚到插入幽灵 iframe */
  let lateFrameObserver: MutationObserver | null = null;
  let lateFrameTimer: ReturnType<typeof setTimeout> | null = null;

  const stopLateFrameCleanup = (): void => {
    lateFrameObserver?.disconnect();
    lateFrameObserver = null;
    if (lateFrameTimer !== null) {
      clearTimeout(lateFrameTimer);
      lateFrameTimer = null;
    }
  };

  const watchLateRelayFrames = (): void => {
    stopLateFrameCleanup();
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    const root = document.documentElement ?? document.body;
    if (!root) return;
    lateFrameObserver = new MutationObserver(() => {
      if (relayAttached) {
        stopLateFrameCleanup();
        return;
      }
      document.querySelectorAll(WIDGET_FRAME_SELECTOR).forEach((el) => el.remove());
    });
    lateFrameObserver.observe(root, { childList: true, subtree: true });
    lateFrameTimer = setTimeout(stopLateFrameCleanup, 15_000);
  };

  const removeRelayElements = (): void => {
    if (typeof document === 'undefined') return;
    document.querySelectorAll(`script[${SCRIPT_MARKER}]`).forEach((el) => el.remove());
    // 移除 iframe 会关闭它到本机中继的 WebSocket，同时中止其后台多端口扫描定时器
    document.querySelectorAll(WIDGET_FRAME_SELECTOR).forEach((el) => el.remove());
  };

  const injectRelayScript = (endpoint: RelayEndpoint): void => {
    if (typeof document === 'undefined') return;
    const script = document.createElement('script');
    script.setAttribute(SCRIPT_MARKER, '1');
    script.setAttribute('data-relay-host', endpoint.host);
    script.setAttribute('data-relay-port', String(endpoint.port));
    script.src = `${baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`}${WEBMCP_RELAY_EMBED_PATH}`;
    document.head.appendChild(script);
  };

  const isFramedWindow = (): boolean => {
    try {
      return window.top !== window;
    } catch {
      return true;
    }
  };

  const runEnable = async (): Promise<WebMcpRelayEnableResult> => {
    // 运行时与浏览器都只在顶层安全上下文（HTTPS / localhost，且未被嵌入 iframe）提供 WebMCP
    if (typeof window === 'undefined' || window.isSecureContext === false || isFramedWindow()) {
      return 'insecure';
    }
    const startedAt = disableCount;
    try {
      if (!nativeChecked) {
        nativeChecked = true;
        if (await detectLegacyNative()) {
          if (!removeLegacyNative()) {
            // 换不掉就不要加载运行时：旧版接口上的工具既转发不出去，还会刷出大量告警
            nativeChecked = false;
            return 'legacy-native';
          }
          console.info('[agent-mcp] 浏览器自带的旧版 WebMCP 已在本页替换为 polyfill，刷新后恢复。');
        }
      }
      if (!runtime) {
        // 运行时模块加载即自动初始化（任意来源均可连接）；先关闭，再用仅限本页来源的配置初始化
        (
          window as { __webModelContextOptions?: { autoInitialize?: boolean } }
        ).__webModelContextOptions = { autoInitialize: false };
        runtime = await loadRuntime();
      }
      // 探测与加载都要等待；期间被关闭的话到此为止，不初始化运行时、不注入中继脚本
      if (startedAt !== disableCount) return 'idle';
      runtime.initializeWebModelContext({
        transport: {
          tabServer: { allowedOrigins: [window.location.origin] },
          iframeServer: false,
        },
      });
      enabled = true;
      return 'enabled';
    } catch (error) {
      console.warn('[agent-mcp] WebMCP 中继初始化失败:', error);
      relayAttached = false;
      attachedEndpointKey = null;
      removeRelayElements();
      // 初始化可能进行到一半：与 disable() 一样清理页面上下文，下次开启才不会叠在半初始化的状态上
      try {
        runtime?.cleanupWebModelContext();
      } catch {
        // 清理本身失败不影响返回初始化失败
      }
      return 'failed';
    }
  };

  const enable = async (): Promise<WebMcpRelayEnableResult> => {
    // 上一次开启还没结束（可能已被取消）就等它结束，再按当时的状态决定
    while (inFlight) await inFlight;
    if (enabled) return 'enabled';
    const run = runEnable().finally(() => {
      if (inFlight === run) inFlight = null;
    });
    inFlight = run;
    return run;
  };

  const attachRelay = (endpoint?: Partial<RelayEndpoint>): void => {
    if (!enabled || typeof document === 'undefined') return;
    const normalized = normalizeEndpoint(endpoint);
    const nextKey = `${normalized.host}:${normalized.port}`;
    stopLateFrameCleanup();
    if (
      relayAttached &&
      attachedEndpointKey === nextKey &&
      document.querySelector(`script[${SCRIPT_MARKER}]`)
    ) {
      wakeWebMcpRelayWidget();
      return;
    }
    removeRelayElements();
    injectRelayScript(normalized);
    relayAttached = true;
    attachedEndpointKey = nextKey;
  };

  const detachRelay = (): void => {
    if (
      !relayAttached &&
      (typeof document === 'undefined' ||
        (!document.querySelector(`script[${SCRIPT_MARKER}]`) &&
          !document.querySelector(WIDGET_FRAME_SELECTOR)))
    ) {
      return;
    }
    relayAttached = false;
    attachedEndpointKey = null;
    removeRelayElements();
    watchLateRelayFrames();
  };

  const disable = (): void => {
    disableCount += 1;
    if (!enabled) return;
    enabled = false;
    relayAttached = false;
    attachedEndpointKey = null;
    removeRelayElements();
    watchLateRelayFrames();
    runtime?.cleanupWebModelContext();
  };

  return { enable, attachRelay, detachRelay, disable, isEnabled: () => enabled };
}
