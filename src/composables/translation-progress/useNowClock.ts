import { ref, toValue, watch, onMounted, onUnmounted, type MaybeRefOrGetter } from 'vue';

/**
 * 1Hz 响应式时钟。
 *
 * 用于驱动持续刷新的时长 / ETA 计算。支持按需启停：仅当 `active` 为 true
 * 且组件已挂载时运行 setInterval，非活跃与卸载时立即清理，避免闲置空转。
 */
export function useNowClock(active: MaybeRefOrGetter<boolean> = true) {
  const now = ref(Date.now());
  let nowTimer: number | null = null;
  let mounted = false;

  const stop = () => {
    if (nowTimer !== null) {
      clearInterval(nowTimer);
      nowTimer = null;
    }
  };

  const start = () => {
    if (nowTimer !== null) return;
    now.value = Date.now();
    nowTimer = window.setInterval(() => {
      now.value = Date.now();
    }, 1000);
  };

  const sync = (isActive: boolean) => {
    if (mounted && isActive) {
      start();
    } else {
      stop();
    }
  };

  const onVisibilityChange = () => {
    if (mounted && document.visibilityState === 'visible' && Boolean(toValue(active))) {
      now.value = Date.now();
    }
  };

  watch(() => Boolean(toValue(active)), sync);

  onMounted(() => {
    mounted = true;
    sync(Boolean(toValue(active)));
    document.addEventListener('visibilitychange', onVisibilityChange);
  });

  onUnmounted(() => {
    mounted = false;
    stop();
    document.removeEventListener('visibilitychange', onVisibilityChange);
  });

  return { now };
}
