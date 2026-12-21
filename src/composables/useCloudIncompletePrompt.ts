import { ref, shallowRef } from 'vue';
import type {
  CloudExportHydrationProgress,
  CloudIncompleteDataError,
  CloudIncompleteReason,
  CloudIncompleteSummary,
} from 'src/models/cloud-sync';
import { formatCloudError } from 'src/services/cloud/cloud-error-format';
import { useSettingsStore } from 'src/stores/settings';

export type IncompleteFallbackContext = 'export' | 'book-export' | 'gist-sync';

export interface IncompleteFallbackDecision {
  proceed: boolean;
  clearMarkers: boolean;
}

export type ProviderSwitchIncompleteDecision = 'hydrated' | 'switch-direct' | 'cancel';

type ActiveCloudIncompletePrompt =
  | {
      mode: 'fallback';
      context: IncompleteFallbackContext;
      reason: CloudIncompleteReason;
      summary: CloudIncompleteSummary;
      resolve: (decision: IncompleteFallbackDecision) => void;
    }
  | {
      mode: 'switch';
      summary: CloudIncompleteSummary;
      hydrate: (onProgress: (progress: CloudExportHydrationProgress) => void) => Promise<void>;
      resolve: (decision: ProviderSwitchIncompleteDecision) => void;
    };

const activePrompt = shallowRef<ActiveCloudIncompletePrompt | null>(null);
const isHydrating = ref(false);
const hydrationProgress = ref<CloudExportHydrationProgress | null>(null);
const hydrationError = ref<string | null>(null);
const clearMarkersChecked = ref(false);

function resetPromptState(): void {
  activePrompt.value = null;
  isHydrating.value = false;
  hydrationProgress.value = null;
  hydrationError.value = null;
  clearMarkersChecked.value = false;
}

/**
 * 弹出"存在未完整云端数据"确认对话框，允许用户选择仅使用本机已有数据继续（并可选清除残留标记）或取消。
 */
export function confirmIncompleteLocalFallback(
  error: CloudIncompleteDataError,
  context: IncompleteFallbackContext,
): Promise<IncompleteFallbackDecision> {
  if (activePrompt.value !== null) {
    return Promise.resolve({ proceed: false, clearMarkers: false });
  }
  clearMarkersChecked.value = false;
  hydrationError.value = null;
  hydrationProgress.value = null;
  isHydrating.value = false;

  return new Promise<IncompleteFallbackDecision>((resolve) => {
    activePrompt.value = {
      mode: 'fallback',
      context,
      reason: error.reason,
      summary: error.summary,
      resolve,
    };
  });
}

/**
 * 切换离 Tsukuyomi Cloud 前弹出确认对话框，提供"批量拉齐后再切换"、"直接切换"与"取消"三项选择。
 */
export function confirmProviderSwitchWithIncomplete(
  summary: CloudIncompleteSummary,
  hydrate: (onProgress: (progress: CloudExportHydrationProgress) => void) => Promise<void>,
): Promise<ProviderSwitchIncompleteDecision> {
  if (activePrompt.value !== null) {
    return Promise.resolve('cancel');
  }
  clearMarkersChecked.value = false;
  hydrationError.value = null;
  hydrationProgress.value = null;
  isHydrating.value = false;

  return new Promise<ProviderSwitchIncompleteDecision>((resolve) => {
    activePrompt.value = {
      mode: 'switch',
      summary,
      hydrate,
      resolve,
    };
  });
}

/**
 * 供全局挂载的 `CloudIncompleteConfirmDialog` 读取与驱动当前弹窗状态。
 */
export function useCloudIncompletePromptState() {
  const confirmFallback = (): void => {
    const current = activePrompt.value;
    if (!current || current.mode !== 'fallback') return;
    const clearMarkers = clearMarkersChecked.value;
    const resolve = current.resolve;
    resetPromptState();
    resolve({ proceed: true, clearMarkers });
  };

  const confirmSwitchHydrate = async (): Promise<void> => {
    const current = activePrompt.value;
    if (!current || current.mode !== 'switch' || isHydrating.value) return;
    isHydrating.value = true;
    hydrationError.value = null;
    hydrationProgress.value = { phase: 'checking', completed: 0, total: current.summary.bookCount };
    try {
      await current.hydrate((progress) => {
        hydrationProgress.value = progress;
      });
      if (activePrompt.value !== current) return;
      const resolve = current.resolve;
      resetPromptState();
      resolve('hydrated');
    } catch (error) {
      if (activePrompt.value !== current) return;
      const locale = useSettingsStore().uiLocale;
      hydrationError.value = formatCloudError(error, locale, 'sync');
      isHydrating.value = false;
    }
  };

  const confirmSwitchDirect = (): void => {
    const current = activePrompt.value;
    if (!current || current.mode !== 'switch' || isHydrating.value) return;
    const resolve = current.resolve;
    resetPromptState();
    resolve('switch-direct');
  };

  const cancelPrompt = (): void => {
    const current = activePrompt.value;
    if (!current || isHydrating.value) return;
    resetPromptState();
    if (current.mode === 'fallback') {
      current.resolve({ proceed: false, clearMarkers: false });
    } else {
      current.resolve('cancel');
    }
  };

  return {
    activePrompt,
    isHydrating,
    hydrationProgress,
    hydrationError,
    clearMarkersChecked,
    confirmFallback,
    confirmSwitchHydrate,
    confirmSwitchDirect,
    cancelPrompt,
  };
}

export function computeCloudHydrationProgressPercent(
  progress: CloudExportHydrationProgress | null,
): number | null {
  if (!progress || progress.total <= 0) return null;
  return Math.min(100, Math.round((progress.completed / progress.total) * 100));
}

export function formatCloudHydrationProgressText(
  progress: CloudExportHydrationProgress | null,
  t: (key: string, values?: Record<string, string | number>) => string,
): string {
  if (!progress) return '';
  if (progress.phase === 'memories') {
    return t('syncUi.cloud.incompleteDialog.progressMemories', { book: progress.bookTitle ?? '' });
  }
  if (progress.phase === 'chapters') {
    return t('syncUi.cloud.incompleteDialog.progressChapters', {
      book: progress.bookTitle ?? '',
      completed: progress.completed,
      total: progress.total,
    });
  }
  return t('syncUi.cloud.incompleteDialog.progressChecking', {
    completed: progress.completed,
    total: progress.total,
  });
}
