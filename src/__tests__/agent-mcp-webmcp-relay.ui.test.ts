import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWebMcpRelayBridge,
  WEBMCP_RELAY_EMBED_PATH,
} from 'src/services/agent-mcp/webmcp-relay';

/** 与 scripts/sync-webmcp-relay.ts 写入的第一行一致 */
const RELAY_EMBED_HEADER = '// fallow-ignore-file unused-file\n';

function fakeRuntime() {
  return {
    initializeWebModelContext: vi.fn(),
    cleanupWebModelContext: vi.fn(),
  };
}

describe('WebMCP local relay bridge', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    document.head.querySelectorAll('script[data-agent-mcp-relay]').forEach((el) => el.remove());
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    delete (window as { __webModelContextOptions?: unknown }).__webModelContextOptions;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('开启时只初始化页面运行时，不立即注入中继脚本；重复开启幂等', async () => {
    const runtime = fakeRuntime();
    const loadRuntime = vi.fn(() => {
      // 运行时模块一旦加载就会自动初始化；必须在加载前关闭，才能传入受限的来源配置
      expect(
        (window as { __webModelContextOptions?: { autoInitialize?: boolean } })
          .__webModelContextOptions?.autoInitialize,
      ).toBe(false);
      return Promise.resolve(runtime);
    });
    const bridge = createWebMcpRelayBridge({ loadRuntime, baseUrl: '/app/' });

    expect(await bridge.enable()).toBe('enabled');
    expect(runtime.initializeWebModelContext).toHaveBeenCalledWith({
      transport: {
        tabServer: { allowedOrigins: [window.location.origin] },
        iframeServer: false,
      },
    });
    // 未探测到本机中继前不注入 embed.js，避免触发 32 端口扫描
    expect(document.querySelectorAll('script[data-agent-mcp-relay]')).toHaveLength(0);

    // 重复开启不重复加载、不重复初始化，也不偷跑注入脚本
    expect(await bridge.enable()).toBe('enabled');
    expect(loadRuntime).toHaveBeenCalledTimes(1);
    expect(runtime.initializeWebModelContext).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('script[data-agent-mcp-relay]')).toHaveLength(0);
    expect(bridge.isEnabled()).toBe(true);
  });

  it('探测到中继后调用 attachRelay 按端点注入脚本；同端点重复调用唤醒隐藏 iframe，端点变化时重挂', async () => {
    const runtime = fakeRuntime();
    const bridge = createWebMcpRelayBridge({
      loadRuntime: () => Promise.resolve(runtime),
      baseUrl: '/app/',
    });

    // 未开启时调用 attachRelay 为空操作
    bridge.attachRelay({ host: '127.0.0.1', port: 9333 });
    expect(document.querySelector('script[data-agent-mcp-relay]')).toBeNull();

    await bridge.enable();
    bridge.attachRelay({ host: '127.0.0.1', port: 9333 });
    const scripts = document.querySelectorAll<HTMLScriptElement>('script[data-agent-mcp-relay]');
    expect(scripts).toHaveLength(1);
    expect(scripts[0]!.getAttribute('src')).toBe(`/app/${WEBMCP_RELAY_EMBED_PATH}`);
    expect(scripts[0]!.getAttribute('data-relay-host')).toBe('127.0.0.1');
    expect(scripts[0]!.getAttribute('data-relay-port')).toBe('9333');

    // iframe 尚未挂载时重复 attachRelay 不报错、不重复注入脚本
    expect(() => bridge.attachRelay({ host: '127.0.0.1', port: 9333 })).not.toThrow();
    expect(document.querySelectorAll('script[data-agent-mcp-relay]')).toHaveLength(1);

    // 模拟 embed.js 注入的隐藏 iframe：同端点再次 attachRelay 改为发送唤醒消息
    const frame = document.createElement('iframe');
    frame.setAttribute('data-webmcp-relay', '1');
    document.body.appendChild(frame);
    const postMessage = vi.spyOn(frame.contentWindow!, 'postMessage');
    bridge.attachRelay({ host: '127.0.0.1', port: 9333 });
    expect(postMessage).toHaveBeenCalledWith({ type: 'webmcp.connect' }, window.location.origin);
    expect(document.querySelectorAll('script[data-agent-mcp-relay]')).toHaveLength(1);

    // 端点变更（如切到 IPv6 或非默认端口）时清理旧节点并按新端点重新注入
    bridge.attachRelay({ host: '[::1]', port: 9340 });
    expect(document.querySelector('[data-webmcp-relay]')).toBeNull();
    const updatedScripts = document.querySelectorAll<HTMLScriptElement>(
      'script[data-agent-mcp-relay]',
    );
    expect(updatedScripts).toHaveLength(1);
    expect(updatedScripts[0]!.getAttribute('data-relay-host')).toBe('::1');
    expect(updatedScripts[0]!.getAttribute('data-relay-port')).toBe('9340');
  });

  it('detachRelay 卸载中继脚本、隐藏 iframe 与异步晚到的幽灵帧，但保留运行时且支持中继恢复后重新挂载', async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      const bridge = createWebMcpRelayBridge({ loadRuntime: () => Promise.resolve(runtime) });
      await bridge.enable();

      // 尚未挂载时 detachRelay 为空操作
      bridge.detachRelay();
      expect(runtime.cleanupWebModelContext).not.toHaveBeenCalled();

      bridge.attachRelay({ host: '127.0.0.1', port: 9333 });
      const frame = document.createElement('iframe');
      frame.setAttribute('data-webmcp-relay', '1');
      document.body.appendChild(frame);

      bridge.detachRelay();
      expect(document.querySelector('script[data-agent-mcp-relay]')).toBeNull();
      expect(document.querySelector('[data-webmcp-relay]')).toBeNull();
      expect(runtime.cleanupWebModelContext).not.toHaveBeenCalled();
      expect(bridge.isEnabled()).toBe(true);

      // 即使页面仍处于 enabled 状态，detach 后异步晚到的幽灵 iframe 也会被自动清理
      const lateFrame = document.createElement('iframe');
      lateFrame.setAttribute('data-webmcp-relay', '1');
      document.body.appendChild(lateFrame);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('[data-webmcp-relay]')).toBeNull();

      // 中继重新出现后再次 attachRelay：停止幽灵清理并正常挂载新 iframe
      bridge.attachRelay({ host: '127.0.0.1', port: 9333 });
      expect(document.querySelectorAll('script[data-agent-mcp-relay]')).toHaveLength(1);
      const recoveredFrame = document.createElement('iframe');
      recoveredFrame.setAttribute('data-webmcp-relay', '1');
      document.body.appendChild(recoveredFrame);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('[data-webmcp-relay]')).toBe(recoveredFrame);
    } finally {
      vi.useRealTimers();
    }
  });

  it('卸载后重新挂载且旧 embed.js 仍在拉取 widget.html：无论新旧响应谁先返回，都只保留最新代次的隐藏 iframe', async () => {
    const root = resolve(__dirname, '../..');
    const embedCode = readFileSync(resolve(root, 'public/webmcp-relay/embed.js'), 'utf8');
    const widgetHtml = readFileSync(resolve(root, 'public/webmcp-relay/widget.html'), 'utf8');

    const runEmbedForCurrentScript = (script: HTMLScriptElement): void => {
      Object.defineProperty(document, 'currentScript', {
        value: script,
        configurable: true,
      });
      try {
        // 用真实分发的 embed.js 复现异步 fetch(widget.html) 后直接 appendChild(iframe) 的竞态
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        new Function(embedCode)();
      } finally {
        delete (document as { currentScript?: unknown }).currentScript;
      }
    };

    const runRaceScenario = async (mode: 'new-first' | 'stale-first' | 'endpoint-switch') => {
      document.body.innerHTML = '';
      document.head.querySelectorAll('script[data-agent-mcp-relay]').forEach((el) => el.remove());

      const resolvers: Array<() => void> = [];
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
        () =>
          new Promise<Response>((resolveFetch) => {
            resolvers.push(() =>
              resolveFetch({
                ok: true,
                status: 200,
                text: () => Promise.resolve(widgetHtml),
              } as Response),
            );
          }),
      );

      const createdBlobs = new Map<string, Blob>();
      const origCreate = URL.createObjectURL.bind(URL);
      vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
        const url = origCreate(obj);
        if (obj instanceof Blob) createdBlobs.set(url, obj);
        return url;
      });
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

      const bridge = createWebMcpRelayBridge({
        loadRuntime: () => Promise.resolve(fakeRuntime()),
        baseUrl: 'http://localhost:9000/',
      });

      try {
        await bridge.enable();

        // 代次 1：开始拉取 widget.html（请求尚未返回）
        bridge.attachRelay({ host: '127.0.0.1', port: 9333 });
        const script1 = document.querySelector<HTMLScriptElement>('script[data-agent-mcp-relay]')!;
        runEmbedForCurrentScript(script1);
        expect(resolvers).toHaveLength(1);

        // 卸载后再挂载，或直接切换端点重挂（代次 2）
        if (mode !== 'endpoint-switch') {
          bridge.detachRelay();
        }
        bridge.attachRelay({ host: '::1', port: 9340 });
        const script2 = document.querySelector<HTMLScriptElement>('script[data-agent-mcp-relay]')!;
        runEmbedForCurrentScript(script2);
        expect(resolvers).toHaveLength(2);

        const flushAsync = async () => {
          for (let i = 0; i < 6; i += 1) {
            await Promise.resolve();
          }
        };

        if (mode === 'stale-first') {
          // 旧请求先返回：应立即被识别为过期代次并清理，而不是占住槽位
          resolvers[0]!();
          await flushAsync();
          expect(document.querySelectorAll('[data-webmcp-relay]')).toHaveLength(0);

          // 新请求随后返回：正常保留最新代次的 iframe
          resolvers[1]!();
          await flushAsync();
        } else {
          resolvers[1]!();
          await flushAsync();
          expect(document.querySelectorAll('[data-webmcp-relay]')).toHaveLength(1);

          // 旧请求晚到：不得留下第二个 iframe，也不得顶掉最新代次的 iframe
          resolvers[0]!();
          await flushAsync();
        }

        const frames = document.querySelectorAll<HTMLIFrameElement>('[data-webmcp-relay]');
        expect(frames).toHaveLength(1);
        const blob = createdBlobs.get(frames[0]!.src);
        expect(blob).toBeDefined();
        const html = await blob!.text();
        expect(html).toContain('"relayHost":"::1"');
        expect(html).toContain('"relayPort":"9340"');
      } finally {
        bridge.disable();
        fetchSpy.mockRestore();
        vi.restoreAllMocks();
      }
    };

    await runRaceScenario('new-first');
    await runRaceScenario('stale-first');
    await runRaceScenario('endpoint-switch');
  });

  it('关闭时移除中继脚本与中继 iframe，并清理运行时；之后可以重新开启并按需挂载', async () => {
    const runtime = fakeRuntime();
    const bridge = createWebMcpRelayBridge({ loadRuntime: () => Promise.resolve(runtime) });
    await bridge.enable();
    bridge.attachRelay();

    // 模拟 embed.js 注入的隐藏 iframe
    const frame = document.createElement('iframe');
    frame.setAttribute('data-webmcp-relay', '1');
    document.body.appendChild(frame);

    bridge.disable();
    expect(document.querySelector('script[data-agent-mcp-relay]')).toBeNull();
    expect(document.querySelector('[data-webmcp-relay]')).toBeNull();
    expect(runtime.cleanupWebModelContext).toHaveBeenCalledTimes(1);
    expect(bridge.isEnabled()).toBe(false);

    // 未开启时再次关闭是空操作
    bridge.disable();
    expect(runtime.cleanupWebModelContext).toHaveBeenCalledTimes(1);

    expect(await bridge.enable()).toBe('enabled');
    expect(runtime.initializeWebModelContext).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll('script[data-agent-mcp-relay]')).toHaveLength(0);
    bridge.attachRelay();
    expect(document.querySelectorAll('script[data-agent-mcp-relay]')).toHaveLength(1);
  });

  it('开启还没完成就被关闭：不初始化运行时、不留下中继脚本；之后可以重新开启', async () => {
    const runtime = fakeRuntime();
    let finishLoad: (value: ReturnType<typeof fakeRuntime>) => void = () => undefined;
    const loadRuntime = vi.fn(
      () =>
        new Promise<ReturnType<typeof fakeRuntime>>((resolve) => {
          finishLoad = resolve;
        }),
    );
    const bridge = createWebMcpRelayBridge({
      loadRuntime,
      baseUrl: '/',
      detectLegacyNative: () => Promise.resolve(false),
    });

    const pending = bridge.enable();
    await vi.waitFor(() => expect(loadRuntime).toHaveBeenCalledTimes(1));
    bridge.disable();
    finishLoad(runtime);

    expect(await pending).toBe('idle');
    expect(bridge.isEnabled()).toBe(false);
    expect(runtime.initializeWebModelContext).not.toHaveBeenCalled();
    expect(document.querySelector('script[data-agent-mcp-relay]')).toBeNull();

    // 被取消的那次开启不影响下一次
    loadRuntime.mockImplementation(() => Promise.resolve(runtime));
    expect(await bridge.enable()).toBe('enabled');
    expect(runtime.initializeWebModelContext).toHaveBeenCalledTimes(1);
  });

  it('运行时初始化到一半失败时清理页面上下文，下次开启不会叠在半初始化的状态上', async () => {
    const runtime = fakeRuntime();
    runtime.initializeWebModelContext.mockImplementationOnce(() => {
      throw new Error('init failed');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bridge = createWebMcpRelayBridge({
      loadRuntime: () => Promise.resolve(runtime),
      baseUrl: '/',
      detectLegacyNative: () => Promise.resolve(false),
    });

    expect(await bridge.enable()).toBe('failed');
    expect(runtime.cleanupWebModelContext).toHaveBeenCalledTimes(1);
    expect(await bridge.enable()).toBe('enabled');
  });

  it('页面不在安全上下文时不加载运行时，返回 insecure', async () => {
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    const loadRuntime = vi.fn(() => Promise.resolve(fakeRuntime()));
    const bridge = createWebMcpRelayBridge({ loadRuntime });

    expect(await bridge.enable()).toBe('insecure');
    expect(loadRuntime).not.toHaveBeenCalled();
    expect(document.querySelector('script[data-agent-mcp-relay]')).toBeNull();
    expect(bridge.isEnabled()).toBe(false);
  });

  it('页面被嵌入 iframe（window.top !== window）时拒绝启用 WebMCP，避免跨帧暴露', async () => {
    const originalTop = Object.getOwnPropertyDescriptor(window, 'top');
    Object.defineProperty(window, 'top', { value: {}, configurable: true });
    try {
      const loadRuntime = vi.fn(() => Promise.resolve(fakeRuntime()));
      const bridge = createWebMcpRelayBridge({ loadRuntime });
      expect(await bridge.enable()).toBe('insecure');
      expect(loadRuntime).not.toHaveBeenCalled();
      expect(bridge.isEnabled()).toBe(false);
    } finally {
      if (originalTop) Object.defineProperty(window, 'top', originalTop);
    }
  });

  it('关闭后若异步 embed.js 才把隐藏 iframe 插入 DOM，也会被自动清理不留幽灵节点', async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      const bridge = createWebMcpRelayBridge({ loadRuntime: () => Promise.resolve(runtime) });
      await bridge.enable();
      bridge.attachRelay();
      bridge.disable();

      // 模拟 embed.js 晚到的异步插入
      const lateFrame = document.createElement('iframe');
      lateFrame.setAttribute('data-webmcp-relay', '1');
      document.body.appendChild(lateFrame);
      await vi.advanceTimersByTimeAsync(0);

      expect(document.querySelector('[data-webmcp-relay]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('运行时加载或初始化失败时返回 failed，不留下中继脚本', async () => {
    const bridge = createWebMcpRelayBridge({
      loadRuntime: () => Promise.reject(new Error('chunk load failed')),
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await bridge.enable()).toBe('failed');
    expect(document.querySelector('script[data-agent-mcp-relay]')).toBeNull();
    expect(bridge.isEnabled()).toBe(false);
  });

  describe('浏览器自带旧版 WebMCP（实验开关开启、工具参数结构以字符串返回）', () => {
    /** 在 Document.prototype 上装一个模拟的原生实现；legacy 为 true 时 getTools 返回字符串形式的 inputSchema */
    function installFakeNative(legacy: boolean, configurable = true) {
      const registered = new Map<string, { inputSchema: unknown; signal?: AbortSignal }>();
      const native = {
        registerTool: vi.fn(
          (tool: { name: string; inputSchema: unknown }, options?: { signal?: AbortSignal }) => {
            registered.set(tool.name, {
              inputSchema: tool.inputSchema,
              ...(options?.signal ? { signal: options.signal } : {}),
            });
            options?.signal?.addEventListener('abort', () => registered.delete(tool.name));
            return Promise.resolve();
          },
        ),
        getTools: vi.fn(() =>
          Promise.resolve(
            [...registered].map(([name, tool]) => ({
              name,
              inputSchema: legacy ? JSON.stringify(tool.inputSchema) : tool.inputSchema,
            })),
          ),
        ),
      };
      Object.defineProperty(Document.prototype, 'modelContext', {
        configurable,
        enumerable: true,
        get: () => native,
      });
      return { native, registered };
    }

    afterEach(() => {
      const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'modelContext');
      if (descriptor?.configurable)
        delete (Document.prototype as { modelContext?: unknown }).modelContext;
    });

    it('探测到旧版原生接口时在本页移除它，让运行时改用 polyfill，按需挂载照常工作', async () => {
      const { native, registered } = installFakeNative(true);
      const runtime = fakeRuntime();
      runtime.initializeWebModelContext.mockImplementation(() => {
        // 运行时初始化时原生接口必须已经让位，否则 polyfill 不会安装
        expect('modelContext' in document).toBe(false);
      });
      const bridge = createWebMcpRelayBridge({ loadRuntime: () => Promise.resolve(runtime) });

      expect(await bridge.enable()).toBe('enabled');
      expect(native.getTools).toHaveBeenCalled();
      // 探测用的临时工具用完即注销，不留在浏览器里
      expect(registered.size).toBe(0);
      expect(runtime.initializeWebModelContext).toHaveBeenCalledTimes(1);
      expect(document.querySelectorAll('script[data-agent-mcp-relay]')).toHaveLength(0);
      bridge.attachRelay();
      expect(document.querySelectorAll('script[data-agent-mcp-relay]')).toHaveLength(1);
    });

    it('原生接口是新版（参数结构为对象）时保持不动', async () => {
      installFakeNative(false);
      const runtime = fakeRuntime();
      const bridge = createWebMcpRelayBridge({ loadRuntime: () => Promise.resolve(runtime) });

      expect(await bridge.enable()).toBe('enabled');
      expect('modelContext' in document).toBe(true);
    });

    it('旧版原生接口无法移除时不加载运行时，返回 legacy-native 供界面提示', async () => {
      const loadRuntime = vi.fn(() => Promise.resolve(fakeRuntime()));
      const bridge = createWebMcpRelayBridge({
        loadRuntime,
        detectLegacyNative: () => Promise.resolve(true),
        removeLegacyNative: () => false,
      });

      expect(await bridge.enable()).toBe('legacy-native');
      expect(loadRuntime).not.toHaveBeenCalled();
      expect(document.querySelector('script[data-agent-mcp-relay]')).toBeNull();
      expect(bridge.isEnabled()).toBe(false);
    });

    it('只探测一次：关闭后再次开启不重复注册探测工具', async () => {
      const detectLegacyNative = vi.fn(() => Promise.resolve(false));
      const bridge = createWebMcpRelayBridge({
        loadRuntime: () => Promise.resolve(fakeRuntime()),
        detectLegacyNative,
      });
      await bridge.enable();
      bridge.disable();
      await bridge.enable();
      expect(detectLegacyNative).toHaveBeenCalledTimes(1);
    });
  });

  it('public/ 下随应用分发的中继文件与已安装的中继包一致（embed.js 只多第一行的忽略注释）', () => {
    const root = resolve(__dirname, '../..');
    // 从已安装的包里定位浏览器端文件
    const browserDir = resolve(
      dirname(createRequire(import.meta.url).resolve('@mcp-b/webmcp-local-relay')),
      'browser',
    );
    const read = (dir: string, file: string) => readFileSync(resolve(dir, file), 'utf8');
    const vendoredDir = resolve(root, 'public/webmcp-relay');
    const outdated = '与中继包不一致，升级后运行 bun run sync:webmcp-relay';

    // embed.js 由页面以 <script> 注入，没有模块 import 它；第一行告诉质量检查不要把它当成没用到的文件
    expect(read(vendoredDir, 'embed.js'), `embed.js ${outdated}`).toBe(
      RELAY_EMBED_HEADER + read(browserDir, 'embed.js'),
    );
    expect(read(vendoredDir, 'widget.html'), `widget.html ${outdated}`).toBe(
      read(browserDir, 'widget.html'),
    );
    // 中继脚本与页面运行时必须同一主版本
    const major = (name: string) =>
      (
        JSON.parse(readFileSync(resolve(root, 'node_modules', name, 'package.json'), 'utf8')) as {
          version: string;
        }
      ).version.split('.')[0];
    expect(major('@mcp-b/webmcp-local-relay')).toBe(major('@mcp-b/global'));
  });
});
