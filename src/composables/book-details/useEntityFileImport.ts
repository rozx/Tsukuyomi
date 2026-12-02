import { useI18n } from 'vue-i18n';
import { v4 } from 'uuid';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import type { MessageKey } from 'src/i18n/types';
import { resolveAppLocale } from 'src/models/locale';
import type { Novel } from 'src/models/novel';
import { importEntities } from 'src/services/agent-base/worldbuilding/entities';
import type { EntityByKind, EntityKind } from 'src/services/agent-base/worldbuilding/entities';
import { revertEntityImport } from 'src/services/agent-base/worldbuilding/entity-restore';
import { localizedErrorMessage } from 'src/utils/localized-error';
import { entityImportIssueMessageKey } from './manual-entity-edits';

/**
 * 术语 / 角色面板从文件导入：读文件由面板给的函数完成，写入与撤销经由基底。
 * 整次导入保留文件的语言归属，并按稳定身份做差异写入；逐条校验不通过时整批不导入。
 * 返回交给 useFilePicker().createFileSelectHandler 的处理函数。
 */
export function useEntityFileImport<K extends EntityKind>(options: {
  kind: K;
  book: () => Novel | null;
  /** 读取文件并检查格式（各自数据服务的导入解析） */
  readFile: (file: File) => Promise<EntityByKind[K][]>;
  text: {
    /** 文件里没有条目 */
    empty: MessageKey;
    /** 导入完成，带 {count} {added} {updated} */
    imported: MessageKey;
    /** 出错又没有更具体说明时的兜底 */
    unknown: MessageKey;
  };
}): (file: File) => Promise<void> {
  const { t, locale } = useI18n();
  const toast = useToastWithHistory();
  const fail = (detail: string, severity: 'warn' | 'error', life: number) =>
    toast.add({ severity, summary: t('panelUi.importFailed'), detail, life });

  return async (file) => {
    try {
      const entries = await options.readFile(file);
      if (entries.length === 0) return fail(t(options.text.empty), 'warn', 3000);

      const bookId = options.book()?.id;
      if (!bookId) return fail(t('panelUi.noBook'), 'error', 3000);

      const result = await importEntities(options.kind, bookId, entries);
      if (!result.ok) {
        return fail(
          t(entityImportIssueMessageKey(result.issue), { name: result.name }),
          'error',
          5000,
        );
      }
      const revertOperationId = v4();
      toast.add({
        severity: 'success',
        summary: t('panelUi.imported'),
        detail: t(options.text.imported, {
          count: entries.length,
          added: result.addedIds.length,
          updated: result.updatedBefore.length,
        }),
        life: 3000,
        // 撤销导入：删除新增条目，把被更新的条目恢复成导入之前的样子
        onRevert: () => revertEntityImport(bookId, options.kind, result, revertOperationId),
      });
    } catch (error) {
      fail(
        localizedErrorMessage(error, resolveAppLocale(locale.value), options.text.unknown),
        'error',
        5000,
      );
    }
  };
}
