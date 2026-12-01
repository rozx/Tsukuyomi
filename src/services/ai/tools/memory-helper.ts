import type { AppLocale } from 'src/models/locale';
import { findRelatedMemories } from 'src/services/agent-base/memories';

/**
 * 兼容性类型：附件系统已被移除，保留此类型以兼容旧调用点的参数签名。
 * 新的 keyword + semantic 打分系统不再依赖此结构。
 */
export interface DeprecatedAttachmentRef {
  type: string;
  id: string;
}

/**
 * 搜索相关记忆并返回简化格式（只包含 id 和 summary；AI 需要完整内容时调用 get_memory）。
 * 检索在基底（agent-base/memories 的 findRelatedMemories）。
 *
 * @deprecated 附件系统已被移除。此函数为保持向后兼容保留原签名，第二个参数 `attachments`
 * 会被静默忽略；后续清理将把所有调用点改为直接调用基底的 `findRelatedMemories`。
 */
export async function searchRelatedMemoriesHybrid(
  bookId: string,

  _attachments: DeprecatedAttachmentRef[],
  keywords: string[],
  limit: number = 5,
  language?: AppLocale,
): Promise<Array<{ id: string; summary: string }>> {
  return findRelatedMemories(bookId, keywords, limit, language);
}
