<script setup lang="ts">
/**
 * 手机端 AI 助手底部抽屉（按月詠 Mobile 设计稿 ChatSheetVariant）。
 *
 * Header 走 MobileBottomSheet 的 #header slot：单行紧凑布局——
 * logo + 标题 "AI 助手" + 副标题 "GPT-5.4 · 在线" + 会话历史 + 新聊天 + 关闭X。
 * Body 用 fullBleed 让消息列表 + composer 占满整个 sheet 内容区。
 *
 * 状态来自 useRightPanel（chat 专属），与 MobileProgressSheet 完全独立。
 */
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import ChatActionPopovers from 'src/components/layout/ChatActionPopovers.vue';
import ChatSendButton from 'src/components/layout/ChatSendButton.vue';
import ChatSessionListPopover from 'src/components/layout/ChatSessionListPopover.vue';
import ChatMessageList from 'src/components/layout/ChatMessageList.vue';
import AssistantAvatar from 'src/components/layout/AssistantAvatar.vue';
import MobileBottomSheet from 'src/components/layout/MobileBottomSheet.vue';
import { useChatPanelSetup } from 'src/composables/right-panel/useChatPanelSetup';
import { useChatPanelBindings } from 'src/composables/right-panel/useChatPanelBindings';

const props = defineProps<{
  visible: boolean;
}>();

const emit = defineEmits<{
  'update:visible': [value: boolean];
}>();

const localVisible = computed({
  get: () => props.visible,
  set: (v) => emit('update:visible', v),
});

// useRightPanel 解构 + bindXxxRef 样板已抽到 useChatPanelSetup，Tablet 变体也走同一份 helper。
// 保留整个 panel 对象传给 useChatPanelBindings，避免逐字段重复实参；模板用到的字段才解构。
const panel = useChatPanelSetup();
const { t } = useI18n();
const {
  chatSessionsStore,
  panelContainerRef,
  messagesContainerRef,
  inputMessage,
  assistantModel,
  sendMessage,
  recentSessions,
  switchToSession,
  toggleSessionListPopover,
  hideSessionListPopover,
  createNewSession,
  bindSessionListRef,
} = panel;

// 发送状态 / 浮层绑定 / 消息列表绑定一次性产出（与 Desktop / Tablet 同构，差异仅前缀与 placeholder）。
const { composer, actionPopoverBindings, messageListBindings } = useChatPanelBindings(panel, {
  sendClassPrefix: 'mc-send',
  readyPlaceholderKey: 'activityUi.chat.placeholder',
});
const { assistantStatusText, inputPlaceholder, inputDisabled, sendButton, onSendClick } = composer;
</script>

<template>
  <MobileBottomSheet v-model:visible="localVisible" :title="t('activityUi.chat.name')" full-bleed>
    <!-- 按设计稿：logo + 标题 + 副标题 + 动作按钮 + 关闭X 单行紧凑布局 -->
    <template #header="{ close }">
      <header class="mc-appbar">
        <AssistantAvatar :size="28" :pose="panel.assistantPose.value" class="mc-appbar-avatar" />
        <div class="mc-appbar-text">
          <div class="mc-appbar-title">{{ t('activityUi.chat.name') }}</div>
          <div class="mc-appbar-sub">
            <span class="mc-status-dot" :class="{ 'mc-status-dot--off': !assistantModel }" />
            {{ assistantStatusText }}
          </div>
        </div>
        <button
          v-if="chatSessionsStore.allSessions.length > 1"
          id="session-list-button"
          class="mc-icon-btn"
          :aria-label="t('activityUi.chat.history')"
          @click="toggleSessionListPopover"
        >
          <i class="pi pi-history" aria-hidden="true" />
        </button>
        <button
          class="mc-icon-btn"
          :aria-label="t('activityUi.chat.newChat')"
          @click="createNewSession"
        >
          <i class="pi pi-plus" aria-hidden="true" />
        </button>
        <button
          type="button"
          class="mc-icon-btn mc-icon-btn--close"
          :aria-label="t('activityUi.chat.close')"
          @click="close"
        >
          <i class="pi pi-times" aria-hidden="true" />
        </button>
      </header>
    </template>

    <aside ref="panelContainerRef" class="mc-shell">
      <ChatSessionListPopover
        :ref="bindSessionListRef"
        target="#session-list-button"
        :sessions="recentSessions"
        :current-session-id="chatSessionsStore.currentSessionId"
        @hide="hideSessionListPopover"
        @select="switchToSession"
      />

      <!-- 消息列表（占满剩余高度） -->
      <div
        ref="messagesContainerRef"
        class="flex-1 overflow-y-auto overflow-x-hidden px-4 pt-3 pb-2 min-h-0 min-w-0 relative z-10 mc-messages"
      >
        <ChatMessageList v-bind="messageListBindings" />
      </div>

      <!-- 胶囊状输入栏 -->
      <div class="mc-composer-wrap">
        <div class="mc-composer">
          <button class="mc-plus" :aria-label="t('activityUi.chat.more')">
            <i class="pi pi-plus" aria-hidden="true" />
          </button>
          <input
            v-model="inputMessage"
            :disabled="inputDisabled"
            :placeholder="inputPlaceholder"
            class="mc-input"
            @keydown.enter.exact.prevent="sendMessage"
          />
          <ChatSendButton v-bind="sendButton" @click="onSendClick" />
        </div>
      </div>

      <ChatActionPopovers :bindings="actionPopoverBindings" />
    </aside>
  </MobileBottomSheet>
</template>

<!-- 两端逐字相同的规则（appbar 内元素 / 图标按钮 / 胶囊输入栏内元素）见 chat-panel.css -->
<style scoped src="./chat-panel.css"></style>

<style scoped>
.mc-shell {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  width: 100%;
  background: transparent;
}

.mc-messages {
  scrollbar-width: thin;
  scrollbar-color: rgba(255, 255, 255, 0.2) transparent;
  word-wrap: break-word;
  overflow-wrap: break-word;
  display: flex;
  flex-direction: column;
}

/* ChatMessageList 的空状态用 h-full 想撑满消息区并居中文本；在
   手机 sheet 里父容器是 flex item，height:100% 可能解析不到父高度 ——
   用 min-height:100% + flex:1 确保它始终占满消息区并竖直居中 */
.mc-messages :deep(.h-full) {
  flex: 1;
  min-height: 100%;
}

.mc-messages::-webkit-scrollbar {
  width: 6px;
}

.mc-messages::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.2);
  border-radius: 3px;
}

/* 月詠 Mobile chat sheet app bar —— 单行紧凑：logo + 标题/副标题 + 动作按钮 + X */
.mc-appbar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 14px 12px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  flex-shrink: 0;
  width: 100%;
}

/* 胶囊输入栏容器（含 iOS 安全区 padding，与平板不同） */
.mc-composer-wrap {
  padding: 10px 12px calc(env(safe-area-inset-bottom, 0px) + 12px);
  border-top: 1px solid rgba(255, 255, 255, 0.06);
  background: rgba(10, 12, 15, 0.72);
  flex-shrink: 0;
}
</style>
