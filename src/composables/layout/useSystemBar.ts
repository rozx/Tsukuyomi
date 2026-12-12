import { ref, type ComponentPublicInstance } from 'vue';
import { useToastHistory } from 'src/composables/useToastHistory';
import { useSyncComputations } from 'src/composables/useSyncPendingChanges';

type TogglePanel = { toggle: (event: Event) => void };

/**
 * AppHeader / MobileSysBar / TabletSysBar 共享的脚本逻辑：
 * - 通知徽标、同步状态分类
 * - ToastHistoryDialog / SyncStatusPanel 的 ref + toggle handler
 *
 * 模板结构（class、布局）保持各变体自定义。
 */
export function useSystemBar() {
  const { unreadCount } = useToastHistory();
  const { pendingCount, syncState, syncIcon, nextSyncTime } = useSyncComputations();

  const toastHistoryRef = ref<ComponentPublicInstance<TogglePanel> | null>(null);
  const syncPanelRef = ref<TogglePanel | null>(null);

  const toggleHistory = (event: Event) => toastHistoryRef.value?.toggle(event);
  const toggleSync = (event: Event) => syncPanelRef.value?.toggle(event);

  return {
    unreadCount,
    pendingCount,
    syncState,
    syncIcon,
    nextSyncTime,
    toastHistoryRef,
    syncPanelRef,
    toggleHistory,
    toggleSync,
  };
}
