import { computed, inject, onMounted, onUnmounted, watch } from 'vue';
import { routeLocationKey } from 'vue-router';
import { useUiStore } from 'src/stores/ui';
import { useContextStore } from 'src/stores/context';
import { describeAppPage } from 'src/services/agent-base/app/app-context';
import { useToastHistory, useToastWithHistory } from 'src/composables/useToastHistory';
import { useAutoSync } from 'src/composables/useAutoSync';
import { useQuickStartGuide } from 'src/composables/useQuickStartGuide';
import { useAIProcessingStore, type AIProcessingTask } from 'src/stores/ai-processing';
import { useSettingsStore } from 'src/stores/settings';
import { configureTaskQueue, useTaskQueueStore } from 'src/stores/task-queue';
import {
  collectTaskStatusTransitions,
  taskCancelToasts,
  taskErrorToast,
} from './task-status-toasts';
import {
  useAskUserStore,
  type AskUserBatchPayload,
  type AskUserBatchResult,
  type AskUserPayload,
  type AskUserResult,
} from 'src/stores/ask-user';

/**
 * MainLayout 壳层业务逻辑 composable。
 *
 * 一次性副作用（auto-sync 注册、全局 window 桥接、AI 任务侦听、embedding warmup、
 * device-type 变化时的面板关闭）必须只在应用启动时执行一次。因此本 composable
 * 仅由 MainLayout 的**分派器**调用；各变体（Desktop / Tablet / Mobile）不应
 * 直接调用本 composable。变体需要读取的 ui 状态通过各自的 `useUiStore()` 获取
 * 即可（Pinia 全局单例，不存在重复订阅问题）。
 *
 * 返回仅用于在模板中渲染全局 dialog 的少量状态 / 事件处理。
 */
