import { computed, toValue, type MaybeRefOrGetter } from 'vue';
import { useUiStore } from 'src/stores/ui';

interface UseAdaptiveDialogOptions {
  desktopWidth: string;
  tabletWidth?: string;
  desktopHeight?: string;
  tabletHeight?: string;
}

export function useAdaptiveDialog(options: MaybeRefOrGetter<UseAdaptiveDialogOptions>) {
  const uiStore = useUiStore();

  const isPhone = computed(() => uiStore.deviceType === 'phone');
  const isTablet = computed(() => uiStore.deviceType === 'tablet');

  const dialogStyle = computed(() => {
    const resolved = toValue(options);

    if (isPhone.value) {
      return {
        width: '100vw',
        maxWidth: '100vw',
        height: '100dvh',
        maxHeight: '100dvh',
      };
    }

    if (isTablet.value) {
      const width = resolved.tabletWidth ?? resolved.desktopWidth;
      const height = resolved.tabletHeight ?? resolved.desktopHeight;
      return {
        width,
        maxWidth: resolved.tabletWidth ? '96vw' : '92vw',
        ...(height ? { height } : {}),
        maxHeight: resolved.tabletHeight ? '96vh' : '92vh',
      };
    }

    return {
      width: resolved.desktopWidth,
      maxWidth: '96vw',
      ...(resolved.desktopHeight ? { height: resolved.desktopHeight } : {}),
    };
  });

  const dialogClass = computed(() => {
    return isPhone.value ? 'adaptive-dialog-fullscreen' : '';
  });

  return {
    dialogStyle,
    dialogClass,
    isPhone,
    isTablet,
  };
}
