import './setup';
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { createApp, h, nextTick, ref } from 'vue';
import { createAppI18n } from '../i18n/vue';
import ChatMessageList from '../components/layout/ChatMessageList.vue';
import type { ChatSessionMessage } from '../stores/chat-sessions';

it.each(['idle', 'awake', 'running', 'success', 'failure', 'stopped'])(
  '%s 动画只绘制一次完整立绘，手和衣袖没有重复的静止层',
  (pose) => {
    const svg = readFileSync(`public/assistant/${pose}.svg`, 'utf8');
    const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
    expect(doc.querySelector('parsererror')).toBeNull();
    expect(doc.querySelectorAll('use')).toHaveLength(0);
    expect(doc.querySelectorAll('image')).toHaveLength(1);
    expect(doc.querySelector('image')?.closest('defs, mask, clipPath')).toBeNull();
  },
);

it('空会话显示待命，只有当前生成的助手消息播放书写动画', async () => {
  const messages = ref<ChatSessionMessage[]>([]);
  const sending = ref(false);
  const host = document.createElement('div');
  const app = createApp({
    render: () =>
      h(ChatMessageList, {
        messages: messages.value,
        isSending: sending.value,
        messageDisplayItemsById: {},
        displayedThinkingProcess: {},
        displayedThinkingPreview: {},
        thinkingExpanded: new Map(),
        thinkingActive: new Map(),
        setThinkingContentRef: vi.fn(),
        toggleThinking: vi.fn(),
        renderMarkdown: vi.fn(),
        formatMessageTime: vi.fn(),
        getChapterTitleForAction: vi.fn(),
        onActionHover: vi.fn(),
        onActionLeave: vi.fn(),
        onGroupedActionHover: vi.fn(),
        onGroupedActionLeave: vi.fn(),
      }),
  });
  app.use(createAppI18n('zh-CN')).mount(host);
  try {
    const images = () => Array.from(host.querySelectorAll('img'), (el) => el.src.split('/').pop());
    expect(images()).toEqual(['awake.svg']);
    expect(host.querySelector('.assistant-avatar--portrait')).toBeNull();
    messages.value = ['old', 'new'].map((id) => ({
      id,
      role: 'assistant',
      content: id,
      timestamp: 1,
    }));
    sending.value = true;
    await nextTick();
    expect(images()).toEqual(['awake.webp', 'running.svg']);
    expect(host.querySelectorAll('.assistant-avatar--portrait')).toHaveLength(2);
    sending.value = false;
    await nextTick();
    expect(images()).toEqual(['awake.webp', 'awake.webp']);
  } finally {
    app.unmount();
  }
});
