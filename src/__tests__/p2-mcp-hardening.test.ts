import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick } from 'vue';
import { ALL_AGENT_MCP_TOOLS } from 'src/services/agent-mcp';
import { createAgentMcpKernel } from 'src/services/agent-mcp/kernel';
import { normalizeAgentMcpSettings } from 'src/utils/agent-mcp-settings';
import { createRelayLinkMonitor } from 'src/services/agent-mcp/relay-monitor';
import {
  checkRelayLink,
  probeRelay,
  relayEndpointStorageKey,
} from 'src/services/agent-mcp/relay-link';
import { useBooksStore } from 'src/stores/books';
import { useContextStore } from 'src/stores/context';
import { useSettingsStore } from 'src/stores/settings';
import {
  injectAgentMcpPage,
  provideAgentMcpPage,
  type AgentMcpPageContext,
} from 'src/composables/agent-mcp-page/useAgentMcpPage';
import { startAgentMcpRuntime } from 'src/services/agent-mcp/runtime';
import { useAgentMcpStore } from 'src/stores/agent-mcp';

const { toastAdd, platformState } = vi.hoisted(() => ({
  toastAdd: vi.fn(),
  platformState: { isElectron: true },
}));
vi.mock('src/composables/useToastHistory', () => ({
  useToastWithHistory: () => ({ add: toastAdd }),
}));
vi.mock('src/utils/platform', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    isElectron: () => platformState.isElectron,
  };
});

