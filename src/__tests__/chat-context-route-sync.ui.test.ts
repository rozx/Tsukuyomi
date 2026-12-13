import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick, ref, type App } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { createPinia, setActivePinia } from 'pinia';
import { useContextStore } from 'src/stores/context';
import { useChatSessionsStore, type ChatSessionMessage } from 'src/stores/chat-sessions';
import { useAIProcessingStore } from 'src/stores/ai-processing';
import { useMainLayoutShell } from 'src/composables/main-layout/useMainLayoutShell';
import { useChatSession } from 'src/composables/chat/useChatSession';
import { provideBookDetailsPage } from 'src/composables/book-details/useBookDetailsPage';
import { provideBooksPage } from 'src/composables/books-page/useBooksPage';
import { useImportRouteScope } from 'src/composables/import-page/useImportRouteScope';
import { createAppI18n } from 'src/i18n/vue';
import type { Novel } from 'src/models/novel';

const flush = async () => {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
    await nextTick();
  }
};

describe('路由与页面上下文同步 + 助手会话隔离', () => {
  let app: App | undefined;

  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
  });

  afterEach(() => {
    app?.unmount();
    app = undefined;
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('在非书籍页启动时，应清理 localStorage 残留的旧书籍上下文，不把旧书会话带进首页/书库', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);

    // 模拟上次停留在 book-A 后直接关闭/刷新，现在打开书库页
    localStorage.setItem(
      'tsukuyomi-context',
      JSON.stringify({
        currentBookId: 'book-A',
        currentChapterId: 'ch-1',
        hoveredParagraphId: null,
        selectedParagraphId: 'p-1',
      }),
    );

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { render: () => null } },
        { path: '/books', component: { render: () => null } },
        { path: '/books/:id', component: { render: () => null } },
      ],
    });
    await router.push('/books');

    const Shell = defineComponent({
      setup() {
        useMainLayoutShell();
        return () => h(RouterView);
      },
    });
    app = createApp(Shell);
    app.use(pinia).use(router).mount(document.createElement('div'));
    await flush();

    // 模拟 App.vue onMounted 或 useChatSession 调用 contextStore.loadState()
    const context = useContextStore();
    context.loadState();
    await flush();

    expect(context.currentBookId).toBeNull();
    expect(context.currentChapterId).toBeNull();
    expect(context.selectedParagraphId).toBeNull();
  });

  it('从书籍页切到翻译设置 / 检查更新子页时，不应清空书籍上下文也不应丢弃当前书会话', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const aiProcessing = useAIProcessingStore();
    vi.spyOn(aiProcessing, 'stopAllAssistantTasks').mockResolvedValue(undefined);

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        {
          path: '/books/:id/settings/:setting(terms|characters|memory|translation|update)',
          component: defineComponent({
            setup() {
              provideBookDetailsPage();
              return () => null;
            },
          }),
        },
        {
          path: '/books/:id',
          component: defineComponent({
            setup() {
              provideBookDetailsPage();
              return () => null;
            },
          }),
        },
      ],
    });
    await router.push('/books/book-A');

    const messages = ref<ChatSessionMessage[]>([]);
    const Shell = defineComponent({
      setup() {
        useMainLayoutShell();
        useChatSession(messages);
        return () => h(RouterView);
      },
    });
    app = createApp(Shell);
    app.use(pinia).use(router).use(createAppI18n('zh-CN')).mount(document.createElement('div'));
    await flush();

    const chatSessions = useChatSessionsStore();
    const context = useContextStore();
    const sessionAId = chatSessions.currentSessionId!;
    messages.value.push({ id: 'a1', role: 'user', content: '书 A 的问题', timestamp: 1 });
    await flush();

    // 切到翻译设置与检查更新：原来正则漏掉 translation|update 会触发 clearContext 导致会话被冲掉
    await router.replace('/books/book-A/settings/translation');
    await flush();
    expect(context.currentBookId).toBe('book-A');
    expect(chatSessions.currentSessionId).toBe(sessionAId);
    expect(messages.value.map((m) => m.content)).toEqual(['书 A 的问题']);

    await router.replace('/books/book-A/settings/update');
    await flush();
    expect(context.currentBookId).toBe('book-A');
    expect(chatSessions.currentSessionId).toBe(sessionAId);
    expect(messages.value.map((m) => m.content)).toEqual(['书 A 的问题']);
  });

  it('在书库页打开编辑书籍弹窗后关闭，应清理上下文避免残留到书库与其他页面', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/books', component: { render: () => null } }],
    });
    await router.push('/books');

    let booksCtx!: ReturnType<typeof provideBooksPage>;
    const Comp = defineComponent({
      setup() {
        booksCtx = provideBooksPage();
        return () => null;
      },
    });
    app = createApp(Comp);
    app.use(pinia).use(router).use(createAppI18n('zh-CN')).mount(document.createElement('div'));
    await flush();

    const context = useContextStore();
    booksCtx.editBook({ id: 'book-edit', title: '测试书' } as Novel);
    await flush();
    expect(context.currentBookId).toBe('book-edit');

    booksCtx.showEditDialog.value = false;
    await flush();
    expect(context.currentBookId).toBeNull();
  });

  it('端到端切书 / 切页 / 进出导入页卸载重挂后，各书本与非书页会话严格隔离且不丢失', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const aiProcessing = useAIProcessingStore();
    vi.spyOn(aiProcessing, 'stopAllAssistantTasks').mockResolvedValue(undefined);

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { render: () => null } },
        { path: '/books', component: { render: () => null } },
        { path: '/books/:id', component: { render: () => null } },
        {
          path: '/books/:id/settings/:setting(terms|characters|memory|translation|update)',
          component: { render: () => null },
        },
        { path: '/import', component: { render: () => null } },
      ],
    });
    await router.push('/books/book-A');

    let activeMessages = ref<ChatSessionMessage[]>([]);
    const ChatPanel = defineComponent({
      setup() {
        const messages = ref<ChatSessionMessage[]>([]);
        activeMessages = messages;
        useChatSession(messages);
        return () => null;
      },
    });

    const Shell = defineComponent({
      setup() {
        useMainLayoutShell();
        const isImport = useImportRouteScope();
        return () => h('div', [h(RouterView), !isImport.value ? h(ChatPanel) : null]);
      },
    });

    app = createApp(Shell);
    app.use(pinia).use(router).mount(document.createElement('div'));
    await flush();

    const chatSessions = useChatSessionsStore();
    const sessionAId = chatSessions.currentSessionId!;
    activeMessages.value.push({ id: 'a1', role: 'user', content: '书 A 对话', timestamp: 1 });
    await flush();

    // 切到书库页并聊一句
    await router.push('/books');
    await flush();
    const sessionGlobalId = chatSessions.currentSessionId!;
    expect(sessionGlobalId).not.toBe(sessionAId);
    expect(activeMessages.value).toEqual([]);
    activeMessages.value.push({ id: 'g1', role: 'user', content: '书库对话', timestamp: 2 });
    await flush();

    // 切到书 B 并聊一句
    await router.push('/books/book-B');
    await flush();
    const sessionBId = chatSessions.currentSessionId!;
    expect(sessionBId).not.toBe(sessionAId);
    expect(sessionBId).not.toBe(sessionGlobalId);
    expect(activeMessages.value).toEqual([]);
    activeMessages.value.push({ id: 'b1', role: 'user', content: '书 B 对话', timestamp: 3 });
    await flush();

    // 进入导入页（普通聊天面板被卸载），再直接去书 A（聊天面板重新挂载）
    await router.push('/import');
    await flush();
    await router.push('/books/book-A');
    await flush();

    // 重新挂载后必须立即对齐到书 A 的原会话，而不是停留在书 B
    expect(chatSessions.currentSessionId).toBe(sessionAId);
    expect(activeMessages.value.map((m) => m.content)).toEqual(['书 A 对话']);

    // 切回书库页，应恢复书库原会话而不是新建空会话
    await router.push('/books');
    await flush();
    expect(chatSessions.currentSessionId).toBe(sessionGlobalId);
    expect(activeMessages.value.map((m) => m.content)).toEqual(['书库对话']);

    // 切回书 B，应恢复书 B 原会话且未受污染
    await router.push('/books/book-B');
    await flush();
    expect(chatSessions.currentSessionId).toBe(sessionBId);
    expect(activeMessages.value.map((m) => m.content)).toEqual(['书 B 对话']);
  });
});
