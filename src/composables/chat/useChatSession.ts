import { watch, onMounted, onUnmounted, nextTick, type Ref } from 'vue';
import {
  useChatSessionsStore,
  isEmptyChatSession,
  cloneChatSessionMessages,
  type ChatSessionMessage,
} from 'src/stores/chat-sessions';
import { useContextStore } from 'src/stores/context';
import { useAIProcessingStore } from 'src/stores/ai-processing';

const MESSAGE_SYNC_THROTTLE_MS = 200;

function areMessagesEqual(a: ChatSessionMessage[], b: ChatSessionMessage[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ma = a[i]!;
    const mb = b[i]!;
    if (
      ma.id !== mb.id ||
      ma.role !== mb.role ||
      ma.content !== mb.content ||
      ma.timestamp !== mb.timestamp ||
      ma.thinkingProcess !== mb.thinkingProcess ||
      (ma.actions?.length ?? 0) !== (mb.actions?.length ?? 0)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 聊天会话管理逻辑
 * @param messages 消息列表 Ref (外部传入)
 * @param onSessionSwitched 会话切换时的回调
 */
export function useChatSession(
  messages: Ref<ChatSessionMessage[]>,
  onSessionSwitched?: () => void,
) {
  const chatSessionsStore = useChatSessionsStore();
  const contextStore = useContextStore();
  const aiProcessingStore = useAIProcessingStore();

  // 提前从 localStorage hydrate context（loadState 内部有 isLoaded 幂等守卫）。
  // 否则 App.vue 的 onMounted 会在子组件 onMounted 之后才调用 loadState，
  // 导致下面的 context watcher 把 null→bookId 的初始化误当成用户切换书籍。
  contextStore.loadState();

  // messages.value 实际所属的会话 ID：messages watcher 只向它写回，
  // 避免同 tick 切换会话时按实时 currentSessionId 把旧会话内容覆写进新会话。
  let loadedSessionId: string | null = chatSessionsStore.currentSessionId;
  // 标记当前 messages.value 是否已经代表 loadedSessionId 的本地视图，
  // 防止面板刚挂载（messages 尚为空数组）但 store 已有旧书消息时把旧书消息误覆盖为空。
  let hasLocalMessagesLoaded = false;
  // 可重入的 store→UI 同步深度计数，避免并发 reloadMessages 过早复位布尔标志
  let storeSyncDepth = 0;
  // 异步切换代次令牌：切书/新建会话 await 期间若有新切换到来，旧异步流程直接作废
  let transitionToken = 0;

  // 带会话绑定的节流落盘：切换会话或卸载前会先将旧会话挂起的尾部消息落盘，
  // 不会因新会话写入取消旧会话的 trailing 定时器。
  let lastSyncAt = 0;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingSync: { sessionId: string; messages: ChatSessionMessage[] } | null = null;

  const flushPendingSync = () => {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    if (!pendingSync) return;
    const { sessionId, messages: snapshot } = pendingSync;
    pendingSync = null;
    lastSyncAt = Date.now();
    chatSessionsStore.updateSessionMessages(sessionId, snapshot);
  };

  const discardPendingSyncFor = (sessionId: string | null) => {
    if (!sessionId || pendingSync?.sessionId !== sessionId) return;
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    pendingSync = null;
  };

  const scheduleMessageSync = (sessionId: string, nextMessages: ChatSessionMessage[]) => {
    const snapshot = cloneChatSessionMessages(nextMessages);
    if (pendingSync && pendingSync.sessionId !== sessionId) {
      flushPendingSync();
    }

    const now = Date.now();
    const elapsed = now - lastSyncAt;
    if (elapsed >= MESSAGE_SYNC_THROTTLE_MS) {
      if (pendingTimer !== null) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      pendingSync = null;
      lastSyncAt = now;
      chatSessionsStore.updateSessionMessages(sessionId, snapshot);
      return;
    }

    pendingSync = { sessionId, messages: snapshot };
    if (pendingTimer === null) {
      pendingTimer = setTimeout(() => {
        flushPendingSync();
      }, MESSAGE_SYNC_THROTTLE_MS - elapsed);
    }
  };

  // 将尚未进入节流队列的本地修改（例如同 tick 先 push 消息再切会话）写回原会话
  const commitLoadedSessionMessagesIfDirty = (nextSessionId: string | null) => {
    const prevSessionId = loadedSessionId;
    if (!hasLocalMessagesLoaded || !prevSessionId || storeSyncDepth > 0) return;
    if (prevSessionId === nextSessionId) return;

    const prevSession = chatSessionsStore.sessions.find((s) => s.id === prevSessionId);
    if (!prevSession) {
      discardPendingSyncFor(prevSessionId);
      return;
    }
    if (!areMessagesEqual(prevSession.messages, messages.value)) {
      discardPendingSyncFor(prevSessionId);
      lastSyncAt = Date.now();
      chatSessionsStore.updateSessionMessages(
        prevSessionId,
        cloneChatSessionMessages(messages.value),
      );
    }
  };

  const stopAssistantTasksSafely = async () => {
    try {
      await aiProcessingStore.stopAllAssistantTasks();
    } catch (error) {
      console.error('Failed to stop assistant tasks:', error);
    }
  };

  // 重新加载消息（从 Store）
  const reloadMessages = async () => {
    const session = chatSessionsStore.currentSession;
    const nextSessionId = session?.id ?? null;
    commitLoadedSessionMessagesIfDirty(nextSessionId);
    flushPendingSync();

    storeSyncDepth += 1;
    loadedSessionId = nextSessionId;
    hasLocalMessagesLoaded = true;
    messages.value = session ? cloneChatSessionMessages(session.messages) : [];
    try {
      await nextTick();
    } finally {
      storeSyncDepth = Math.max(0, storeSyncDepth - 1);
    }
  };

  // 加载当前会话的消息（并触发切换回调）
  const loadCurrentSession = async () => {
    const reloadPromise = reloadMessages();

    // messages.value 已在 reloadMessages 同步阶段更新完成；立即执行切换回调，
    // 防止 ensureSessionMatchesContext 后立刻 sendMessage 时，nextTick 才触发的回调清掉新发送状态。
    if (onSessionSwitched) {
      onSessionSwitched();
    }

    await reloadPromise;
  };

  const refreshCurrentSessionContext = () => {
    const context = contextStore.getContext;
    chatSessionsStore.updateCurrentSessionContext({
      bookId: context.currentBookId,
      chapterId: context.currentChapterId,
      paragraphId: context.selectedParagraphId,
    });
  };

  // 切换到指定会话（会话列表或内部切换共用）
  const switchToSession = (sessionId: string) => {
    transitionToken += 1;
    void stopAssistantTasksSafely();
    if (chatSessionsStore.currentSessionId !== sessionId) {
      chatSessionsStore.switchToSession(sessionId);
    }
    void loadCurrentSession();
  };

  // 将当前会话与目标 bookId（含 null 非书页）对齐：有现成会话则复用，否则新建
  const syncSessionToBook = async (targetBookId: string | null) => {
    const token = ++transitionToken;
    const existingSession = chatSessionsStore.findLatestSessionForBook(targetBookId);
    if (existingSession) {
      // 切到已有会话前同样停止旧会话的助手任务，避免旧响应继续写入新会话
      void stopAssistantTasksSafely();
      if (chatSessionsStore.currentSessionId !== existingSession.id) {
        chatSessionsStore.switchToSession(existingSession.id);
      }
      refreshCurrentSessionContext();
      await loadCurrentSession();
      return;
    }

    // 切走前先把旧会话挂起的消息刷盘，再等待停止旧助手任务
    commitLoadedSessionMessagesIfDirty(null);
    flushPendingSync();
    await stopAssistantTasksSafely();
    if (token !== transitionToken || contextStore.currentBookId !== targetBookId) {
      return;
    }

    const existingAfterStop = chatSessionsStore.findLatestSessionForBook(targetBookId);
    if (existingAfterStop) {
      if (chatSessionsStore.currentSessionId !== existingAfterStop.id) {
        chatSessionsStore.switchToSession(existingAfterStop.id);
      }
      refreshCurrentSessionContext();
      await loadCurrentSession();
      return;
    }

    const latestContext = contextStore.getContext;
    chatSessionsStore.createSession({
      bookId: latestContext.currentBookId,
      chapterId: latestContext.currentChapterId,
      paragraphId: latestContext.selectedParagraphId,
    });
    await loadCurrentSession();
  };

  // 发送前同步兜底：确保当前会话已与当前书籍一致，杜绝跨书发送污染
  const ensureSessionMatchesContext = () => {
    const targetBookId = contextStore.currentBookId;
    const current = chatSessionsStore.currentSession;
    if (current && current.context.bookId === targetBookId) {
      if (!hasLocalMessagesLoaded || loadedSessionId !== current.id) {
        void loadCurrentSession();
      }
      return;
    }

    transitionToken += 1;
    const existing = chatSessionsStore.findLatestSessionForBook(targetBookId);
    if (existing) {
      chatSessionsStore.switchToSession(existing.id);
      refreshCurrentSessionContext();
    } else {
      const latestContext = contextStore.getContext;
      chatSessionsStore.createSession({
        bookId: latestContext.currentBookId,
        chapterId: latestContext.currentChapterId,
        paragraphId: latestContext.selectedParagraphId,
      });
    }
    void loadCurrentSession();
  };

  // 创建新会话
  const createNewSession = async () => {
    const token = ++transitionToken;
    const bookIdAtStart = contextStore.currentBookId;
    commitLoadedSessionMessagesIfDirty(null);
    flushPendingSync();

    await stopAssistantTasksSafely();
    if (token !== transitionToken || contextStore.currentBookId !== bookIdAtStart) {
      return;
    }

    const current = chatSessionsStore.currentSession;
    if (current && current.context.bookId === bookIdAtStart && isEmptyChatSession(current)) {
      await loadCurrentSession();
      return;
    }

    const context = contextStore.getContext;
    chatSessionsStore.createSession({
      bookId: context.currentBookId,
      chapterId: context.currentChapterId,
      paragraphId: context.selectedParagraphId,
    });
    await loadCurrentSession();
  };

  // 清空聊天
  const clearChat = () => {
    discardPendingSyncFor(loadedSessionId);
    storeSyncDepth += 1;
    messages.value = [];
    chatSessionsStore.clearCurrentSession();
    void nextTick().finally(() => {
      storeSyncDepth = Math.max(0, storeSyncDepth - 1);
    });
  };

  // 删除会话
  const handleDeleteSession = async (sessionId: string) => {
    discardPendingSyncFor(sessionId);
    chatSessionsStore.deleteSession(sessionId);
    if (!chatSessionsStore.currentSessionId) {
      await createNewSession();
    }
  };

  // 初始化会话：加载持久化会话后立即按当前书籍上下文对齐，
  // 防止面板首次打开、刷新恢复或离开导入页重挂时加载错书会话。
  onMounted(() => {
    chatSessionsStore.loadSessions();
    const currentBookId = contextStore.currentBookId;
    const current = chatSessionsStore.currentSession;
    if (current && current.context.bookId === currentBookId) {
      void loadCurrentSession();
      refreshCurrentSessionContext();
    } else {
      void syncSessionToBook(currentBookId);
    }
  });

  onUnmounted(() => {
    commitLoadedSessionMessagesIfDirty(null);
    flushPendingSync();
  });

  // 监听当前会话变化（处理外部直接调用 store.switchToSession 的场景）
  watch(
    () => chatSessionsStore.currentSessionId,
    (newSessionId) => {
      if (newSessionId === loadedSessionId) return;
      transitionToken += 1;
      void loadCurrentSession();
    },
  );

  // 监听消息变化，只写回消息实际所属的会话（loadedSessionId）
  watch(
    () => messages.value,
    (newMessages) => {
      if (storeSyncDepth > 0) return;
      if (!loadedSessionId) return;
      hasLocalMessagesLoaded = true;
      scheduleMessageSync(loadedSessionId, newMessages);
    },
    { deep: true },
  );

  // 监听上下文变化，处理书籍/页面切换时的会话管理。
  // 只追踪会话 context 用到的字段：悬停段落变化频繁，不应触发会话写入
  watch(
    () => ({
      currentBookId: contextStore.currentBookId,
      currentChapterId: contextStore.currentChapterId,
      selectedParagraphId: contextStore.selectedParagraphId,
    }),
    (newContext, oldContext) => {
      const newBookId = newContext.currentBookId;
      const oldBookId = oldContext?.currentBookId;

      if (newBookId !== oldBookId) {
        void syncSessionToBook(newBookId);
        return;
      }

      // 书籍未变：只是章节/段落变了，刷新当前会话的 context
      chatSessionsStore.updateCurrentSessionContext({
        bookId: newContext.currentBookId,
        chapterId: newContext.currentChapterId,
        paragraphId: newContext.selectedParagraphId,
      });
    },
  );

  return {
    reloadMessages,
    loadCurrentSession,
    switchToSession,
    createNewSession,
    clearChat,
    handleDeleteSession,
    ensureSessionMatchesContext,
  };
}
