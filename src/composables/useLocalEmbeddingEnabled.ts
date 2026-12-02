import { computed } from 'vue';
import { useSettingsStore } from 'src/stores/settings';
import { isLocalEmbeddingEffectivelyEnabled } from 'src/utils/local-embedding';

/**
 * 本地嵌入是否实际生效（设置开着且不是手机端）。
 *
 * 嵌入关闭时队列仍会收下新记忆（保留 pending，开启后再处理），所以界面上
 * 「向量化进行中」一类的进度和入口都要先看它，不能只看队列状态。
 */
export function useLocalEmbeddingEnabled() {
  const settings = useSettingsStore();
  return computed(() => isLocalEmbeddingEffectivelyEnabled(settings.settings.enableLocalEmbedding));
}
