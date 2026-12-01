import type { AppLocale } from 'src/models/locale';
import type { HelpContent, HelpDocument } from 'src/models/help';
import { HelpService, resolveHelpSection } from 'src/services/help-service';
import { localizedErrorCode } from 'src/utils/localized-error';
import { isUsageHelpDoc } from './help-search';

/**
 * 基底 · 内置帮助文档的列出、读取与定位。站内 Agent 的工具与外部 Agent（MCP）的工具共用；
 * 搜索在 help-search。帮助正文按调用方给的语言读取。
 */

/** 列出帮助文档；默认只有使用文档，includeReleaseNotes 时带上更新日志 */
export async function listHelpDocs(
  locale: AppLocale,
  options: { includeReleaseNotes?: boolean } = {},
): Promise<HelpDocument[]> {
  const docs = await HelpService.getIndex(locale);
  return options.includeReleaseNotes ? docs : docs.filter(isUsageHelpDoc);
}

/** 读取一篇帮助文档（正文与各节标题）；没有这篇文档时为 null，读取失败照常抛出 */
export async function readHelpDoc(docId: string, locale: AppLocale): Promise<HelpContent | null> {
  try {
    return await HelpService.getDocument(docId, locale);
  } catch (error) {
    if (localizedErrorCode(error) === 'HELP_DOCUMENT_NOT_FOUND') return null;
    throw error;
  }
}

/**
 * 确定要打开的帮助文档与其中的一节（只查目录，不读正文）。
 * 节的旧锚点按文档的别名换成现在的锚点；没有给节时不带 section。没有这篇文档时为 null。
 */
export async function resolveHelpDocTarget(
  docId: string,
  sectionId: string | undefined,
  locale: AppLocale,
): Promise<{ doc: HelpDocument; section?: string } | null> {
  const doc = (await HelpService.getIndex(locale)).find((entry) => entry.id === docId);
  if (!doc) return null;
  return sectionId ? { doc, section: resolveHelpSection(doc, sectionId) } : { doc };
}
