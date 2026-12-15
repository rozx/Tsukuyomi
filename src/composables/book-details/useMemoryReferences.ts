import { computed, ref, toValue, watch, onUnmounted } from 'vue';
import type { MaybeRefOrGetter, Ref } from 'vue';
import type {
  Novel,
  Chapter,
  Terminology,
  CharacterSetting,
  ScoreBreakdown,
} from 'src/models/novel';
import type { MemoryReference } from 'src/components/novel/memory-reference-types';
import { getNameTranslation } from 'src/services/localization/selection';
import { addMemoryChangeListener } from 'src/services/memory-cache';
import { EmbeddingQueue } from 'src/services/embedding-queue';
import {
  buildChapterSemanticQuery,
  selectRelevantMemoriesForChunk,
} from 'src/services/agent-base/chunk/chunk-memories';

/** 后台批量嵌入持续派发 embedding-updated 时的合并防抖窗口（ms） */
const BACKGROUND_EMBEDDING_DEBOUNCE_MS = 2000;

export interface UseMemoryReferencesOptions {
  /** 为 true 时延迟响应记忆变更事件（如前台翻译中且记忆弹窗未打开），解除后合并刷新一次 */
  deferRefresh?: MaybeRefOrGetter<boolean>;
}

/** 页面三变体共用的记忆预览；输入变化即废弃旧请求。 */
export function useMemoryReferences(
  book: Readonly<Ref<Novel | undefined | null>>,
  chapter: Readonly<Ref<Chapter | null>>,
  terms: Readonly<Ref<Terminology[]>>,
  characters: Readonly<Ref<CharacterSetting[]>>,
  options?: UseMemoryReferencesOptions,
) {
  const usedMemoryReferences = ref<MemoryReference[]>([]);
  const isLoadingMemoryReferences = ref(false);
  const mergedScoreBreakdowns = ref<Record<string, ScoreBreakdown>>({});
  let timer: ReturnType<typeof setTimeout> | null = null;
  let requestId = 0;
  let disposed = false;
  let deferredDirty = false;
  const input = computed(() => {
    const targetLanguage = book.value?.targetLanguage ?? 'zh-CN';
    return {
      bookId: book.value?.id,
      chapterId: chapter.value?.id,
      targetLanguage,
      text: chapter.value?.content?.map((paragraph) => paragraph.text).join('\n') ?? '',
      semanticQuery: buildChapterSemanticQuery(chapter.value ?? undefined, targetLanguage),
      terms: terms.value,
      characters: characters.value,
    };
  });
  // 序列化同时固定本次评分输入，不让等待中的实体修改改变旧请求。
  const inputKey = computed(() => {
    const { terms, characters, ...base } = input.value;
    const names = (
      entity: Terminology | CharacterSetting | CharacterSetting['aliases'][number],
    ) => [entity.name, getNameTranslation(entity, base.targetLanguage)?.translation ?? ''];
    return JSON.stringify({
      ...base,
      terms: terms.map(names),
      characters: characters.map((character) => [names(character), character.aliases.map(names)]),
    });
  });
  const clear = () => {
    usedMemoryReferences.value = [];
    mergedScoreBreakdowns.value = {};
  };
  const refreshReferencedMemories = async () => {
    if (disposed) return;
    deferredDirty = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const id = ++requestId;
    const key = inputKey.value;
    const snapshot = JSON.parse(JSON.stringify(input.value)) as typeof input.value;
    const current = () => !disposed && requestId === id && inputKey.value === key;
    if (!snapshot.bookId || !snapshot.text.trim()) {
      clear();
      isLoadingMemoryReferences.value = false;
      return;
    }
    isLoadingMemoryReferences.value = true;
    try {
      const { memories, breakdowns } = await selectRelevantMemoriesForChunk(
        snapshot.bookId,
        snapshot.text,
        snapshot.terms,
        snapshot.characters,
        snapshot.semanticQuery,
        snapshot.targetLanguage,
      );
      if (!current()) return;
      mergedScoreBreakdowns.value = breakdowns;
      usedMemoryReferences.value = memories.map((memory) => ({
        memoryId: memory.id,
        summary: memory.summary,
        accessedAt: memory.lastAccessedAt,
        toolName: 'search_memories' as const,
      }));
    } catch (error) {
      if (current()) console.warn('Failed to compute memory preview:', error);
    } finally {
      if (current()) isLoadingMemoryReferences.value = false;
    }
  };
  const scheduleMemoryPreview = (delayMs = 500, opts?: { preserveCurrent?: boolean }) => {
    ++requestId;
    if (timer) clearTimeout(timer);
    if (!opts?.preserveCurrent) {
      clear();
    }
    isLoadingMemoryReferences.value = false;
    if (disposed || !input.value.bookId || !input.value.text.trim()) {
      clear();
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      void refreshReferencedMemories();
    }, delayMs);
  };
  watch(
    inputKey,
    () => {
      deferredDirty = false;
      scheduleMemoryPreview();
    },
    { immediate: true, flush: 'sync' },
  );
  if (options?.deferRefresh !== undefined) {
    watch(
      () => Boolean(toValue(options.deferRefresh)),
      (deferred) => {
        if (!deferred && deferredDirty) {
          deferredDirty = false;
          scheduleMemoryPreview(500, { preserveCurrent: true });
        }
      },
    );
  }
  const unsubscribeMemory = addMemoryChangeListener(({ detail }) => {
    if (detail.bookId !== book.value?.id || detail.action === 'accessed') return;
    if (toValue(options?.deferRefresh)) {
      deferredDirty = true;
      return;
    }
    if (detail.action === 'embedding-updated' && EmbeddingQueue.isRunning()) {
      scheduleMemoryPreview(BACKGROUND_EMBEDDING_DEBOUNCE_MS, { preserveCurrent: true });
      return;
    }
    scheduleMemoryPreview();
  });
  onUnmounted(() => {
    unsubscribeMemory();
    disposed = true;
    deferredDirty = false;
    ++requestId;
    if (timer) clearTimeout(timer);
    isLoadingMemoryReferences.value = false;
  });
  return {
    usedMemoryReferences,
    isLoadingMemoryReferences,
    mergedScoreBreakdowns,
    refreshReferencedMemories,
    scheduleMemoryPreview,
  };
}
