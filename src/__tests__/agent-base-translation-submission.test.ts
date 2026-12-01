import { describe, expect, it } from 'vitest';
import type { AppLocale } from 'src/models/locale';
import type { Paragraph, Translation } from 'src/models/novel';
import {
  validateTranslationSubmission,
  type SubmissionValidationOptions,
} from 'src/services/agent-base/translation-submission';

function paragraph(id: string, text: string, translations: Translation[] = []): Paragraph {
  return { id, text, selectedTranslationId: translations[0]?.id ?? '', translations };
}

function version(id: string, text: string, language?: AppLocale): Translation {
  return { id, translation: text, aiModelId: 'model-1', ...(language ? { language } : {}) };
}

const CHAPTER = [
  paragraph('abc12345', '彼女は窓を開けた。'),
  paragraph('def67890', '「ただいま」と彼は言った。'),
  paragraph('0a1b2c3d', '◇◇◇'),
];

/** 只做两边都有的校验：条目写法、段落 ID、批内重复 */
function validate(
  items: readonly unknown[],
  options: Partial<SubmissionValidationOptions> = {},
  paragraphs: readonly Paragraph[] = CHAPTER,
) {
  return validateTranslationSubmission(paragraphs, items, {
    targetLanguage: 'zh-CN',
    idCorrection: 'unique-candidate',
    ...options,
  });
}

