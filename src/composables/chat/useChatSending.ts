import { computed, ref, type Ref } from 'vue';
import { v4 as uuidv4 } from 'uuid';
import type { Router } from 'vue-router';
import {
  useChatSessionsStore,
  type ChatSessionMessage,
  type ChatSession,
  type MessageAction,
  MAX_MESSAGES_PER_SESSION,
} from 'src/stores/chat-sessions';
import { useAIProcessingStore } from 'src/stores/ai-processing';
import { AssistantService } from 'src/services/ai/tasks';
import { buildAssistantMessageHistory } from 'src/utils/ai-context-utils';
import { isCancelledError } from 'src/utils/is-cancelled-error';
import type { AIModel } from 'src/services/ai/types/ai-model';
import { useSettingsStore } from 'src/stores/settings';
import { translateText } from 'src/i18n/translate';
import type { MessageKey } from 'src/i18n/types';
import { localizedErrorMessage } from 'src/utils/localized-error';

import { useChatActionHandler } from './useChatActionHandler';
import { useInternalSummarization } from './useInternalSummarization';
import { SUMMARIZING_MESSAGE_CONTENT } from './constants';

export function useChatSending(
  messages: Ref<ChatSessionMessage[]>,
  inputMessage: Ref<string>,
  assistantModel: Ref<AIModel | undefined>,
  scrollToBottom: () => void,
  scrollToBottomThrottled: () => void,
  chatSummarizer: {
    getMessagesSinceSummaryCount: (session: ChatSession | null) => number;
  },
  thinkingDisplay: {
    setThinkingActive: (id: string, active: boolean) => void;
    setDisplayedThinkingImmediatelyIfEmpty: (id: string, content: string) => void;
    updateDisplayedThinkingProcess: (id: string, content: string) => void;
    markThinkingActive: (id: string) => void;
    thinkingExpanded: Ref<Map<string, boolean>>;
    requestScrollThinkingToBottom: (id: string) => void;
  },
  router: Router,
  toast: {
    add: (msg: {
      severity?: string | undefined;
      summary?: string | undefined;
      detail?: string | undefined;
      life?: number | undefined;
      group?: string | undefined;
    }) => void;
  },
  currentMessageActions: Ref<MessageAction[]>,
  loadTodos: () => void,
  currentTaskId: Ref<string | null>,
  ensureSessionReady?: () => void,
) {
  const chatSessionsStore = useChatSessionsStore();
  const aiProcessingStore = useAIProcessingStore();
  const settingsStore = useSettingsStore();
  const t = (key: MessageKey) => translateText(settingsStore.uiLocale, key);
  const isSending = ref(false);
  // 仅保留当前会话最后一次发送的反馈，不写入历史消息。
  const lastResult = ref<'awake' | 'success' | 'failure' | 'stopped'>('awake');
  const assistantPose = computed(() => (isSending.value ? 'running' : lastResult.value));

  const { handleAction } = useChatActionHandler(
    router,
    toast,
    scrollToBottom,
    loadTodos,
    messages,
    currentMessageActions,
    thinkingDisplay.setThinkingActive,
    chatSummarizer.getMessagesSinceSummaryCount,
  );

  const {
    isSummarizingInternally,
    handleSummarizingStart,
    handleSummarizingEnd,
    reset: resetInternalSummarization,
  } = useInternalSummarization(messages, scrollToBottom, chatSessionsStore);

  const countVisibleMessages = (msgs: ChatSessionMessage[]): number =>
    msgs.filter(
      (m) =>
        !m.isSummarization &&
        !m.isSummaryResponse &&
        !m.isContextMessage &&
        Boolean(m.content && m.content.trim()),
    ).length;

  const enforceMessageLimitBeforeSend = (): boolean => {
    if (countVisibleMessages(messages.value) + 1 < MAX_MESSAGES_PER_SESSION) return false;
    toast.add({
      severity: 'warn',
      summary: t('activityUi.chat.sessionLimit'),
      detail: t('activityUi.chat.sessionLimitDetail'),
      life: 3000,
    });
    return true;
  };

  const pushUserAndAssistantPlaceholder = (
    message: string,
  ): { assistantMessageIdRef: { value: string } } => {
    const userMessage: ChatSessionMessage = {
      id: uuidv4(),
      role: 'user',
      content: message,
      timestamp: Date.now(),
    };
    messages.value.push(userMessage);
    inputMessage.value = '';
    lastResult.value = 'awake';
    isSending.value = true;
    scrollToBottom();
    const assistantMessageIdRef = { value: uuidv4() };
    messages.value.push({
      id: assistantMessageIdRef.value,
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
    });
    return { assistantMessageIdRef };
  };

  const isStillOnSession = (sessionIdAtSend: string | null): boolean =>
    !sessionIdAtSend || chatSessionsStore.currentSessionId === sessionIdAtSend;

  const buildChatCallbacks = (
    assistantMessageIdRef: { value: string },
    sessionIdAtSend: string | null,
  ) => ({
    onTaskCreated: (id: string) => {
      if (!isStillOnSession(sessionIdAtSend)) {
        void aiProcessingStore.stopTask(id);
        return;
      }
      currentTaskId.value = id;
    },
    onSummarizingStart: () => {
      if (!isStillOnSession(sessionIdAtSend)) return;
      handleSummarizingStart(assistantMessageIdRef, sessionIdAtSend ?? undefined);
    },
    onSummarizingEnd: () => {
      if (!isStillOnSession(sessionIdAtSend)) return;
      handleSummarizingEnd(assistantMessageIdRef, sessionIdAtSend ?? undefined);
    },
    onChunk: (chunk: { text?: string }) => {
      if (!isStillOnSession(sessionIdAtSend) || isSummarizingInternally.value) return;
      const msg = messages.value.find((m) => m.id === assistantMessageIdRef.value);
      if (msg && chunk.text) {
        msg.content += chunk.text;
        scrollToBottomThrottled();
      }
    },
    onThinkingChunk: (text: string) => {
      if (!isStillOnSession(sessionIdAtSend) || isSummarizingInternally.value) return;
      const msg = messages.value.find((m) => m.id === assistantMessageIdRef.value);
      if (!msg) return;
      if (!msg.thinkingProcess) msg.thinkingProcess = '';
      msg.thinkingProcess += text;
      thinkingDisplay.setDisplayedThinkingImmediatelyIfEmpty(
        assistantMessageIdRef.value,
        msg.thinkingProcess,
      );
      thinkingDisplay.updateDisplayedThinkingProcess(
        assistantMessageIdRef.value,
        msg.thinkingProcess,
      );
      thinkingDisplay.markThinkingActive(assistantMessageIdRef.value);
      if (thinkingDisplay.thinkingExpanded.value.get(assistantMessageIdRef.value)) {
        thinkingDisplay.requestScrollThinkingToBottom(assistantMessageIdRef.value);
      }
      scrollToBottomThrottled();
    },
    onToast: (m: Parameters<typeof toast.add>[0]) => {
      toast.add(m);
    },
    onAction: (action: Parameters<typeof handleAction>[0]) => {
      if (!isStillOnSession(sessionIdAtSend)) return;
      handleAction(action, assistantMessageIdRef);
    },
  });

  const persistChatResult = (
    chatResult: Awaited<ReturnType<typeof AssistantService.chat>>,
    sessionIdAtSend: string | null,
  ) => {
    // 结果必须写回发起请求时的会话；响应期间用户可能已切到其他会话，
    // 读实时 currentSession 会把 A 会话的摘要/历史写进 B 会话
    const targetSessionId = sessionIdAtSend ?? chatSessionsStore.currentSession?.id ?? null;
    if (!targetSessionId) return;
    const targetSession = chatSessionsStore.sessions.find((s) => s.id === targetSessionId);
    if (!targetSession) return;

    const stillOnSameSession = chatSessionsStore.currentSession?.id === targetSessionId;
    chatSessionsStore.saveChatResult(
      targetSessionId,
      chatResult,
      stillOnSameSession ? messages.value.length : targetSession.messages.length,
    );
  };

  /**
   * 流式 chunk 可能因摘要状态或会话切换被丢弃；聊天结束后把最终文本兜底写入助手消息，
   * 保证用户总能看到回复。仅在仍处于发起时的会话时执行。
   */
  const applyFinalTextFallback = (
    chatResult: Awaited<ReturnType<typeof AssistantService.chat>>,
    assistantMessageIdRef: { value: string },
    sessionIdAtSend: string | null,
  ) => {
    const text = chatResult.text?.trim();
    if (!text) return;
    if (sessionIdAtSend && chatSessionsStore.currentSession?.id !== sessionIdAtSend) return;
    const msg = messages.value.find((m) => m.id === assistantMessageIdRef.value);
    if (msg) {
      if (!msg.content || !msg.content.trim()) {
        msg.content = chatResult.text;
      }
    } else {
      // 助手气泡被内部摘要流程移除且未恢复：补一条消息承载最终回复
      messages.value.push({
        id: uuidv4(),
        role: 'assistant',
        content: chatResult.text,
        timestamp: Date.now(),
      });
    }
  };

  const handleChatSendError = (
    error: unknown,
    assistantMessageIdRef: { value: string },
    sessionIdAtSend: string | null,
  ) => {
    const isCancelled = isCancelledError(error);
    if (error instanceof Error && error.message === 'Task aborted') {
      // ignore
    } else if (!isCancelled) {
      console.error('Failed to send message:', error);
      toast.add({
        severity: 'error',
        summary: t('activityUi.chat.sendFailed'),
        detail: localizedErrorMessage(error, settingsStore.uiLocale, 'aiAssistant.unknownError'),
        life: 5000,
      });
    }
    if (!isStillOnSession(sessionIdAtSend)) return;
    const index = messages.value.findIndex((m) => m.id === assistantMessageIdRef.value);
    if (index !== -1) {
      const msg = messages.value[index];
      if (msg && !msg.content && !msg.thinkingProcess) {
        messages.value.splice(index, 1);
      }
    }
  };

  /** 清理失败/中断后残留的"总结中"气泡，避免永久卡在总结状态 */
  const cleanupStaleSummarizationBubbles = () => {
    for (let i = messages.value.length - 1; i >= 0; i--) {
      const msg = messages.value[i];
      if (msg?.isSummarization && msg.content === SUMMARIZING_MESSAGE_CONTENT) {
        messages.value.splice(i, 1);
      }
    }
  };

  // 发送代次令牌：切走会话并开启新发送后，旧发送的 finally 绝不能清掉新发送的 UI 状态
  let activeSendRunId = 0;

  const finalizeChatSend = (
    assistantMessageIdRef: { value: string },
    sessionIdAtSend: string | null,
    runId: number,
  ) => {
    if (runId === activeSendRunId) {
      isSending.value = false;
      currentTaskId.value = null;
      if (thinkingDisplay.setThinkingActive) {
        thinkingDisplay.setThinkingActive(assistantMessageIdRef.value, false);
      }
      resetInternalSummarization();
    }
    const sessionAfter = chatSessionsStore.currentSession;
    if (!sessionAfter) return;
    // 会话已切换：messages.value 已被替换成新会话内容，绝不能写回旧会话，也不清理新会话气泡
    if (sessionIdAtSend && sessionAfter.id !== sessionIdAtSend) return;
    cleanupStaleSummarizationBubbles();
    chatSessionsStore.updateSessionMessages(sessionAfter.id, messages.value);
  };

  const warnNoAssistantModel = (): void => {
    toast.add({
      severity: 'warn',
      summary: t('activityUi.chat.selectModel'),
      detail: t('activityUi.chat.selectModelDetail'),
      life: 3000,
    });
  };

  const buildChatRequestOptions = (
    currentSession: ChatSession | null,
    assistantMessageIdRef: { value: string },
  ): Parameters<typeof AssistantService.chat>[2] => {
    const sessionId = currentSession?.id ?? null;
    const sessionSummary = currentSession?.summary;
    const messageHistory = buildAssistantMessageHistory(currentSession);
    return {
      ...(sessionSummary ? { sessionSummary } : {}),
      ...(messageHistory ? { messageHistory } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(currentSession?.contextAnchor ? { contextAnchor: currentSession.contextAnchor } : {}),
      aiProcessingStore,
      ...buildChatCallbacks(assistantMessageIdRef, sessionId),
    };
  };

  // 同步重入守卫：isSending 要到 placeholder 推入后才置 true，
  // 中间的 await 窗口内同一 tick 的重复调用会绕过 isSending 检查
  let sendInFlight = false;

  const resetActiveSendState = () => {
    activeSendRunId += 1;
    lastResult.value = 'awake';
    sendInFlight = false;
    isSending.value = false;
    currentTaskId.value = null;
    currentMessageActions.value = [];
    resetInternalSummarization();
  };

  const sendMessage = async () => {
    const message = inputMessage.value.trim();
    if (!message || isSending.value || sendInFlight) return;
    if (!assistantModel.value) {
      warnNoAssistantModel();
      return;
    }

    ensureSessionReady?.();

    const runId = ++activeSendRunId;
    sendInFlight = true;
    try {
      if (enforceMessageLimitBeforeSend()) return;

      const { assistantMessageIdRef } = pushUserAndAssistantPlaceholder(message);
      const currentSession = chatSessionsStore.currentSession;
      const sessionIdAtSend = currentSession?.id ?? null;

      try {
        resetInternalSummarization();
        const chatResult = await AssistantService.chat(
          assistantModel.value,
          message,
          buildChatRequestOptions(currentSession, assistantMessageIdRef),
        );
        applyFinalTextFallback(chatResult, assistantMessageIdRef, sessionIdAtSend);
        persistChatResult(chatResult, sessionIdAtSend);
        if (runId === activeSendRunId && isStillOnSession(sessionIdAtSend)) {
          lastResult.value = 'success';
        }
      } catch (error) {
        if (runId === activeSendRunId && isStillOnSession(sessionIdAtSend)) {
          lastResult.value = isCancelledError(error) ? 'stopped' : 'failure';
        }
        handleChatSendError(error, assistantMessageIdRef, sessionIdAtSend);
      } finally {
        finalizeChatSend(assistantMessageIdRef, sessionIdAtSend, runId);
      }
    } finally {
      if (runId === activeSendRunId) {
        sendInFlight = false;
      }
    }
  };

  return {
    isSending,
    assistantPose,
    sendMessage,
    resetActiveSendState,
  };
}
