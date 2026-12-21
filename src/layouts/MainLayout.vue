<script setup lang="ts">
/**
 * Device-variant dispatcher for the main app shell.
 *
 * Variant selection lives in `useDeviceVariant()`. One-time shell side effects
 * (auto-sync, AI task watcher, embedding warmup, global `__luna*` bridges) run
 * exactly once here via `useMainLayoutShell()` so they do NOT re-register when
 * a runtime breakpoint swap causes a variant to remount.
 *
 * 页面（RouterView）也只在这里渲染一次，经 Teleport 放进当前变体的 `#route-outlet-<variant>`。
 * 断点切换只移动页面 DOM，页面组件不会随外壳一起重新挂载，页面状态得以保留。
 */
import { computed, provide, shallowRef } from 'vue';
import ReadingBackground from 'src/components/novel/ReadingBackground.vue';
import { readingSkyHost } from 'src/composables/main-layout/reading-sky-host';
import { useSettingsStore } from 'src/stores/settings';
import { RouterView } from 'vue-router';
import { useDeviceVariant } from 'src/composables/useDeviceVariant';
import { usePortrait } from 'src/composables/usePortrait';
import { useAssistantToggle } from 'src/composables/layout/useAssistantToggle';
import { useMainLayoutShell } from 'src/composables/main-layout/useMainLayoutShell';
import MainLayoutDesktop from './main-layout/MainLayoutDesktop.vue';
import MainLayoutTablet from './main-layout/MainLayoutTablet.vue';
import MainLayoutMobile from './main-layout/MainLayoutMobile.vue';
import AskUserDialog from 'src/components/dialogs/AskUserDialog.vue';
import CloudIncompleteConfirmDialog from 'src/components/dialogs/CloudIncompleteConfirmDialog.vue';
import QuickStartGuideDialog from 'src/components/dialogs/QuickStartGuideDialog.vue';
import Toast from 'primevue/toast';
import ConfirmDialog from 'primevue/confirmdialog';
import BatchEmbeddingsTestQueryDialog from 'src/components/dialogs/BatchEmbeddingsTestQueryDialog.vue';
import TaskCenter from 'src/components/task-center/TaskCenter.vue';
import { provideTaskCenter } from 'src/composables/task-center/useTaskCenter';

const { variant } = useDeviceVariant();
const settings = useSettingsStore();
// 与系统栏的助手按钮共用可见状态，包含导入页的常驻对话。
const portrait = usePortrait();
const { active: panelOpen } = useAssistantToggle({
  importDocked: () => variant.value === 'desktop' || !portrait.value,
});
const chapterSky = shallowRef<HTMLElement | null>(null);
provide(readingSkyHost, chapterSky);
const skyTarget = computed(() =>
  variant.value === 'mobile'
    ? '#route-outlet-mobile'
    : (chapterSky.value ?? `#route-outlet-${variant.value}`),
);
const {
  handleToastClose,
  quickStartGuideVisible,
  dismissQuickStartGuide,
  hasActiveForegroundTask,
} = useMainLayoutShell();
// 任务中心共享状态：chip（各布局变体的系统条）、弹出层、固定面板与手机抽屉共用一份
const taskCenter = provideTaskCenter();
// 向量测试查询由任务中心「后台 · 向量化」区的「⋯」菜单打开，跨变体只挂一份
const embedding = taskCenter.embedding;

const variantComponent = computed(() => {
  switch (variant.value) {
    case 'mobile':
      return MainLayoutMobile;
    case 'tablet':
      return MainLayoutTablet;
    case 'desktop':
    default:
      return MainLayoutDesktop;
  }
});
</script>

<template>
  <component :is="variantComponent" />
  <Teleport :to="`#route-outlet-${variant}`" defer>
    <RouterView />
  </Teleport>

  <Teleport v-if="skyTarget" :key="variant" :to="skyTarget" defer>
    <ReadingBackground
      :preferences="settings.readingBackground"
      :tablet="variant === 'tablet'"
      :mobile="variant === 'mobile'"
      :workspace="variant === 'mobile' || !chapterSky"
      :panel-open="panelOpen"
      :throttled="hasActiveForegroundTask"
    />
  </Teleport>

  <!-- Global chrome — same across every variant, rendered once by the dispatcher -->
  <Toast position="top-right" @close="handleToastClose" />
  <ConfirmDialog />
  <!-- 强制推送确认对话框：挂在 MainLayout 确保 SyncStatusPanel 关闭后仍能弹出 -->
  <ConfirmDialog group="force-sync" />
  <AskUserDialog />
  <CloudIncompleteConfirmDialog />
  <QuickStartGuideDialog :visible="quickStartGuideVisible" @dismiss="dismissQuickStartGuide" />
  <TaskCenter />
  <BatchEmbeddingsTestQueryDialog
    v-if="embedding.bookId.value"
    v-model:visible="embedding.testQueryVisible.value"
    :book-id="embedding.bookId.value"
  />
</template>