describe('Step 6 MCP 安全、并发锁与稳定性回归测试', () => {
  beforeEach(async () => {
    toastAdd.mockClear();
    platformState.isElectron = true;
    await useSettingsStore().loadSettings();
    await useBooksStore().loadBooks();
    useAgentMcpStore().clearActivities();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('会写回整书结构的 MCP 工具全部启用 serializeWritesPerBook', () => {
    const requiredSerialized = [
      'add_chapters',
      'update_book',
      'move_chapters',
      'replace_in_translations',
      'apply_book_updates',
      'upsert_terms',
      'upsert_characters',
      'delete_terms',
      'delete_characters',
      'update_special_instructions',
    ];
    for (const name of requiredSerialized) {
      const spec = ALL_AGENT_MCP_TOOLS.find((tool) => tool.name === name);
      expect(spec, `tool ${name} should exist`).toBeDefined();
      expect(spec?.serializeWritesPerBook, `tool ${name} must serializeWritesPerBook`).toBe(true);
    }
  });

  it('get_app_context 在敏感页面 (/mcp, /settings, /ai) 下隐藏划选文本 selected_text', async () => {
    let currentPath = '/mcp';
    const kernel = createAgentMcpKernel({
      tools: ALL_AGENT_MCP_TOOLS,
      getCurrentPath: () => currentPath,
    });
    vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => 'sk-secret-api-key-123456',
    } as Selection);

    for (const sensitivePath of ['/mcp', '/settings', '/ai']) {
      currentPath = sensitivePath;
      const res = await kernel.callTool('get_app_context', {}, { channel: 'desktop-mcp' });
      expect(res.isError).toBe(false);
      expect((res.data as { selected_text: string | null }).selected_text).toBeNull();
    }

    currentPath = '/books/book-1';
    const normalRes = await kernel.callTool('get_app_context', {}, { channel: 'desktop-mcp' });
    expect(normalRes.isError).toBe(false);
    expect((normalRes.data as { selected_text: string | null }).selected_text).toBe(
      'sk-secret-api-key-123456',
    );
  });

  it('upsert_memory 在指定不存在的 memory_id 时返回结构化 MEMORY_NOT_FOUND 错误', async () => {
    const booksStore = useBooksStore();
    await booksStore.addBook({
      id: 'book-mem-1',
      title: '测试书',
      volumes: [],
      terminologies: [],
      characterSettings: [],
      createdAt: new Date(),
      lastEdited: new Date(),
    });
    useContextStore().setCurrentBook('book-mem-1');
    await useSettingsStore().updateAgentMcpSettings({ permissionMode: 'translate_and_edit' });

    const kernel = createAgentMcpKernel({ tools: ALL_AGENT_MCP_TOOLS });
    const res = await kernel.callTool(
      'upsert_memory',
      {
        book_id: 'book-mem-1',
        memory_id: 'nonexistent-mem-id',
        summary: '摘要',
        content: '正文',
      },
      { channel: 'desktop-mcp' },
    );
    expect(res.isError).toBe(true);
    expect(res.errorCode).toBe('MEMORY_NOT_FOUND');
  });

  it('normalizeAgentMcpSettings 清洗 desktopAuthToken 中的 shell 与控制字符', () => {
    const normalized = normalizeAgentMcpSettings({
      desktopAuthToken: '  abc"$(rm -rf /)`\r\n;def_123-456.789  ',
    });
    expect(normalized.desktopAuthToken).toBe('abcrm-rfdef_123-456.789');
    expect(normalized.desktopAuthToken).not.toMatch(/["'`$\s;\r\n]/);
  });

  it('createRelayLinkMonitor stop() 分别调用 clearTimeout 与 clearInterval', () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const monitor = createRelayLinkMonitor({
      origin: 'http://localhost:9000',
      storage: { getItem: () => null },
      wake: () => undefined,
      check: () => Promise.resolve({ state: 'not-found', port: null }),
    });
    monitor.start();
    monitor.stop();
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
  });

  it('probeRelay 与 checkRelayLink 支持 IPv6 loopback (::1)', async () => {
    const urls: string[] = [];
    const fakeCreateSocket = (url: string) => {
      urls.push(url);
      const listeners = new Map<string, Array<(e: { data?: unknown }) => void>>();
      queueMicrotask(() => {
        for (const fn of listeners.get('message') ?? []) {
          fn({ data: JSON.stringify({ type: 'server-hello', service: 'webmcp-local-relay' }) });
        }
      });
      return {
        addEventListener: (type: string, fn: (e: { data?: unknown }) => void) => {
          listeners.set(type, [...(listeners.get(type) ?? []), fn]);
        },
        close: () => undefined,
      };
    };

    const ok = await probeRelay(9333, { host: '::1', createSocket: fakeCreateSocket });
    expect(ok).toBe(true);
    expect(urls).toEqual(['ws://[::1]:9333']);

    const probeSpy = vi.fn((_port: number, _host?: string) => Promise.resolve(true));
    const origin = 'http://localhost:9000';
    const status = await checkRelayLink({
      origin,
      storage: {
        getItem: (key) =>
          key === relayEndpointStorageKey(origin)
            ? JSON.stringify({ host: '::1', port: 9345 })
            : null,
      },
      probe: probeSpy,
    });
    expect(status).toEqual({ state: 'connected', port: 9345 });
    expect(probeSpy).toHaveBeenCalledWith(9345, '::1');
  });

  it('useAgentMcpPage 默认掩码预览片段、复制指南前自动补齐令牌，且串行化桌面服启停', async () => {
    const settings = useSettingsStore();
    await settings.setUiLocale('zh-CN');
    // 清空令牌以测试复制指南前自动生成
    await settings.updateAgentMcpSettings({ desktopAuthToken: '' });

    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    let resolveStart!: (status: { state: 'running'; port: number; error: null }) => void;
    let notifyStartBegin!: () => void;
    const startBegan = new Promise<void>((resolve) => {
      notifyStartBegin = resolve;
    });
    const callOrder: string[] = [];
    const runtime = await startAgentMcpRuntime({
      isElectronEnv: true,
      desktopApi: {
        start: vi.fn(
          () =>
            new Promise<{ state: 'running'; port: number; error: null }>((resolve) => {
              callOrder.push('start:begin');
              notifyStartBegin();
              resolveStart = (st) => {
                callOrder.push('start:end');
                resolve(st);
              };
            }),
        ),
        stop: vi.fn(() => {
          callOrder.push('stop');
          return Promise.resolve({ state: 'stopped' as const, port: null, error: null });
        }),
        updateConfig: vi.fn(() =>
          Promise.resolve({ state: 'running' as const, port: 48321, error: null }),
        ),
        getStatus: vi.fn(() =>
          Promise.resolve({ state: 'stopped' as const, port: null, error: null }),
        ),
        onStatus: vi.fn(() => () => undefined),
        onRequest: vi.fn(() => () => undefined),
        sendResponse: vi.fn(),
        notifyReady: vi.fn(),
      },
      onDesktopStatusChange: (s) => useAgentMcpStore().setDesktopServerStatus(s),
    });

    let captured!: AgentMcpPageContext;
    const App = defineComponent({
      setup() {
        provideAgentMcpPage();
        return () =>
          h(
            defineComponent({
              setup() {
                captured = injectAgentMcpPage();
                return () => h('div');
              },
            }),
          );
      },
    });
    const el = document.createElement('div');
    const app = createApp(App);
    app.mount(el);

    // 即使在令牌尚未持久化完时点复制指南，也必须先生成令牌再复制，不出现占位符
    await settings.updateAgentMcpSettings({ desktopAuthToken: '' });
    await captured.copyQuickStartGuide();
    const copiedGuide = writeText.mock.calls.at(-1)?.[0] ?? '';
    expect(copiedGuide).not.toContain('<YOUR_TOKEN>');
    const realToken = settings.agentMcp.desktopAuthToken;
    expect(realToken.length).toBeGreaterThan(16);
    expect(copiedGuide).toContain(realToken);

    // 预览区默认隐藏明文令牌，切换 tokenRevealed 后显示明文
    expect(captured.tokenRevealed.value).toBe(false);
    expect(captured.maskedQuickStartGuide.value).not.toContain(realToken);
    expect(captured.maskedActiveSnippet.value).not.toContain(realToken);
    captured.tokenRevealed.value = true;
    await nextTick();
    expect(captured.maskedQuickStartGuide.value).toContain(realToken);
    expect(captured.maskedActiveSnippet.value).toContain(realToken);

    // 快速连续开关桌面服务：stop 必须排在 start 完成之后，最终保持关闭
    const t1 = captured.toggleDesktopServer(true);
    const t2 = captured.toggleDesktopServer(false);
    await startBegan;
    expect(callOrder).toEqual(['start:begin']);
    resolveStart({ state: 'running', port: 48321, error: null });
    await Promise.all([t1, t2]);
    expect(callOrder).toEqual(['start:begin', 'start:end', 'stop']);
    expect(settings.agentMcp.desktopServerEnabled).toBe(false);

    app.unmount();
    runtime.dispose();
  });
});
