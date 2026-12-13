import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, effectScope, nextTick, ref, type App, type Ref } from 'vue';
import { setActivePinia, createPinia } from 'pinia';
import { useChatSessionsStore, type ChatSessionMessage } from 'src/stores/chat-sessions';
import { useContextStore } from 'src/stores/context';
import { useAIProcessingStore } from 'src/stores/ai-processing';
import { useChatSession } from 'src/composables/chat/useChatSession';

/**
 * 反复 flush microtask 队列 + Vue 调度器，
 * 让 watcher 内部 `void createNewSession()` 的 await 链跑完。
 */
const flush = async () => {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
    await nextTick();
  }
};

describe('useChatSession - 切换页面时不应丢失会话与书籍关联', () => {
  let scope: ReturnType<typeof effectScope> | null = null;
  let mountedApp: App | null = null;

  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  afterEach(() => {
    mountedApp?.unmount();
    mountedApp = null;
    scope?.stop();
    scope = null;
    vi.restoreAllMocks();
  });

  const mountChatSession = (
    messages: Ref<ChatSessionMessage[]>,
    onSessionSwitched?: () => void,
  ) => {
    let api!: ReturnType<typeof useChatSession>;
    const Comp = defineComponent({
      setup() {
        api = useChatSession(messages, onSessionSwitched);
        return () => null;
      },
    });
    const host = document.createElement('div');
    mountedApp = createApp(Comp);
    mountedApp.mount(host);
    return api;
  };

  it('离开书页（bookId: A → null）时，原会话的 context.bookId 仍应为 A', async () => {
    const chatSessions = useChatSessionsStore();
    const context = useContextStore();
    const aiProcessing = useAIProcessingStore();
    vi.spyOn(aiProcessing, 'stopAllAssistantTasks').mockResolvedValue(undefined);

    context.setCurrentBook('book-A');
    const sessionAId = chatSessions.createSession({
      bookId: 'book-A',
      chapterId: null,
      paragraphId: null,
    });
    chatSessions.addMessageToCurrentSession({
      id: 'msg-1',
      role: 'user',
      content: '你好',
      timestamp: 1000,
    });

    const messages = ref<ChatSessionMessage[]>([...(chatSessions.currentSession?.messages ?? [])]);

    scope = effectScope();
    scope.run(() => useChatSession(messages));
    await flush();

    // 模拟离开书籍页（useBookDetailsPage 路由 watcher 调 clearContext）
    context.clearContext();
    await flush();

    const sessionA = chatSessions.sessions.find((s) => s.id === sessionAId);
    expect(sessionA?.context.bookId).toBe('book-A');
    expect(sessionA?.messages).toEqual([expect.objectContaining({ id: 'msg-1', content: '你好' })]);
  });

  it('离开后再回到同一书籍页时，应能切回之前的会话而不是新建空会话', async () => {
    const chatSessions = useChatSessionsStore();
    const context = useContextStore();
    const aiProcessing = useAIProcessingStore();
    vi.spyOn(aiProcessing, 'stopAllAssistantTasks').mockResolvedValue(undefined);

    context.setCurrentBook('book-A');
    const sessionAId = chatSessions.createSession({
      bookId: 'book-A',
      chapterId: null,
      paragraphId: null,
    });
    chatSessions.addMessageToCurrentSession({
      id: 'msg-1',
      role: 'user',
      content: '你好',
      timestamp: 1000,
    });

    const messages = ref<ChatSessionMessage[]>([...(chatSessions.currentSession?.messages ?? [])]);

    scope = effectScope();
    scope.run(() => useChatSession(messages));
    await flush();

    context.clearContext();
    await flush();

    context.setCurrentBook('book-A');
    await flush();

    expect(chatSessions.currentSessionId).toBe(sessionAId);
  });
  it('新建会话等待停止助手任务期间的上下文变化，不应把旧会话改挂到新书', async () => {
    const chatSessions = useChatSessionsStore();
    const context = useContextStore();
    const aiProcessing = useAIProcessingStore();
    let releaseStop: () => void = () => {};
    vi.spyOn(aiProcessing, 'stopAllAssistantTasks').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseStop = resolve;
        }),
    );

    context.setCurrentBook('book-A');
    const sessionAId = chatSessions.createSession({
      bookId: 'book-A',
      chapterId: null,
      paragraphId: null,
    });
    chatSessions.addMessageToCurrentSession({
      id: 'msg-1',
      role: 'user',
      content: '你好',
      timestamp: 1000,
    });

    const messages = ref<ChatSessionMessage[]>([...(chatSessions.currentSession?.messages ?? [])]);

    scope = effectScope();
    scope.run(() => useChatSession(messages));
    await flush();

    // 切到没有会话的书 B：createNewSession 卡在 stopAllAssistantTasks
    context.setCurrentBook('book-B');
    await nextTick();
    // 新书页加载出章节、选中段落（同一本书，走“书籍未变”分支）
    context.setCurrentChapter('ch-1');
    await nextTick();
    context.setSelectedParagraph('p-1');
    await nextTick();

    releaseStop();
    await flush();

    const sessionA = chatSessions.sessions.find((s) => s.id === sessionAId);
    expect(sessionA?.context.bookId).toBe('book-A');
    expect(sessionA?.messages).toEqual([expect.objectContaining({ id: 'msg-1', content: '你好' })]);
    expect(chatSessions.currentSession?.context).toEqual({
      bookId: 'book-B',
      chapterId: 'ch-1',
      paragraphId: 'p-1',
    });

    // 回到书 A 应切回原会话
    context.setCurrentBook('book-A');
    await flush();
    expect(chatSessions.currentSessionId).toBe(sessionAId);
  });

  it('悬停段落不应触发会话上下文写入', async () => {
    const chatSessions = useChatSessionsStore();
    const context = useContextStore();
    const aiProcessing = useAIProcessingStore();
    vi.spyOn(aiProcessing, 'stopAllAssistantTasks').mockResolvedValue(undefined);

    context.setCurrentBook('book-A');
    chatSessions.createSession({ bookId: 'book-A', chapterId: null, paragraphId: null });

    const messages = ref<ChatSessionMessage[]>([]);
    scope = effectScope();
    scope.run(() => useChatSession(messages));
    await flush();

    const updateSpy = vi.spyOn(chatSessions, 'updateCurrentSessionContext');
    context.setHoveredParagraph('p-1');
    await flush();
    context.setHoveredParagraph('p-2');
    await flush();

    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('挂载助手面板时若持久化的当前会话属于书 A 但当前已在书 B，应立即切换到书 B 的会话而不污染书 A', async () => {
    const chatSessions = useChatSessionsStore();
    const context = useContextStore();
    const aiProcessing = useAIProcessingStore();
    vi.spyOn(aiProcessing, 'stopAllAssistantTasks').mockResolvedValue(undefined);

    const sessionAId = chatSessions.createSession({
      bookId: 'book-A',
      chapterId: null,
      paragraphId: null,
    });
    chatSessions.updateSessionMessages(sessionAId, [
      { id: 'a1', role: 'user', content: '书 A 的聊天', timestamp: 1000 },
    ]);
    const sessionBId = chatSessions.createSession({
      bookId: 'book-B',
      chapterId: null,
      paragraphId: null,
    });
    chatSessions.updateSessionMessages(sessionBId, [
      { id: 'b1', role: 'user', content: '书 B 的聊天', timestamp: 2000 },
    ]);
    // 模拟上次停留在书 A（localStorage 记住 currentSessionId = sessionAId）
    chatSessions.switchToSession(sessionAId);
    chatSessions.isLoaded = false;

    // 但此时用户已经在书 B 页面才打开助手面板
    context.setCurrentBook('book-B');

    const messages = ref<ChatSessionMessage[]>([]);
    mountChatSession(messages);
    await flush();

    expect(chatSessions.currentSessionId).toBe(sessionBId);
    expect(messages.value.map((m) => m.content)).toEqual(['书 B 的聊天']);
  });

  it('挂载助手面板时若当前处于非书页（bookId: null）但持久化的会话属于书 A，应切到非书页会话而不是加载书 A', async () => {
    const chatSessions = useChatSessionsStore();
    const context = useContextStore();
    const aiProcessing = useAIProcessingStore();
    vi.spyOn(aiProcessing, 'stopAllAssistantTasks').mockResolvedValue(undefined);

    const sessionAId = chatSessions.createSession({
      bookId: 'book-A',
      chapterId: null,
      paragraphId: null,
    });
    chatSessions.updateSessionMessages(sessionAId, [
      { id: 'a1', role: 'user', content: '书 A 聊天', timestamp: 1000 },
    ]);
    chatSessions.isLoaded = false;

    context.clearContext();

    const messages = ref<ChatSessionMessage[]>([]);
    mountChatSession(messages);
    await flush();

    expect(chatSessions.currentSessionId).not.toBe(sessionAId);
    expect(chatSessions.currentSession?.context.bookId).toBeNull();
    expect(messages.value).toEqual([]);
  });

  it('离开书籍页回到非书籍页时，应复用已有的非书籍页会话而不是每次新建空会话', async () => {
    const chatSessions = useChatSessionsStore();
    const context = useContextStore();
    const aiProcessing = useAIProcessingStore();
    vi.spyOn(aiProcessing, 'stopAllAssistantTasks').mockResolvedValue(undefined);

    const globalId = chatSessions.createSession({
      bookId: null,
      chapterId: null,
      paragraphId: null,
    });
    chatSessions.updateSessionMessages(globalId, [
      { id: 'g1', role: 'user', content: '首页历史对话', timestamp: 1000 },
    ]);
    const sessionAId = chatSessions.createSession({
      bookId: 'book-A',
      chapterId: null,
      paragraphId: null,
    });
    chatSessions.updateSessionMessages(sessionAId, [
      { id: 'a1', role: 'user', content: '书 A 对话', timestamp: 2000 },
    ]);

    context.setCurrentBook('book-A');
    const messages = ref<ChatSessionMessage[]>([...(chatSessions.currentSession?.messages ?? [])]);
    mountChatSession(messages);
    await flush();

    const beforeCount = chatSessions.sessions.length;
    context.clearContext();
    await flush();

    expect(chatSessions.currentSessionId).toBe(globalId);
    expect(messages.value.map((m) => m.content)).toEqual(['首页历史对话']);
    expect(chatSessions.sessions.length).toBe(beforeCount);
  });

  it('快速连续切书（A → 无会话书 B → 回到书 A）时，B 挂起的异步建会话不得覆盖书 A 原会话', async () => {
    const chatSessions = useChatSessionsStore();
    const context = useContextStore();
    const aiProcessing = useAIProcessingStore();
    const pendingStops: Array<() => void> = [];
    vi.spyOn(aiProcessing, 'stopAllAssistantTasks').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          pendingStops.push(resolve);
        }),
    );

    context.setCurrentBook('book-A');
    const sessionAId = chatSessions.createSession({
      bookId: 'book-A',
      chapterId: null,
      paragraphId: null,
    });
    chatSessions.updateSessionMessages(sessionAId, [
      { id: 'a1', role: 'user', content: '书 A 重要对话', timestamp: 1000 },
    ]);

    const messages = ref<ChatSessionMessage[]>([...(chatSessions.currentSession?.messages ?? [])]);
    mountChatSession(messages);
    await flush();

    // 切到没有会话的书 B：异步 createNewSession 卡在 stopAllAssistantTasks
    context.setCurrentBook('book-B');
    await nextTick();
    // 还没等 B 建好，立刻切回书 A
    context.setCurrentBook('book-A');
    await nextTick();

    // 此时旧的 stopAllAssistantTasks 才完成
    for (const release of pendingStops) release();
    await flush();

    // 必须仍停留在书 A 原会话，不能被新建的空会话顶掉
    expect(chatSessions.currentSessionId).toBe(sessionAId);
    expect(messages.value.map((m) => m.content)).toEqual(['书 A 重要对话']);
    expect(chatSessions.sessions.filter((s) => s.context.bookId === 'book-A').length).toBe(1);
  });

  it('同 tick 内修改 A 的消息并切到 B 时，A 的改动只能写回 A，不得覆盖 B 的消息', async () => {
    const chatSessions = useChatSessionsStore();
    const context = useContextStore();
    const aiProcessing = useAIProcessingStore();
    vi.spyOn(aiProcessing, 'stopAllAssistantTasks').mockResolvedValue(undefined);

    const sessionAId = chatSessions.createSession({
      bookId: 'book-A',
      chapterId: null,
      paragraphId: null,
    });
    chatSessions.updateSessionMessages(sessionAId, [
      { id: 'a1', role: 'user', content: 'A 原消息', timestamp: 1000 },
    ]);
    const sessionBId = chatSessions.createSession({
      bookId: 'book-B',
      chapterId: null,
      paragraphId: null,
    });
    chatSessions.updateSessionMessages(sessionBId, [
      { id: 'b1', role: 'user', content: 'B 原消息', timestamp: 2000 },
    ]);
    chatSessions.switchToSession(sessionAId);
    context.setCurrentBook('book-A');

    const messages = ref<ChatSessionMessage[]>([]);
    mountChatSession(messages);
    await flush();

    // 同一个 tick 内：先修改 A 的 messages.value，再直接切到会话 B
    messages.value.push({
      id: 'a2',
      role: 'assistant',
      content: 'A 刚追加的回复',
      timestamp: 3000,
    });
    chatSessions.switchToSession(sessionBId);
    await flush();

    const sessionA = chatSessions.sessions.find((s) => s.id === sessionAId);
    const sessionB = chatSessions.sessions.find((s) => s.id === sessionBId);
    expect(sessionA?.messages.map((m) => m.content)).toEqual(['A 原消息', 'A 刚追加的回复']);
    expect(sessionB?.messages.map((m) => m.content)).toEqual(['B 原消息']);
    expect(messages.value.map((m) => m.content)).toEqual(['B 原消息']);
  });

  it('切换到已有会话的书 B 时，也必须停止书 A 正在运行的助手任务', async () => {
    const chatSessions = useChatSessionsStore();
    const context = useContextStore();
    const aiProcessing = useAIProcessingStore();
    const stopSpy = vi.spyOn(aiProcessing, 'stopAllAssistantTasks').mockResolvedValue(undefined);

    const sessionAId = chatSessions.createSession({
      bookId: 'book-A',
      chapterId: null,
      paragraphId: null,
    });
    const sessionBId = chatSessions.createSession({
      bookId: 'book-B',
      chapterId: null,
      paragraphId: null,
    });
    chatSessions.switchToSession(sessionAId);
    context.setCurrentBook('book-A');

    const messages = ref<ChatSessionMessage[]>([]);
    mountChatSession(messages);
    await flush();
    stopSpy.mockClear();

    context.setCurrentBook('book-B');
    await flush();

    expect(chatSessions.currentSessionId).toBe(sessionBId);
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });

  it('切回某本书时若同时存在真实历史会话与更新的空白会话，应优先恢复有内容的历史会话', async () => {
    const chatSessions = useChatSessionsStore();
    const context = useContextStore();
    const aiProcessing = useAIProcessingStore();
    vi.spyOn(aiProcessing, 'stopAllAssistantTasks').mockResolvedValue(undefined);

    const realSessionAId = chatSessions.createSession({
      bookId: 'book-A',
      chapterId: null,
      paragraphId: null,
    });
    chatSessions.updateSessionMessages(realSessionAId, [
      { id: 'a1', role: 'user', content: '书 A 真实记录', timestamp: 1000 },
    ]);
    chatSessions.sessions.find((s) => s.id === realSessionAId)!.updatedAt = 1000;

    // 同一本书还有一个更新的空白会话
    const emptySessionAId = chatSessions.createSession({
      bookId: 'book-A',
      chapterId: null,
      paragraphId: null,
    });
    chatSessions.sessions.find((s) => s.id === emptySessionAId)!.updatedAt = 5000;

    const sessionBId = chatSessions.createSession({
      bookId: 'book-B',
      chapterId: null,
      paragraphId: null,
    });
    chatSessions.switchToSession(sessionBId);
    context.setCurrentBook('book-B');

    const messages = ref<ChatSessionMessage[]>([]);
    mountChatSession(messages);
    await flush();

    context.setCurrentBook('book-A');
    await flush();

    expect(chatSessions.currentSessionId).toBe(realSessionAId);
    expect(messages.value.map((m) => m.content)).toEqual(['书 A 真实记录']);
  });

  it('节流窗口内切换会话并写入新会话时，不得丢弃旧会话尚未落盘的 trailing 消息', async () => {
    vi.useFakeTimers();
    try {
      const chatSessions = useChatSessionsStore();
      const context = useContextStore();
      const aiProcessing = useAIProcessingStore();
      vi.spyOn(aiProcessing, 'stopAllAssistantTasks').mockResolvedValue(undefined);

      const sessionAId = chatSessions.createSession({
        bookId: 'book-A',
        chapterId: null,
        paragraphId: null,
      });
      const sessionBId = chatSessions.createSession({
        bookId: 'book-B',
        chapterId: null,
        paragraphId: null,
      });
      chatSessions.switchToSession(sessionAId);
      context.setCurrentBook('book-A');

      const messages = ref<ChatSessionMessage[]>([]);
      mountChatSession(messages);
      await flush();

      // 第一次写入占用立即窗口
      messages.value.push({ id: 'a1', role: 'user', content: 'A 第一条', timestamp: 1 });
      await nextTick();
      // 第二次写入进入 200ms trailing 窗口
      messages.value.push({ id: 'a2', role: 'assistant', content: 'A 尾部消息', timestamp: 2 });
      await nextTick();

      // 200ms 内立刻切到 B 并向 B 写入新消息
      context.setCurrentBook('book-B');
      await flush();
      expect(chatSessions.currentSessionId).toBe(sessionBId);
      messages.value.push({ id: 'b1', role: 'user', content: 'B 第一条', timestamp: 3 });
      await nextTick();

      vi.advanceTimersByTime(300);
      await flush();

      const sessionA = chatSessions.sessions.find((s) => s.id === sessionAId);
      const sessionB = chatSessions.sessions.find((s) => s.id === sessionBId);
      expect(sessionA?.messages.map((m) => m.content)).toEqual(['A 第一条', 'A 尾部消息']);
      expect(sessionB?.messages.map((m) => m.content)).toEqual(['B 第一条']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('节流窗口内卸载聊天面板（如进入导入页）前，应把挂起的尾部消息落盘到原会话', async () => {
    vi.useFakeTimers();
    try {
      const chatSessions = useChatSessionsStore();
      const context = useContextStore();
      const aiProcessing = useAIProcessingStore();
      vi.spyOn(aiProcessing, 'stopAllAssistantTasks').mockResolvedValue(undefined);

      const sessionAId = chatSessions.createSession({
        bookId: 'book-A',
        chapterId: null,
        paragraphId: null,
      });
      context.setCurrentBook('book-A');

      const messages = ref<ChatSessionMessage[]>([]);
      mountChatSession(messages);
      await flush();

      messages.value.push({ id: 'a1', role: 'user', content: '第一条', timestamp: 1 });
      await nextTick();
      messages.value.push({ id: 'a2', role: 'assistant', content: '卸载前尾部消息', timestamp: 2 });
      await nextTick();

      // 200ms 节流尚未到期即卸载面板
      mountedApp?.unmount();
      mountedApp = null;

      const sessionA = chatSessions.sessions.find((s) => s.id === sessionAId);
      expect(sessionA?.messages.map((m) => m.content)).toEqual(['第一条', '卸载前尾部消息']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ensureSessionMatchesContext 同步对齐会话时应立即触发 onSessionSwitched，不延迟到 nextTick', async () => {
    const chatSessions = useChatSessionsStore();
    const context = useContextStore();
    const aiProcessing = useAIProcessingStore();
    vi.spyOn(aiProcessing, 'stopAllAssistantTasks').mockResolvedValue(undefined);

    const sessionAId = chatSessions.createSession({
      bookId: 'book-A',
      chapterId: null,
      paragraphId: null,
    });
    const sessionBId = chatSessions.createSession({
      bookId: 'book-B',
      chapterId: null,
      paragraphId: null,
    });
    chatSessions.updateSessionMessages(sessionBId, [
      { id: 'b1', role: 'user', content: '书 B 原消息', timestamp: 1 },
    ]);
    chatSessions.switchToSession(sessionAId);
    context.setCurrentBook('book-B');

    const messages = ref<ChatSessionMessage[]>([]);
    const switchedSpy = vi.fn();
    scope = effectScope();
    const api = scope.run(() => useChatSession(messages, switchedSpy))!;

    api.ensureSessionMatchesContext();

    // 同步阶段即完成会话对齐与回调通知，避免随后立即发起的 sendMessage 状态被 nextTick 误重置
    expect(chatSessions.currentSessionId).toBe(sessionBId);
    expect(messages.value.map((m) => m.content)).toEqual(['书 B 原消息']);
    expect(switchedSpy).toHaveBeenCalledTimes(1);

    await flush();
    expect(switchedSpy).toHaveBeenCalledTimes(1);
  });
});
