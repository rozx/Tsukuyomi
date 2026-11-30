<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import type { ScoreBreakdown } from 'src/models/novel';

/** 旧翻译记录保存的打分明细：语义、关键词、时间衰减三项加权相加 */
const props = defineProps<{ breakdown: ScoreBreakdown }>();
const { t } = useI18n();

/** 旧记录当时用的权重：只用于展示已保存的旧明细 */
const SEMANTIC_MODE_WEIGHTS = { semantic: 0.85, keyword: 0.1, recency: 0.05 } as const;
const FALLBACK_MODE_WEIGHTS = { semantic: 0, keyword: 0.75, recency: 0.25 } as const;

function signalWeight(signal: 'semantic' | 'keyword' | 'recency'): string {
  // 更早的记录没有 scoringMode；从语义加权值推断
  const semanticMode =
    props.breakdown.scoringMode === 'semantic' ||
    (props.breakdown.scoringMode === undefined && props.breakdown.semanticWeighted > 0);
  return (semanticMode ? SEMANTIC_MODE_WEIGHTS : FALLBACK_MODE_WEIGHTS)[signal].toFixed(2);
}
</script>

<template>
  <div class="space-y-1.5">
    <!-- 表头 -->
    <div class="flex justify-between text-moon-100/40 pb-1 border-b border-white/10">
      <span class="w-16">{{ t('memoryUi.signal') }}</span>
      <span class="tabular-nums w-9 text-right">{{ t('memoryUi.rawValue') }}</span>
      <span class="tabular-nums w-9 text-right">{{ t('memoryUi.weight') }}</span>
      <span class="tabular-nums w-10 text-right">{{ t('memoryUi.weighted') }}</span>
    </div>
    <div class="flex justify-between text-moon-100/70">
      <span class="w-16">{{ t('memoryUi.semanticConfidence') }}</span>
      <span class="tabular-nums w-9 text-right">
        {{ breakdown.semantic.toFixed(2) }}
      </span>
      <span class="tabular-nums w-9 text-right text-moon-100/40">
        ×{{ signalWeight('semantic') }}
      </span>
      <span class="tabular-nums w-10 text-right">
        {{ breakdown.semanticWeighted.toFixed(2) }}
      </span>
    </div>
    <div class="flex justify-between text-moon-100/70">
      <span class="w-16">{{ t('memoryUi.keywords') }}</span>
      <span class="tabular-nums w-9 text-right">
        {{ breakdown.keyword.toFixed(2) }}
      </span>
      <span class="tabular-nums w-9 text-right text-moon-100/40">
        ×{{ signalWeight('keyword') }}
      </span>
      <span class="tabular-nums w-10 text-right">
        {{ breakdown.keywordWeighted.toFixed(2) }}
      </span>
    </div>
    <div class="flex justify-between text-moon-100/70">
      <span class="w-16">{{ t('memoryUi.timeDecay') }}</span>
      <span class="tabular-nums w-9 text-right">
        {{ breakdown.recency.toFixed(2) }}
      </span>
      <span class="tabular-nums w-9 text-right text-moon-100/40">
        ×{{ signalWeight('recency') }}
      </span>
      <span class="tabular-nums w-10 text-right">
        {{ breakdown.recencyWeighted.toFixed(2) }}
      </span>
    </div>
  </div>
</template>
