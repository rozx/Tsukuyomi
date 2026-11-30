<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import type { ScoreBreakdown } from 'src/models/novel';

/** 新版打分明细：相关度取语义与字面证据中较强的一项 */
defineProps<{ breakdown: ScoreBreakdown }>();
const { t } = useI18n();
</script>

<template>
  <div class="space-y-1.5">
    <div class="flex justify-between text-moon-100/40 pb-1 border-b border-white/10">
      <span>{{ t('memoryUi.evidence') }}</span>
      <span class="tabular-nums">{{ t('memoryUi.confidence') }}</span>
    </div>
    <div class="flex justify-between gap-2 text-moon-100/70">
      <span class="min-w-0">
        {{ t('memoryUi.semanticConfidence') }}
        <span v-if="breakdown.similarity !== undefined" class="text-moon-100/40">
          {{
            t('memoryUi.cosineSimilarity', {
              value: breakdown.similarity!.toFixed(2),
            })
          }}
        </span>
      </span>
      <span class="tabular-nums">
        {{ breakdown.semantic.toFixed(2) }}
      </span>
    </div>
    <div class="flex justify-between gap-2 text-moon-100/70">
      <span>{{ t('memoryUi.literalEvidence') }}</span>
      <span class="tabular-nums">
        {{ breakdown.keyword.toFixed(2) }}
      </span>
    </div>
    <p v-if="breakdown.matchedPhrase" class="m-0 text-moon-100/50 break-words">
      {{
        t('memoryUi.matchedPhrase', {
          phrase: breakdown.matchedPhrase,
        })
      }}
    </p>
  </div>
</template>
