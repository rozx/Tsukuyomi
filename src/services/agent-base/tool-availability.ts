import { useSettingsStore } from 'src/stores/settings';
import { isLocalEmbeddingEffectivelyEnabled } from 'src/utils/local-embedding';

/**
 * 基底 · 工具现在能不能用（决定向模型提供哪些工具时用）。
 * 网络搜索的可用性在 web-search 的 isWebSearchAvailable。
 */

/**
 * 本地嵌入是否有效启用（桌面端且用户打开了开关）；依赖嵌入的工具（如章节语义搜索）据此提供。
 * 读不到设置时按未启用处理，避免还没初始化就向模型提供用不了的工具。
 */
export function isLocalEmbeddingAvailable(): boolean {
  try {
    return isLocalEmbeddingEffectivelyEnabled(useSettingsStore().settings.enableLocalEmbedding);
  } catch {
    return false;
  }
}
