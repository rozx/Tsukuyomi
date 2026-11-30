import { afterEach, describe, expect, it } from 'vitest';
import './setup';
import { createApp, h, nextTick } from 'vue';
import type { App } from 'vue';
import { createI18n } from 'vue-i18n';
import PrimeVue from 'primevue/config';
import messages from '../i18n';
import MemoryReferencePanel from '../components/novel/MemoryReferencePanel.vue';
import type { ScoreBreakdown } from '../models/novel';

let app: App | undefined;
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = '';
});

async function mountPanel(breakdown: ScoreBreakdown, locale = 'zh-CN'): Promise<string> {
  app = createApp({
    setup: () => () =>
      h(MemoryReferencePanel, {
        bookId: 'b',
        alwaysExpanded: true,
        references: [
          { memoryId: 'm1', summary: '敬称约定', accessedAt: 0, toolName: 'search_memories' },
        ],
        scoreBreakdowns: { m1: breakdown },
      }),
  });
  app
    .use(createI18n({ legacy: false, locale, messages }))
    .use(PrimeVue)
    .mount(document.body.appendChild(document.createElement('div')));
  await nextTick();
  return document.querySelector('.score-tooltip')!.textContent!.replace(/\s+/g, ' ');
}

describe('参考记忆面板的相关度明细', () => {
  it('新版明细列出语义与字面证据、命中的原文写法，相关度取较强的一项', async () => {
    const tooltip = await mountPanel({
      version: 2,
      scoringMode: 'semantic',
      semantic: 0.12,
      keyword: 1,
      recency: 0.5,
      semanticWeighted: 0.12,
      keywordWeighted: 1,
      recencyWeighted: 0,
      total: 1,
      similarity: 0.37,
      matchedPhrase: 'ヴァシリ殿',
    });
    expect(tooltip).toContain('语义置信');
    expect(tooltip).toContain('余弦 0.37');
    expect(tooltip).toContain('字面证据');
    expect(tooltip).toContain('原文里出现了「ヴァシリ殿」');
    expect(tooltip).toContain('相关度1.00');
    // 不再显示旧的权重列与时间衰减
    expect(tooltip).not.toContain('权重');
    expect(tooltip).not.toContain('时间衰减');
  });

  it('没有命中原文写法、没有语义向量时不显示对应的行', async () => {
    const tooltip = await mountPanel({
      version: 2,
      scoringMode: 'fallback',
      semantic: 0,
      keyword: 0.45,
      recency: 0.5,
      semanticWeighted: 0,
      keywordWeighted: 0.45,
      recencyWeighted: 0,
      total: 0.45,
    });
    expect(tooltip).not.toContain('余弦');
    expect(tooltip).not.toContain('原文里出现了');
    expect(tooltip).toContain('相关度0.45');
  });

  it('旧翻译记录保存的明细仍按三项加权的表格显示，并带上当时的权重', async () => {
    const tooltip = await mountPanel({
      scoringMode: 'semantic',
      semantic: 0.8,
      keyword: 0.5,
      recency: 1,
      semanticWeighted: 0.68,
      keywordWeighted: 0.05,
      recencyWeighted: 0.05,
      total: 0.78,
    });
    expect(tooltip).toContain('权重');
    expect(tooltip).toContain('×0.85');
    expect(tooltip).toContain('时间衰减');
    expect(tooltip).toContain('相关度0.78');

    app?.unmount();
    const fallback = await mountPanel({
      semantic: 0,
      keyword: 1,
      recency: 1,
      semanticWeighted: 0,
      keywordWeighted: 0.75,
      recencyWeighted: 0.25,
      total: 1,
    });
    expect(fallback).toContain('×0.75');
  });

  it('英文界面的明细同样可用', async () => {
    const tooltip = await mountPanel(
      {
        version: 2,
        scoringMode: 'semantic',
        semantic: 0.6,
        keyword: 0.9,
        recency: 0.5,
        semanticWeighted: 0.6,
        keywordWeighted: 0.9,
        recencyWeighted: 0,
        total: 0.9,
        similarity: 0.5,
        matchedPhrase: 'ホワイト',
      },
      'en-US',
    );
    expect(tooltip).toContain('cosine 0.50');
    expect(tooltip).toContain('The source contains "ホワイト"');
    expect(tooltip).toContain('Relevance0.90');
  });
});