describe('基底 · 提交译文的校验（add_translation_batch 与 submit_translations 共用）', () => {
  describe('条目写法', () => {
    it('通过的条目按提交顺序给出段落、译文与在批次里的位置', () => {
      const result = validate([
        { paragraph_id: 'def67890', translated_text: '“我回来了。”他说。' },
        { paragraph_id: 'abc12345', translated_text: '她打开了窗。' },
      ]);

      expect(result.failed).toEqual([]);
      expect(result.warnings).toEqual([]);
      expect(result.corrections).toEqual([]);
      expect(result.accepted).toEqual([
        { index: 0, paragraph: CHAPTER[1], text: '“我回来了。”他说。', duplicate: false },
        { index: 1, paragraph: CHAPTER[0], text: '她打开了窗。', duplicate: false },
      ]);
    });

    it('不是对象的条目：EMPTY_PARAGRAPH_ITEM', () => {
      const result = validate([null, 'abc12345', 42]);

      expect(result.accepted).toEqual([]);
      expect(result.failed).toEqual([
        { index: 0, id: null, code: 'EMPTY_PARAGRAPH_ITEM' },
        { index: 1, id: null, code: 'EMPTY_PARAGRAPH_ITEM' },
        { index: 2, id: null, code: 'EMPTY_PARAGRAPH_ITEM' },
      ]);
    });

    it('缺 paragraph_id：分清没写、只有空白、只写了旧的 index', () => {
      const result = validate([
        { translated_text: '译文' },
        { paragraph_id: '   ', translated_text: '译文' },
        { index: 0, translated_text: '译文' },
        { paragraph_id: 7, translated_text: '译文' },
      ]);

      expect(result.failed).toEqual([
        { index: 0, id: null, code: 'MISSING_PARAGRAPH_ID', reason: 'absent' },
        { index: 1, id: null, code: 'MISSING_PARAGRAPH_ID', reason: 'blank' },
        { index: 2, id: null, code: 'MISSING_PARAGRAPH_ID', reason: 'legacy_index' },
        { index: 3, id: null, code: 'MISSING_PARAGRAPH_ID', reason: 'absent' },
      ]);
    });

    it('同时写了 paragraph_id 和 index 时按 paragraph_id 处理', () => {
      const result = validate([{ paragraph_id: 'abc12345', index: 9, translated_text: '译文' }]);

      expect(result.failed).toEqual([]);
      expect(result.accepted.map((item) => item.paragraph.id)).toEqual(['abc12345']);
    });

    it('译文没写、不是字符串或只有空白：MISSING_TRANSLATION', () => {
      const result = validate([
        { paragraph_id: 'abc12345' },
        { paragraph_id: 'def67890', translated_text: 12 },
        { paragraph_id: '0a1b2c3d', translated_text: ' \n ' },
      ]);

      expect(result.accepted).toEqual([]);
      expect(result.failed).toEqual([
        { index: 0, id: 'abc12345', code: 'MISSING_TRANSLATION' },
        { index: 1, id: 'def67890', code: 'MISSING_TRANSLATION' },
        { index: 2, id: '0a1b2c3d', code: 'MISSING_TRANSLATION' },
      ]);
    });

    it('paragraph_id 两侧的空白不算拼写偏差；译文原样保留', () => {
      const result = validate([{ paragraph_id: ' abc12345 ', translated_text: ' 她打开了窗。 ' }]);

      expect(result.corrections).toEqual([]);
      expect(result.accepted).toEqual([
        { index: 0, paragraph: CHAPTER[0], text: ' 她打开了窗。 ', duplicate: false },
      ]);
    });
  });

  describe('段落 ID 的认定与纠正', () => {
    it('候选唯一即纠正（unique-candidate）：编辑距离 2 以内，记下纠正前后的写法', () => {
      const result = validate([{ paragraph_id: 'abc12x4y', translated_text: '她打开了窗。' }]);

      expect(result.failed).toEqual([]);
      expect(result.corrections).toEqual([
        { index: 0, from: 'abc12x4y', to: 'abc12345', distance: 2 },
      ]);
      expect(result.accepted[0]?.paragraph.id).toBe('abc12345');
    });

    it('要前缀佐证才纠正（prefix-confirmed）：前缀出自候选段落的原文时纠正', () => {
      const result = validate(
        [
          {
            paragraph_id: 'abc12x4y',
            original_text_prefix: '彼女は',
            translated_text: '她打开了窗。',
          },
        ],
        { idCorrection: 'prefix-confirmed' },
      );

      expect(result.corrections).toEqual([
        { index: 0, from: 'abc12x4y', to: 'abc12345', distance: 2 },
      ]);
      expect(result.accepted[0]?.paragraph.id).toBe('abc12345');
    });

    it('prefix-confirmed：没给前缀或前缀对不上候选段落时不纠正，并说明候选与原因', () => {
      const result = validate(
        [
          { paragraph_id: 'abc12x4y', translated_text: '她打开了窗。' },
          { paragraph_id: 'def67x9y', original_text_prefix: '彼女は', translated_text: '译文' },
        ],
        { idCorrection: 'prefix-confirmed' },
      );

      expect(result.corrections).toEqual([]);
      expect(result.accepted).toEqual([]);
      expect(result.failed).toEqual([
        {
          index: 0,
          id: 'abc12x4y',
          code: 'PARAGRAPH_NOT_FOUND',
          candidate: { id: 'abc12345', distance: 2, reason: 'PREFIX_MISSING' },
        },
        {
          index: 1,
          id: 'def67x9y',
          code: 'PARAGRAPH_NOT_FOUND',
          candidate: { id: 'def67890', distance: 2, reason: 'PREFIX_MISMATCH' },
        },
      ]);
    });

    it('并列最优的候选不止一个：AMBIGUOUS_PARAGRAPH_ID，列出候选', () => {
      const result = validate([{ paragraph_id: 'abcf1111', translated_text: '译文' }], {}, [
        paragraph('abcd1111', '一つ目の段落'),
        paragraph('abce1111', '二つ目の段落'),
      ]);

      expect(result.failed).toEqual([
        {
          index: 0,
          id: 'abcf1111',
          code: 'AMBIGUOUS_PARAGRAPH_ID',
          distance: 1,
          candidateIds: ['abcd1111', 'abce1111'],
        },
      ]);
    });

    it('偏差超过编辑距离上限：PARAGRAPH_NOT_FOUND，没有候选', () => {
      const result = validate([{ paragraph_id: 'zzzz9999', translated_text: '译文' }]);

      expect(result.failed).toEqual([{ index: 0, id: 'zzzz9999', code: 'PARAGRAPH_NOT_FOUND' }]);
    });

    it('限定了可提交范围（allowedIds）：范围外的段落是 PARAGRAPH_OUT_OF_RANGE，纠正的候选也只在范围内找', () => {
      const result = validate(
        [
          { paragraph_id: 'def67890', translated_text: '“我回来了。”他说。' },
          { paragraph_id: 'def67x9y', translated_text: '译文' },
          { paragraph_id: 'abc12x4y', translated_text: '她打开了窗。' },
        ],
        { allowedIds: new Set(['abc12345']) },
      );

      expect(result.failed).toEqual([
        { index: 0, id: 'def67890', code: 'PARAGRAPH_OUT_OF_RANGE' },
        { index: 1, id: 'def67x9y', code: 'PARAGRAPH_OUT_OF_RANGE' },
      ]);
      expect(result.corrections).toEqual([
        { index: 2, from: 'abc12x4y', to: 'abc12345', distance: 2 },
      ]);
      expect(result.accepted.map((item) => item.paragraph.id)).toEqual(['abc12345']);
    });

    it('在可提交范围内、但给出的段落里没有：PARAGRAPH_NOT_FOUND', () => {
      const result = validate([{ paragraph_id: 'ffff0000', translated_text: '译文' }], {
        allowedIds: new Set(['ffff0000', 'abc12345']),
      });

      expect(result.failed).toEqual([{ index: 0, id: 'ffff0000', code: 'PARAGRAPH_NOT_FOUND' }]);
    });

    it('rejectEmptyParagraphs：空段落不接受译文；不开时照常通过', () => {
      const chapter = [paragraph('abc12345', '   '), paragraph('def67890', '本文')];
      const items = [{ paragraph_id: 'abc12345', translated_text: '译文' }];

      expect(validate(items, { rejectEmptyParagraphs: true }, chapter).failed).toEqual([
        { index: 0, id: 'abc12345', code: 'EMPTY_PARAGRAPH' },
      ]);
      expect(validate(items, {}, chapter).accepted).toHaveLength(1);
    });
  });

  describe('批内重复', () => {
    it('同一段落提交两次：后一条 DUPLICATE_PARAGRAPHS，前一条照常通过', () => {
      const result = validate([
        { paragraph_id: 'abc12345', translated_text: '她打开了窗。' },
        { paragraph_id: 'abc12345', translated_text: '她推开了窗。' },
      ]);

      expect(result.accepted.map((item) => item.text)).toEqual(['她打开了窗。']);
      expect(result.failed).toEqual([{ index: 1, id: 'abc12345', code: 'DUPLICATE_PARAGRAPHS' }]);
    });

    it('纠正后与另一条指向同一段落：按重复处理，纠正仍然记下', () => {
      const result = validate([
        { paragraph_id: 'abc12345', translated_text: '她打开了窗。' },
        { paragraph_id: 'abc12x4y', translated_text: '她推开了窗。' },
      ]);

      expect(result.corrections).toEqual([
        { index: 1, from: 'abc12x4y', to: 'abc12345', distance: 2 },
      ]);
      expect(result.failed).toEqual([{ index: 1, id: 'abc12345', code: 'DUPLICATE_PARAGRAPHS' }]);
    });

    it('认不出的 ID 重复出现：第一条报找不到，之后的报重复', () => {
      const result = validate([
        { paragraph_id: 'zzzz9999', translated_text: '译文一' },
        { paragraph_id: 'zzzz9999', translated_text: '译文二' },
      ]);

      expect(result.failed).toEqual([
        { index: 0, id: 'zzzz9999', code: 'PARAGRAPH_NOT_FOUND' },
        { index: 1, id: 'zzzz9999', code: 'DUPLICATE_PARAGRAPHS' },
      ]);
    });
  });

  describe('原文前缀（prefixValidation）', () => {
    it('不开时不看前缀', () => {
      const result = validate([
        { paragraph_id: 'abc12345', original_text_prefix: '全然違う', translated_text: '译文' },
      ]);

      expect(result.failed).toEqual([]);
      expect(result.accepted).toHaveLength(1);
    });

    it('没给、太短、对不上原文都拒收，并带上前缀与长度下限', () => {
      const result = validate(
        [
          { paragraph_id: 'abc12345', translated_text: '她打开了窗。' },
          { paragraph_id: 'def67890', original_text_prefix: 'た', translated_text: '译文' },
          { paragraph_id: '0a1b2c3d', original_text_prefix: '◆◆', translated_text: '◇◇◇' },
        ],
        { prefixValidation: true },
      );

      expect(result.accepted).toEqual([]);
      expect(result.failed).toEqual([
        { index: 0, id: 'abc12345', code: 'MISSING_ORIGINAL_TEXT_PREFIX', prefix: '' },
        {
          index: 1,
          id: 'def67890',
          code: 'ORIGINAL_TEXT_PREFIX_TOO_SHORT',
          prefix: 'た',
          limit: 3,
        },
        { index: 2, id: '0a1b2c3d', code: 'ORIGINAL_TEXT_PREFIX_MISMATCH', prefix: '◆◆' },
      ]);
    });

    it('前缀超过建议长度只提醒，不拒收；前缀两侧的空白不计', () => {
      const text = 'あいうえおかきくけこさしすせそたちつてとなにぬねの';
      const result = validate(
        [
          {
            paragraph_id: 'abc12345',
            original_text_prefix: ` ${text.slice(0, 22)} `,
            translated_text: '译文译文译文译文译文译文',
          },
        ],
        { prefixValidation: true },
        [paragraph('abc12345', text)],
      );

      expect(result.failed).toEqual([]);
      expect(result.accepted).toHaveLength(1);
      expect(result.warnings).toEqual([
        { index: 0, id: 'abc12345', code: 'ORIGINAL_TEXT_PREFIX_TOO_LONG', limit: 20 },
      ]);
    });
  });

  describe('与原文相同、与已有译文重复', () => {
    it('sourceKeptWarnings：译文与原文相同时提醒，纯符号段落不提醒；不开时不提醒', () => {
      const items = [
        { paragraph_id: 'abc12345', translated_text: ' 彼女は窓を開けた。 ' },
        { paragraph_id: '0a1b2c3d', translated_text: '◇◇◇' },
      ];

      const result = validate(items, { sourceKeptWarnings: true });
      expect(result.accepted).toHaveLength(2);
      expect(result.warnings).toEqual([{ index: 0, id: 'abc12345', code: 'SOURCE_KEPT' }]);
      expect(validate(items).warnings).toEqual([]);
    });

    it('detectDuplicates：与目标语言里已有的某个版本完全相同时标为 duplicate，仍算通过', () => {
      const chapter = [
        paragraph('abc12345', '彼女は窓を開けた。', [
          version('t1', '她打开了窗。'),
          version('t2', '她推开了窗。'),
          version('t3', 'She opened the window.', 'en-US'),
        ]),
      ];
      const submit = (text: string, targetLanguage: AppLocale = 'zh-CN') =>
        validate(
          [{ paragraph_id: 'abc12345', translated_text: text }],
          { detectDuplicates: true, targetLanguage },
          chapter,
        ).accepted[0]?.duplicate;

      expect(submit('她打开了窗。')).toBe(true);
      expect(submit('她推开了窗。')).toBe(true);
      expect(submit('她开了窗。')).toBe(false);
      // 别的语言的版本不算
      expect(submit('She opened the window.')).toBe(false);
      expect(submit('She opened the window.', 'en-US')).toBe(true);
    });

    it('不开 detectDuplicates 时一律不标 duplicate', () => {
      const chapter = [
        paragraph('abc12345', '彼女は窓を開けた。', [version('t1', '她打开了窗。')]),
      ];
      const result = validate(
        [{ paragraph_id: 'abc12345', translated_text: '她打开了窗。' }],
        {},
        chapter,
      );

      expect(result.accepted[0]?.duplicate).toBe(false);
    });
  });

  describe('译文长度（lengthWarnings）', () => {
    const long = paragraph('abc12345', 'あ'.repeat(40));

    it('简繁目标：不足原文三成或超过三倍时提醒，带百分比；不拒收', () => {
      const short = validate(
        [{ paragraph_id: 'abc12345', translated_text: '啊'.repeat(10) }],
        { lengthWarnings: true },
        [long],
      );
      expect(short.accepted).toHaveLength(1);
      expect(short.warnings).toEqual([
        { index: 0, id: 'abc12345', code: 'TRANSLATION_LENGTH_SHORT', percentage: 25 },
      ]);

      const tooLong = validate(
        [{ paragraph_id: 'abc12345', translated_text: '啊'.repeat(130) }],
        { lengthWarnings: true },
        [long],
      );
      expect(tooLong.warnings).toEqual([
        { index: 0, id: 'abc12345', code: 'TRANSLATION_LENGTH_LONG', percentage: 325 },
      ]);
    });

    it('英文目标的界限放宽到 15% 与 6 倍', () => {
      const submit = (length: number) =>
        validate(
          [{ paragraph_id: 'abc12345', translated_text: 'a'.repeat(length) }],
          { lengthWarnings: true, targetLanguage: 'en-US' },
          [long],
        ).warnings.map((warning) => warning.code);

      expect(submit(10)).toEqual([]);
      expect(submit(5)).toEqual(['TRANSLATION_LENGTH_SHORT']);
      expect(submit(130)).toEqual([]);
      expect(submit(250)).toEqual(['TRANSLATION_LENGTH_LONG']);
    });

    it('不开时不提醒', () => {
      const result = validate([{ paragraph_id: 'abc12345', translated_text: '啊' }], {}, [long]);

      expect(result.warnings).toEqual([]);
    });
  });

  describe('原文的引号（rejectMissingQuotes / restoreSourceQuotes）', () => {
    const submitQuoted = (
      text: string,
      options: Partial<SubmissionValidationOptions> = {},
      original = '「ただいま」と彼は言った。',
    ) =>
      validate(
        [{ paragraph_id: 'def67890', translated_text: text }],
        { rejectMissingQuotes: true, ...options },
        [paragraph('def67890', original)],
      );

    it('译文丢了原文的引号：MISSING_QUOTE_SYMBOLS，列出缺的开闭引号与可用写法', () => {
      const result = submitQuoted('我回来了，他说道。');

      expect(result.accepted).toEqual([]);
      expect(result.failed).toEqual([
        {
          index: 0,
          id: 'def67890',
          code: 'MISSING_QUOTE_SYMBOLS',
          missing: [
            { kind: 'open', symbol: '「', accepted: ['「', '“', '‘'] },
            { kind: 'close', symbol: '」', accepted: ['」', '”', '’'] },
          ],
        },
      ]);
    });

    it('「」写成“”或‘’都算保留了引号', () => {
      expect(submitQuoted('“我回来了。”他说。').failed).toEqual([]);
      expect(submitQuoted('‘我回来了。’他说。').failed).toEqual([]);
    });

    it('原文引号不成对时只要求确实出现的那一侧', () => {
      const original = '「ただいま、と彼は言った。';

      expect(submitQuoted('“我回来了，他说。', {}, original).failed).toEqual([]);
      expect(submitQuoted('我回来了，他说。', {}, original).failed).toMatchObject([
        { code: 'MISSING_QUOTE_SYMBOLS', missing: [{ kind: 'open', symbol: '「' }] },
      ]);
    });

    it('英文目标接受成对的直引号，落单的直引号单独报出', () => {
      const english = { targetLanguage: 'en-US' as const };

      expect(submitQuoted('"I\'m home," he said.', english).failed).toEqual([]);
      expect(submitQuoted('"I\'m home, he said.', english).failed).toMatchObject([
        { code: 'MISSING_QUOTE_SYMBOLS', missing: [{ kind: 'ascii_pair' }, {}, {}] },
      ]);
      // 简繁目标不认直引号
      expect(submitQuoted('"我回来了。"他说。').failed).toHaveLength(1);
    });

    it('原文没有引号时不检查', () => {
      expect(submitQuoted('她“打开”了窗。', {}, '彼女は窓を開けた。').failed).toEqual([]);
    });

    it('不开 rejectMissingQuotes 时丢了引号也通过', () => {
      const result = submitQuoted('我回来了，他说道。', { rejectMissingQuotes: false });

      expect(result.failed).toEqual([]);
      expect(result.accepted).toHaveLength(1);
    });

    it('restoreSourceQuotes：简繁目标把改写成“”的「」还原后再校验，通过的译文是还原后的', () => {
      const restored = submitQuoted('“我回来了。”他说。', { restoreSourceQuotes: true });
      expect(restored.accepted[0]?.text).toBe('「我回来了。」他说。');

      const untouched = submitQuoted('“我回来了。”他说。');
      expect(untouched.accepted[0]?.text).toBe('“我回来了。”他说。');
    });

    it('restoreSourceQuotes 不动英文译文', () => {
      const result = submitQuoted('“I’m home,” he said.', {
        restoreSourceQuotes: true,
        targetLanguage: 'en-US',
      });

      expect(result.accepted[0]?.text).toBe('“I’m home,” he said.');
    });

    it('还原之后再判断与已有译文是否重复', () => {
      const result = validate(
        [{ paragraph_id: 'def67890', translated_text: '“我回来了。”他说。' }],
        { restoreSourceQuotes: true, detectDuplicates: true },
        [
          paragraph('def67890', '「ただいま」と彼は言った。', [
            version('t1', '「我回来了。」他说。'),
          ]),
        ],
      );

      expect(result.accepted[0]?.duplicate).toBe(true);
    });
  });

  describe('各项校验的先后', () => {
    it('前缀没通过时不再看后面的规则，但已经产生的提醒保留', () => {
      const text = 'あいうえおかきくけこさしすせそたちつてとなにぬねの';
      const result = validate(
        [
          {
            paragraph_id: 'abc12345',
            original_text_prefix: `${text.slice(0, 21)}違`,
            translated_text: '啊',
          },
        ],
        { prefixValidation: true, lengthWarnings: true },
        [paragraph('abc12345', text)],
      );

      expect(result.failed.map((failure) => failure.code)).toEqual([
        'ORIGINAL_TEXT_PREFIX_MISMATCH',
      ]);
      expect(result.warnings.map((warning) => warning.code)).toEqual([
        'ORIGINAL_TEXT_PREFIX_TOO_LONG',
      ]);
    });

    it('与原文相同或与已有译文重复的条目不再看长度与引号', () => {
      const chapter = [
        paragraph('abc12345', '「あ」' + 'い'.repeat(30), [version('t1', '啊', 'en-US')]),
        paragraph('def67890', '5" の“パイプ'),
      ];
      const result = validate(
        [
          { paragraph_id: 'abc12345', translated_text: '啊' },
          { paragraph_id: 'def67890', translated_text: '5" の“パイプ' },
        ],
        {
          detectDuplicates: true,
          lengthWarnings: true,
          rejectMissingQuotes: true,
          targetLanguage: 'en-US',
        },
        chapter,
      );

      expect(result.failed).toEqual([]);
      expect(result.warnings).toEqual([]);
      expect(result.accepted.map((item) => item.duplicate)).toEqual([true, false]);
    });
  });
});