export function useMainLayoutShell() {
  const ui = useUiStore();
  const aiProcessingStore = useAIProcessingStore();
  const askUserStore = useAskUserStore();
  const settingsStore = useSettingsStore();
  const { markAsReadByMessage } = useToastHistory();
  const toast = useToastWithHistory();
  const { quickStartGuideVisible, dismissQuickStartGuide } = useQuickStartGuide();

  // 全局路由与当前书籍上下文对齐：
  // 1. 启动在非书页时清掉 localStorage 残留的旧书 ID（先 loadState 防止 App.vue onMounted 覆盖）
  // 2. 跨路由切换时统一维护 currentBookId，避免单靠 BookDetailsPage 卸载清理导致遗漏或竞态误清空
  const route = inject(routeLocationKey, null);
  if (route) {
    const contextStore = useContextStore();
    contextStore.loadState();
    const syncContextFromRoute = (path: string) => {
      const page = describeAppPage(path);
      if (page.kind === 'book') {
        if (contextStore.currentBookId !== page.bookId) {
          contextStore.setCurrentBook(page.bookId);
        }
        return;
      }
      if (page.kind === 'book_settings') {
        if (
          contextStore.currentBookId !== page.bookId ||
          contextStore.currentChapterId !== null ||
          contextStore.hoveredParagraphId !== null ||
          contextStore.selectedParagraphId !== null
        ) {
          contextStore.setContext({
            currentBookId: page.bookId,
            currentChapterId: null,
            hoveredParagraphId: null,
            selectedParagraphId: null,
          });
        }
        return;
      }
      if (
        contextStore.currentBookId !== null ||
        contextStore.currentChapterId !== null ||
        contextStore.hoveredParagraphId !== null ||
        contextStore.selectedParagraphId !== null
      ) {
        contextStore.clearContext();
      }
    };
    watch(() => route.path, syncContextFromRoute, { immediate: true });
  }

  // 注册全局 toast / ask_user 桥接函数，供静态调用与工具层使用。
  // 仅在首次调用时注册，避免 HMR / 测试场景下 MainLayout 重复挂载导致覆盖旧引用。
  if (typeof window !== 'undefined') {
    const bridge = window as unknown as {
      __lunaToast?: typeof toast.add;
      __lunaAskUser?: (payload: AskUserPayload) => Promise<AskUserResult>;
      __lunaAskUserBatch?: (payload: AskUserBatchPayload) => Promise<AskUserBatchResult>;
    };
    if (!bridge.__lunaToast) {
      bridge.__lunaToast = toast.add.bind(toast);
    }
    if (!bridge.__lunaAskUser) {
      bridge.__lunaAskUser = (payload: AskUserPayload) => askUserStore.ask(payload);
    }
    if (!bridge.__lunaAskUserBatch) {
      bridge.__lunaAskUserBatch = (payload: AskUserBatchPayload) => askUserStore.askBatch(payload);
    }
  }

  // 跟踪之前的任务状态，用于检测状态变化
  // 使用非响应式 Map：这个 Map 只用于存储上一轮快照，从不被模板/计算属性读取，
  // 设为 ref 会让 Vue 在每次 .set()/.delete() 时做无意义的响应式通知。
  const previousTasks = new Map<string, AIProcessingTask>();

  // 监听 AI 任务状态变化
  // 性能优化：之前使用 `{ deep: true }`，会在每次 updateTask() 调用（流式响应每帧都可能触发）
  // 时对整个 activeTasks 数组做深度遍历。使用轻量签名字符串（id:status:type）替代：
  // 仅在任务数量、id、状态或类型真正变化时触发回调，流式文本长度变化不会触发。
  const collectStatusTransitions = (newTasks: AIProcessingTask[]) =>
    collectTaskStatusTransitions(previousTasks, newTasks);

  const showTaskErrorToasts = (errorTasks: AIProcessingTask[]): void => {
    for (const task of errorTasks) toast.add(taskErrorToast(task, settingsStore.uiLocale));
  };

  const showTaskCancelToasts = (cancelledTasks: AIProcessingTask[]): void => {
    for (const item of taskCancelToasts(cancelledTasks, settingsStore.uiLocale)) toast.add(item);
  };

  const prunePreviousTasks = (newTasks: AIProcessingTask[]): void => {
    const currentTaskIds = new Set(newTasks.map((t) => t.id));
    for (const [taskId] of previousTasks) {
      if (!currentTaskIds.has(taskId)) previousTasks.delete(taskId);
    }
  };

  watch(
    () => aiProcessingStore.activeTasks.map((t) => `${t.id}:${t.status}:${t.type}`).join(','),
    () => {
      const newTasks = aiProcessingStore.activeTasks;
      const { errorTasks, cancelledTasks } = collectStatusTransitions(newTasks);
      showTaskErrorToasts(errorTasks);
      showTaskCancelToasts(cancelledTasks);
      prunePreviousTasks(newTasks);
    },
  );

  // 处理 Toast 关闭事件
  const handleToastClose = (event: any) => {
    if (event?.message) {
      void markAsReadByMessage(event.message);
    }
  };

  // 自动同步
  const { setupAutoSync, stopAutoSync } = useAutoSync();

  // 断点切换：进入手机端时默认收起抽屉，避免遮挡内容
  watch(
    () => ui.deviceType,
    (newType, oldType) => {
      if (newType === oldType) return;
      if (newType === 'phone') {
        ui.closeSideMenu();
        ui.closeRightPanel();
      }
    },
  );

  const warmupEmbeddingIfCached = async (
    settings: ReturnType<typeof useSettingsStore>,
  ): Promise<void> => {
    const { EmbeddingService } = await import('src/services/embedding-service');

    // 清理已退役模型的缓存；试用期间保留 GTE，便于切回比较。
    // 清到过东西说明原先的 embeddingModelCached 标记对应的是已失效的旧模型 → 复位，
    // 避免 warmup 以为新模型也已缓存从而静默触发不必要的下载。
    const legacyCleaned = await EmbeddingService.cleanupLegacyModelCache();
    if (legacyCleaned > 0 && settings.settings.memoryInjection?.embeddingModelCached === true) {
      await settings.updateMemoryInjection({ embeddingModelCached: false });
    }

    if (EmbeddingService.isReady()) return;
    const flagSet = settings.settings.memoryInjection?.embeddingModelCached === true;
    const cacheHit = await EmbeddingService.isModelCachedInBrowser();
    if (flagSet && !cacheHit) {
      await settings.updateMemoryInjection({ embeddingModelCached: false });
    }
    if (cacheHit) void EmbeddingService.warmup();
  };

  // 章节任务队列：提示接到带历史记录的全局 toast，启动时只初始化一次
  // （恢复刷新前的队列、竞选执行者、对账中断的运行记录）
  const taskQueue = useTaskQueueStore();
  configureTaskQueue({ notify: (message) => toast.add(message) });

  // 前台存在运行中的章节翻译/润色/校对任务时，暂缓后台批量向量化以降低 GPU / CPU 竞争
  const hasActiveForegroundTask = computed(
    () => taskQueue.runningItems.length > 0 || aiProcessingStore.activeTranslationTaskCount > 0,
  );
  let taskGateApplied = false;
  const applyTaskEmbeddingGate = async (shouldPause: boolean): Promise<void> => {
    if (shouldPause === taskGateApplied) return;
    taskGateApplied = shouldPause;
    try {
      const { EmbeddingQueue } = await import('src/services/embedding-queue');
      EmbeddingQueue.applyTaskGate(shouldPause);
    } catch {
      // 非致命：队列模块加载失败不影响前台任务流转
    }
  };
  watch(hasActiveForegroundTask, (active) => void applyTaskEmbeddingGate(active), {
    immediate: true,
  });

  onMounted(async () => {
    const { ensureLocalStorageMigrated } = await import('src/utils/indexed-db');
    await ensureLocalStorageMigrated();

    const [{ useBooksStore }, { useAIModelsStore }, { useCoverHistoryStore }] = await Promise.all([
      import('src/stores/books'),
      import('src/stores/ai-models'),
      import('src/stores/cover-history'),
    ]);
    const booksStore = useBooksStore();
    const aiModelsStore = useAIModelsStore();
    const coverHistoryStore = useCoverHistoryStore();
    await Promise.all([
      !settingsStore.isLoaded ? settingsStore.loadSettings() : Promise.resolve(),
      !booksStore.isLoaded ? booksStore.loadBooks() : Promise.resolve(),
      !aiModelsStore.isLoaded ? aiModelsStore.loadModels() : Promise.resolve(),
      !coverHistoryStore.isLoaded ? coverHistoryStore.loadCoverHistory() : Promise.resolve(),
    ]);
    const { useCloudSyncStore } = await import('src/stores/cloud-sync');
    await useCloudSyncStore().initialize();
    setupAutoSync();
    void taskQueue.ensureStarted();

    // 语义检索启用且模型已被缓存时，应用启动后自动预热（复用浏览器已缓存的模型文件，无需重新下载）
    // 首次安装/模型升级时需主动下载；只有当前模型文件已缓存才静默预热。
    // 本地嵌入是总电源（默认 false），关闭或手机端时连模型缓存扫描都跳过，避免无意义 IO。
    const { isLocalEmbeddingEffectivelyEnabled } = await import('src/utils/local-embedding');
    if (!isLocalEmbeddingEffectivelyEnabled(settingsStore.settings.enableLocalEmbedding)) return;
    await warmupEmbeddingIfCached(settingsStore);
  });

  onUnmounted(() => {
    stopAutoSync();
    if (taskGateApplied) void applyTaskEmbeddingGate(false);
  });

  return {
    handleToastClose,
    quickStartGuideVisible,
    dismissQuickStartGuide,
    hasActiveForegroundTask,
  };
}
