import { importCancelled, importError } from './import-error';

import type { ImportDraft, ImportMetadataValue, ImportSource } from 'src/models/import';
import { ImportRepository } from './import-repository';
import { ImportSourceService } from './import-source-service';
import { ImportDraftService, invalidateImportPreview } from './import-draft-service';
import { agentText } from 'src/i18n/translate';
import {
  searchWeb,
  type WebFeedbackEntry,
  type WebSearchResult,
} from 'src/services/agent-base/app/web-search';
import type { ImportFailure } from 'src/models/import-feedback';
import { runAbortable } from 'src/utils/abortable-operation';

/**
 * 网络失败的自有说明转为带身份的记录：模型读取时投影为简中，工作台事件按界面语言重新投影；
 * 外部原始诊断（无身份）保持原文字符串。
 */
function webNotice(code: string, entry: WebFeedbackEntry): ImportFailure {
  return {
    code,
    message: agentText(`aiWebFeedback.${entry.key}`, entry.values),
    localization: { key: `importUi.web.${entry.key}`, values: { ...entry.values } },
  };
}

/** 搜索失败时返回给模型的 error / error_code / message；成功时为空 */
function searchFailureFields(searched: WebSearchResult): {
  error?: string | ImportFailure;
  error_code?: string;
  message?: string | ImportFailure;
} {
  if (searched.success) return {};
  const { error, message } = searched.feedback;
  const reason = error ? webNotice(searched.error_code, error) : searched.detail;
  return {
    ...(reason ? { error: reason } : {}),
    error_code: searched.error_code,
    message: webNotice(searched.error_code, message),
  };
}

export class ImportMetadataService {
  static async prepareSearch(taskId: string, query: string, signal?: AbortSignal) {
    const task = await ImportRepository.getTask(taskId);
    if (!task) throw importError('TASK_NOT_FOUND', 'taskNotFoundTheImportTaskDoesNotExist', {});
    if (typeof query !== 'string' || !query.trim() || query.length > 1000)
      throw importError('INVALID_QUERY', 'invalidQueryInvalidMetadataSearchQuery', {});
    const searched = await runAbortable(signal, () => searchWeb(query, signal));
    const newSources: ImportSource[] = [];
    const results: { title: string; snippet: string; url: string; sourceId: string }[] = [];
    const seen = new Map<string, ImportSource>();
    for (const item of searched.success ? searched.results : []) {
      if (typeof item.url !== 'string') continue;
      try {
        const prepared = await ImportSourceService.prepareMetadataUrl(
          taskId,
          item.url,
          String(item.title ?? item.url),
        );
        const key = `${prepared.source.url}${prepared.source.anchor ?? ''}`;
        const source = seen.get(key) ?? prepared.source;
        if (!seen.has(key) && prepared.isNew) newSources.push(source);
        seen.set(key, source);
        results.push({
          title: String(item.title ?? ''),
          snippet: String(item.snippet ?? '').slice(0, 4000),
          url: source.url!,
          sourceId: source.id,
        });
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith('INVALID_URL')) throw error;
      }
    }
    if (signal?.aborted) throw signal.reason ?? importCancelled('searchCancelled');
    return {
      newSources,
      result: {
        success: searched.success,
        results,
        ...searchFailureFields(searched),
        ...(searched.success && searched.answer ? { answer: searched.answer } : {}),
        purpose: 'metadata-only' as const,
      },
    };
  }

  static async propose(
    taskId: string,
    revision: number,
    proposal: {
      field: keyof ImportDraft['metadata'];
      value: string;
      sourceId?: string;
      resourceId?: string;
    },
  ): Promise<ImportDraft> {
    return ImportDraftService.edit(taskId, {
      baseDraftRevision: revision,
      operations: [{ op: 'set_metadata', ...proposal }],
    });
  }

  /** 由字段候选的实际用户按钮调用，决定仅绑定当前版本和此候选。 */
  static async adopt(taskId: string, candidateId: string, revision: number): Promise<ImportDraft> {
    return ImportRepository.mutateTask(taskId, (task) => {
      if (task.draft.revision !== revision)
        throw importError(
          'DRAFT_CHANGED',
          'draftChangedTheDraftChangedReviewMetadataCandidates',
          {},
        );
      const candidate = task.draft.metadataCandidates?.find((item) => item.id === candidateId);
      if (!candidate || candidate.scopeRevision !== task.draft.novelScope.revision)
        throw importError('METADATA_CHANGED', 'metadataChangedTheCandidateOrNovelScopeChanged', {});
      task.draft.metadata[candidate.field] = { ...candidate.value, adopted: true };
      task.draft.metadataCandidates = task.draft.metadataCandidates!.filter(
        (item) => item.id !== candidateId,
      );
      task.draft.revision++;
      invalidateImportPreview(task);
      return Promise.resolve(task.draft);
    });
  }

  static async setAdoption(
    taskId: string,
    field: keyof ImportDraft['metadata'],
    adopted: boolean,
    revision: number,
  ): Promise<ImportDraft> {
    return ImportRepository.mutateTask(taskId, (task) => {
      if (task.draft.revision !== revision)
        throw importError('DRAFT_CHANGED', 'draftChangedTheDraftChanged', {});
      const value = task.draft.metadata[field];
      if (!value || typeof adopted !== 'boolean')
        throw importError(
          'INVALID_OPERATION',
          'invalidOperationInvalidMetadataFieldOrSelection',
          {},
        );
      value.adopted = adopted;
      task.draft.revision++;
      invalidateImportPreview(task);
      return Promise.resolve(task.draft);
    });
  }

  /** 在应用事务前按需产生持久值，草稿与对话不反复保存图片 base64。 */
  static async resolveCover(taskId: string, value: ImportMetadataValue): Promise<string> {
    if (!value.value.startsWith('resource:')) {
      const url = new URL(value.value);
      if (!['http:', 'https:'].includes(url.protocol))
        throw importError('INVALID_COVER', 'invalidCoverCoverURLsCannotUseTemporaryObject', {});
      return url.href;
    }
    if (!value.resourceId || !value.sourceId)
      throw importError('INVALID_COVER', 'invalidCoverTheCoverResourceReferenceIsMissing', {});
    const resource = await ImportRepository.getResource(taskId, value.resourceId);
    const source = await ImportRepository.getSource(taskId, value.sourceId);
    if (
      resource?.kind !== 'input' ||
      !resource.blob.type.startsWith('image/') ||
      (resource.sourceId !== source.id && source.inputResourceId !== resource.id)
    )
      throw importError('INVALID_COVER', 'invalidCoverTheImageResourceIsUnavailable', {});
    if (resource.blob.size > 10 * 1024 * 1024)
      throw importError('COVER_LIMIT', 'coverLimitTheCoverExceedsMiB', {});
    const bytes = new Uint8Array(await resource.blob.arrayBuffer());
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 32768)
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
    return `data:${resource.blob.type};base64,${btoa(binary)}`;
  }
}
