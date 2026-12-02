import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CharacterSetting, Novel, Terminology } from 'src/models/novel';
import {
  deleteEntities,
  deleteEntity,
  describeCharacter,
  describeTerm,
  entitiesInChapter,
  findEntity,
  importEntities,
  normalizeEntityPatch,
  searchEntities,
  writeEntity,
} from 'src/services/agent-base/worldbuilding/entities';
import { BookService } from 'src/services/book-service';
import { getNameTranslation } from 'src/services/localization/selection';
import { useBooksStore } from 'src/stores/books';

const BOOK_ID = 'book-entities';

function createBook(): Novel {
  const now = new Date(0);
  return {
    id: BOOK_ID,
    title: '基底测试书',
    targetLanguage: 'zh-CN',
    volumes: [
      {
        id: 'vol-1',
        title: { original: '第一卷', translation: { id: 'vt', translation: '', aiModelId: '' } },
        chapters: [
          {
            id: 'ch-1',
            title: {
              original: '第一章',
              translation: { id: 'ct', translation: '', aiModelId: '' },
            },
            content: [
              {
                id: 'p-1',
                text: 'レオンは魔力炉を見た。',
                translations: [],
                selectedTranslationId: '',
              },
            ],
            createdAt: now,
            lastEdited: now,
          },
          {
            id: 'ch-empty',
            title: { original: '空', translation: { id: 'ce', translation: '', aiModelId: '' } },
            content: [],
            createdAt: now,
            lastEdited: now,
          },
        ],
      },
    ],
    terminologies: [],
    characterSettings: [],
    createdAt: now,
    lastEdited: now,
  };
}

const name = (text: string) => ({ id: `t-${text}`, translation: text, aiModelId: '' });
const term = (id: string, original: string, translated: string, description?: string) =>
  ({
    id,
    name: original,
    translation: name(translated),
    ...(description !== undefined ? { description } : {}),
  }) satisfies Terminology;
const character = (
  id: string,
  original: string,
  translated: string,
  extra: Partial<CharacterSetting> = {},
): CharacterSetting => ({
  id,
  name: original,
  sex: undefined,
  translation: name(translated),
  aliases: [],
  ...extra,
});

const storedTerms = () => useBooksStore().getBookById(BOOK_ID)?.terminologies ?? [];
const storedCharacters = () => useBooksStore().getBookById(BOOK_ID)?.characterSettings ?? [];

describe('基底 · 术语与角色（站内工具与外部 Agent 工具共用）', () => {
  describe('补丁的规范化与校验', () => {
    const clear = { emptyTranslation: 'clear' } as const;
    const keep = { emptyTranslation: 'keep' } as const;

    it('各字段去掉首尾空白；没有给的字段不出现在补丁里', () => {
      expect(
        normalizeEntityPatch(
          'character',
          {
            name: '  レオン ',
            translation: ' 莱昂 ',
            description: '  骑士  ',
            speakingStyle: ' 沉稳 ',
            sex: 'male',
          },
          clear,
        ),
      ).toEqual({
        ok: true,
        patch: {
          name: 'レオン',
          translation: '莱昂',
          description: '骑士',
          speakingStyle: '沉稳',
          sex: 'male',
        },
      });
      expect(normalizeEntityPatch('character', {}, clear)).toEqual({ ok: true, patch: {} });
    });

    it('说明与口吻给空白表示清除；术语不带角色才有的字段', () => {
      expect(
        normalizeEntityPatch('character', { description: '  ', speakingStyle: '' }, clear),
      ).toEqual({ ok: true, patch: { description: '', speakingStyle: '' } });
      expect(
        normalizeEntityPatch(
          'term',
          { description: ' 能源 ', sex: 'robot', speakingStyle: '沉稳', aliases: 'x' },
          clear,
        ),
      ).toEqual({ ok: true, patch: { description: '能源' } });
    });

    it('名称给了却是空白算错误', () => {
      expect(normalizeEntityPatch('term', { name: '   ' }, clear)).toEqual({
        ok: false,
        issue: 'NAME_BLANK',
      });
      expect(normalizeEntityPatch('term', { name: '' }, keep)).toEqual({
        ok: false,
        issue: 'NAME_BLANK',
      });
    });

    it('译名：只有空白算错误；空字符串按调用方的约定清除或视为没给', () => {
      expect(normalizeEntityPatch('term', { translation: '   ' }, clear)).toEqual({
        ok: false,
        issue: 'TRANSLATION_BLANK',
      });
      expect(normalizeEntityPatch('term', { translation: '   ' }, keep)).toEqual({
        ok: false,
        issue: 'TRANSLATION_BLANK',
      });
      expect(normalizeEntityPatch('term', { translation: '' }, clear)).toEqual({
        ok: true,
        patch: { translation: '' },
      });
      expect(normalizeEntityPatch('term', { translation: '' }, keep)).toEqual({
        ok: true,
        patch: {},
      });
    });

    it('新建时名称与译名都必须有内容', () => {
      const create = { emptyTranslation: 'clear', create: true } as const;
      for (const input of [
        { translation: '英雄' },
        { name: 'hero' },
        { name: '  ', translation: '英雄' },
        { name: 'hero', translation: '  ' },
        { name: 'hero', translation: '' },
      ]) {
        expect(normalizeEntityPatch('term', input, create)).toEqual({
          ok: false,
          issue: 'CREATE_FIELDS_REQUIRED',
        });
      }
      // 名称、译名先于别名校验
      expect(
        normalizeEntityPatch('character', { name: 'hero', aliases: [{ name: '' }] }, create),
      ).toEqual({ ok: false, issue: 'CREATE_FIELDS_REQUIRED' });
    });

    it('新建时允许不给译名（界面上手动添加）：名称仍然必须有，问题按字段报', () => {
      const create = {
        emptyTranslation: 'clear',
        create: true,
        translationOptional: true,
      } as const;
      expect(normalizeEntityPatch('term', { name: ' 塔 ' }, create)).toEqual({
        ok: true,
        patch: { name: '塔' },
      });
      expect(normalizeEntityPatch('term', { name: '塔', translation: '' }, create)).toEqual({
        ok: true,
        patch: { name: '塔', translation: '' },
      });
      for (const input of [{ translation: '塔' }, { name: '  ', translation: '塔' }]) {
        expect(normalizeEntityPatch('term', input, create)).toEqual({
          ok: false,
          issue: 'NAME_BLANK',
        });
      }
      expect(normalizeEntityPatch('term', { name: '塔', translation: '  ' }, create)).toEqual({
        ok: false,
        issue: 'TRANSLATION_BLANK',
      });
      // 其余字段照常校验
      expect(
        normalizeEntityPatch('character', { name: '塔', aliases: [{ name: '' }] }, create),
      ).toEqual({ ok: false, issue: 'ALIAS_INVALID' });
    });

    it('性别只接受 male / female / other；没给、null、空字符串视为没给，其余算错误', () => {
      for (const sex of ['male', 'female', 'other'] as const) {
        expect(normalizeEntityPatch('character', { sex }, clear)).toEqual({
          ok: true,
          patch: { sex },
        });
      }
      for (const sex of [undefined, null, '']) {
        expect(normalizeEntityPatch('character', { sex }, clear)).toEqual({ ok: true, patch: {} });
      }
      for (const sex of ['男', 'Male', 1]) {
        expect(normalizeEntityPatch('character', { sex }, clear)).toEqual({
          ok: false,
          issue: 'SEX_INVALID',
        });
      }
    });

    it('别名：名称为空白、译名不是字符串、条目不是对象、列表不是数组都算错误', () => {
      for (const aliases of [
        [{ name: '   ', translation: '太郎' }],
        [{ name: '太郎', translation: 42 }],
        [{ name: '太郎' }],
        ['太郎'],
        [null],
        '太郎',
      ]) {
        expect(normalizeEntityPatch('character', { aliases }, clear)).toEqual({
          ok: false,
          issue: 'ALIAS_INVALID',
        });
        expect(normalizeEntityPatch('character', { appendAliases: aliases }, keep)).toEqual({
          ok: false,
          issue: 'ALIAS_INVALID',
        });
      }
      expect(normalizeEntityPatch('character', { aliases: null }, clear)).toEqual({
        ok: true,
        patch: {},
      });
    });

    it('别名去掉首尾空白并保留 id；空译名只在允许清除译名时接受', () => {
      expect(
        normalizeEntityPatch(
          'character',
          {
            aliases: [
              { id: 'a1', name: ' 黒騎士 ', translation: ' 黑骑士 ' },
              { id: '', name: 'レオ', translation: '' },
            ],
          },
          clear,
        ),
      ).toEqual({
        ok: true,
        patch: {
          aliases: [
            { id: 'a1', name: '黒騎士', translation: '黑骑士' },
            { name: 'レオ', translation: '' },
          ],
        },
      });
      expect(
        normalizeEntityPatch('character', { aliases: [{ name: 'レオ', translation: ' ' }] }, keep),
      ).toEqual({ ok: false, issue: 'ALIAS_INVALID' });
    });
  });

  describe('查找', () => {
    const entries = [
      { id: 'a', name: '甲' },
      { id: 'b', name: '乙' },
      { id: 'c', name: '乙' },
    ];

    it('给了 id 只按 id 找：找不到不退回按名称匹配', () => {
      expect(findEntity(entries, { id: 'b', name: '甲' })).toEqual({
        status: 'found',
        entity: entries[1],
      });
      expect(findEntity(entries, { id: 'zzz', name: '甲' })).toEqual({ status: 'missing-id' });
    });

    it('没给 id 按名称精确匹配；同名多条不猜，没有则为 none', () => {
      expect(findEntity(entries, { name: '甲' })).toEqual({ status: 'found', entity: entries[0] });
      expect(findEntity(entries, { name: '乙' })).toEqual({ status: 'ambiguous' });
      expect(findEntity(entries, { name: '丙' })).toEqual({ status: 'none' });
      expect(findEntity(entries, {})).toEqual({ status: 'none' });
    });
  });

  describe('呈现与关键词筛选', () => {
    const terms = [
      term('t1', '魔力炉', '魔力炉', '王国的核心能源'),
      term('t2', '白銀の塔', '白银之塔'),
      term('t3', '未訳', ''),
    ];
    const characters = [
      character('c1', 'レオン', '莱昂', {
        sex: 'male',
        description: '王国骑士',
        speakingStyle: '沉稳',
        aliases: [{ id: 'a1', name: '黒騎士', translation: name('黑骑士') }],
      }),
      character('c2', 'ミナ', ''),
    ];

    it('取目标语言的译名；没有的字段不出现，缺失的别名列表按空处理', () => {
      expect(describeTerm(terms[0]!, 'zh-CN')).toEqual({
        id: 't1',
        name: '魔力炉',
        translation: '魔力炉',
        description: '王国的核心能源',
      });
      // 英文槽没有译名
      expect(describeTerm(terms[1]!, 'en-US')).toEqual({
        id: 't2',
        name: '白銀の塔',
        translation: '',
      });
      expect(describeCharacter(characters[0]!, 'zh-CN')).toEqual({
        id: 'c1',
        name: 'レオン',
        translation: '莱昂',
        sex: 'male',
        description: '王国骑士',
        speakingStyle: '沉稳',
        aliases: [{ id: 'a1', name: '黒騎士', translation: '黑骑士' }],
      });
      const legacy = { ...characters[1]!, aliases: undefined } as unknown as CharacterSetting;
      expect(describeCharacter(legacy, 'zh-CN')).toEqual({
        id: 'c2',
        name: 'ミナ',
        translation: '',
        aliases: [],
      });
    });

    it('关键词匹配名称、译名、说明，角色还匹配别名及其译名；不分大小写，保持原有顺序', () => {
      const search = (keywords: string[]) =>
        searchEntities('term', terms, keywords, { language: 'zh-CN' }).map((item) => item.id);
      expect(search(['魔力'])).toEqual(['t1']);
      expect(search(['白银'])).toEqual(['t2']);
      expect(search(['能源'])).toEqual(['t1']);
      expect(search(['塔', '魔'])).toEqual(['t1', 't2']);
      expect(search(['没有'])).toEqual([]);
      // 没有有效关键词时返回全部
      expect(search([' '])).toEqual(['t1', 't2', 't3']);

      const searchCharacters = (keywords: string[]) =>
        searchEntities('character', characters, keywords, { language: 'zh-CN' }).map(
          (item) => item.id,
        );
      expect(searchCharacters(['黒騎士'])).toEqual(['c1']);
      expect(searchCharacters(['黑骑士'])).toEqual(['c1']);
      expect(searchCharacters(['骑士'])).toEqual(['c1']);
      expect(searchCharacters(['ミナ'])).toEqual(['c2']);
    });

    it('只看译名：不匹配原名与说明，且只返回有译名的条目', () => {
      const options = { language: 'zh-CN', translationOnly: true } as const;
      expect(searchEntities('term', terms, ['魔力炉'], options).map((item) => item.id)).toEqual([
        't1',
      ]);
      expect(searchEntities('term', terms, ['能源'], options)).toEqual([]);
      expect(searchEntities('term', terms, ['未訳'], options)).toEqual([]);
      expect(searchEntities('character', characters, ['ミナ'], options)).toEqual([]);
      expect(
        searchEntities('character', characters, ['黑骑士'], options).map((item) => item.id),
      ).toEqual(['c1']);
    });

    it('模糊匹配：写法略有出入也能找到，最接近的排在前面', () => {
      const fuzzyTerms = [term('f1', 'エロ聖女', '色情圣女'), term('f2', '魔力炉', '魔力炉')];
      expect(searchEntities('term', fuzzyTerms, ['エロ性女'], { language: 'zh-CN' })).toEqual([]);
      expect(
        searchEntities('term', fuzzyTerms, ['エロ性女'], { language: 'zh-CN', fuzzy: true }).map(
          (item) => item.id,
        ),
      ).toEqual(['f1']);
    });

    it('按章节筛选：只留在该章原文里出现的条目；章节不存在或没有正文时为空', async () => {
      const book: Novel = {
        ...createBook(),
        terminologies: [term('t1', '魔力炉', '魔力炉'), term('t2', '白銀の塔', '白银之塔')],
        characterSettings: [character('c1', 'レオン', '莱昂'), character('c2', 'ミナ', '米娜')],
      };
      expect((await entitiesInChapter('term', book, 'ch-1')).map((item) => item.id)).toEqual([
        't1',
      ]);
      expect((await entitiesInChapter('character', book, 'ch-1')).map((item) => item.id)).toEqual([
        'c1',
      ]);
      expect(await entitiesInChapter('term', book, 'ch-empty')).toEqual([]);
      expect(await entitiesInChapter('term', book, 'no-such-chapter')).toEqual([]);
    });
  });

  describe('写入与删除', () => {
    const upsert = { mode: 'upsert', emptyTranslation: 'keep' } as const;
    const create = { mode: 'create', emptyTranslation: 'clear' } as const;
    const update = { mode: 'update', emptyTranslation: 'clear' } as const;

    beforeEach(async () => {
      await useBooksStore().loadBooks();
      await useBooksStore().addBook(createBook());
    });

    it('新建：返回存储里的条目与 created；校验不通过时不写入', async () => {
      const result = await writeEntity(
        'term',
        BOOK_ID,
        'zh-CN',
        { input: { name: ' 魔力炉 ', translation: ' 魔力炉 ', description: ' 能源 ' } },
        create,
      );
      expect(result).toMatchObject({
        ok: true,
        action: 'created',
        entity: { name: '魔力炉', description: '能源' },
      });
      expect(result.ok && result.previous).toBeUndefined();
      expect(storedTerms()).toHaveLength(1);
      expect(result.ok && result.entity).toEqual(storedTerms()[0]);

      expect(
        await writeEntity('term', BOOK_ID, 'zh-CN', { input: { name: '塔' } }, create),
      ).toEqual({ ok: false, issue: 'CREATE_FIELDS_REQUIRED' });
      expect(storedTerms()).toHaveLength(1);
    });

    it('新建不会改到同名的已有条目：重名由存储层报冲突', async () => {
      await writeEntity(
        'term',
        BOOK_ID,
        'zh-CN',
        { input: { name: '塔', translation: '塔' } },
        create,
      );
      await expect(
        writeEntity(
          'term',
          BOOK_ID,
          'zh-CN',
          { input: { name: '塔', translation: '高塔' } },
          create,
        ),
      ).rejects.toMatchObject({ code: 'TERM_NAME_CONFLICT' });
      expect(storedTerms()[0]!.translation.translation).toBe('塔');
    });

    it('按 id 更新是补丁：省略的字段保留原值，返回改之前的副本', async () => {
      const created = await writeEntity(
        'character',
        BOOK_ID,
        'zh-CN',
        {
          input: {
            name: 'レオン',
            translation: '莱昂',
            sex: 'male',
            description: '王国骑士',
            speakingStyle: '沉稳',
            aliases: [{ name: '黒騎士', translation: '黑骑士' }],
          },
        },
        create,
      );
      if (!created.ok) throw new Error(created.issue);

      const result = await writeEntity(
        'character',
        BOOK_ID,
        'zh-CN',
        { id: created.entity.id, input: { speakingStyle: ' 克制冷峻 ' } },
        update,
      );
      expect(result).toMatchObject({
        ok: true,
        action: 'updated',
        entity: { name: 'レオン', sex: 'male', description: '王国骑士', speakingStyle: '克制冷峻' },
        previous: { speakingStyle: '沉稳' },
      });
      const stored = storedCharacters()[0]!;
      expect(stored.translation.translation).toBe('莱昂');
      expect(stored.aliases.map((alias) => alias.name)).toEqual(['黒騎士']);
      // 副本不随之后的写入变化
      expect(result.ok && result.previous).not.toBe(stored);
    });

    it('更新：空说明清除字段；空译名按约定清除或保留', async () => {
      const created = await writeEntity(
        'term',
        BOOK_ID,
        'zh-CN',
        { input: { name: '魔力炉', translation: '魔力炉', description: '能源' } },
        create,
      );
      if (!created.ok) throw new Error(created.issue);
      const id = created.entity.id;

      await writeEntity(
        'term',
        BOOK_ID,
        'zh-CN',
        { id, input: { translation: '', description: '' } },
        {
          mode: 'update',
          emptyTranslation: 'keep',
        },
      );
      expect(storedTerms()[0]!.description).toBeUndefined();
      expect(storedTerms()[0]!.translation.translation).toBe('魔力炉');

      await writeEntity('term', BOOK_ID, 'zh-CN', { id, input: { translation: '' } }, update);
      expect(storedTerms()[0]!.translation.translation).toBe('');
    });

    it('更新时 id 找不到或没给 id 都不写入', async () => {
      expect(
        await writeEntity(
          'term',
          BOOK_ID,
          'zh-CN',
          { id: 'nope', input: { translation: '塔' } },
          update,
        ),
      ).toEqual({ ok: false, issue: 'ID_NOT_FOUND' });
      expect(
        await writeEntity(
          'term',
          BOOK_ID,
          'zh-CN',
          { input: { name: '塔', translation: '塔' } },
          update,
        ),
      ).toEqual({ ok: false, issue: 'TARGET_REQUIRED' });
      expect(storedTerms()).toEqual([]);
    });

    it('新增或更新：给了 id 只按 id，否则按名称；都没匹配上就新建', async () => {
      const first = await writeEntity(
        'term',
        BOOK_ID,
        'zh-CN',
        { input: { name: '甲', translation: '甲的译名' } },
        upsert,
      );
      const second = await writeEntity(
        'term',
        BOOK_ID,
        'zh-CN',
        { input: { name: '乙', translation: '乙的译名' } },
        upsert,
      );
      if (!first.ok || !second.ok) throw new Error('新建失败');
      expect([first.action, second.action]).toEqual(['created', 'created']);

      // 按名称更新
      const byName = await writeEntity(
        'term',
        BOOK_ID,
        'zh-CN',
        { input: { name: '甲', description: '说明' } },
        upsert,
      );
      expect(byName).toMatchObject({
        ok: true,
        action: 'updated',
        entity: { id: first.entity.id },
      });
      // 条目的先后由存储层的合并决定，这里按 id 取
      const storedFirst = () => storedTerms().find((item) => item.id === first.entity.id)!;
      expect(storedFirst()).toMatchObject({ description: '说明' });
      expect(storedFirst().translation.translation).toBe('甲的译名');

      // 按 id 改名
      const renamed = await writeEntity(
        'term',
        BOOK_ID,
        'zh-CN',
        { id: second.entity.id, input: { name: '丙' } },
        upsert,
      );
      expect(renamed).toMatchObject({ ok: true, action: 'updated', entity: { name: '丙' } });

      // id 找不到：不退回按名称匹配
      expect(
        await writeEntity('term', BOOK_ID, 'zh-CN', { id: 'nope', input: { name: '甲' } }, upsert),
      ).toEqual({ ok: false, issue: 'ID_NOT_FOUND' });
      // id 与名称都没给
      expect(
        await writeEntity('term', BOOK_ID, 'zh-CN', { input: { description: '说明' } }, upsert),
      ).toEqual({ ok: false, issue: 'TARGET_REQUIRED' });
      // 没匹配上、又缺译名：不能新建
      expect(
        await writeEntity('term', BOOK_ID, 'zh-CN', { input: { name: '丁' } }, upsert),
      ).toEqual({ ok: false, issue: 'CREATE_FIELDS_REQUIRED' });
      expect(
        storedTerms()
          .map((item) => item.name)
          .sort(),
      ).toEqual(['丙', '甲']);
    });

    it('按名称更新时同名的条目不止一个：不猜，报 NAME_AMBIGUOUS', async () => {
      await useBooksStore().updateBook(BOOK_ID, {
        characterSettings: [character('one', 'Same', '同名'), character('two', 'Same', '同名')],
      });
      expect(
        await writeEntity(
          'character',
          BOOK_ID,
          'zh-CN',
          { input: { name: 'Same', description: '写给谁？' } },
          upsert,
        ),
      ).toEqual({ ok: false, issue: 'NAME_AMBIGUOUS' });
      expect(storedCharacters().every((item) => item.description === undefined)).toBe(true);
    });

    it('别名整体替换；追加别名保留其余别名，同名的改写译名', async () => {
      const created = await writeEntity(
        'character',
        BOOK_ID,
        'zh-CN',
        {
          input: {
            name: 'レオン',
            translation: '莱昂',
            aliases: [{ name: '黒騎士', translation: '黑骑士' }],
          },
        },
        upsert,
      );
      if (!created.ok) throw new Error(created.issue);
      const id = created.entity.id;
      const aliasPairs = () =>
        storedCharacters()[0]!
          .aliases.map((alias) => [alias.name, alias.translation.translation])
          .sort(([a], [b]) => a!.localeCompare(b!));

      await writeEntity(
        'character',
        BOOK_ID,
        'zh-CN',
        { id, input: { appendAliases: [{ name: 'レオ', translation: '小莱' }] } },
        upsert,
      );
      expect(aliasPairs()).toEqual([
        ['レオ', '小莱'],
        ['黒騎士', '黑骑士'],
      ]);

      await writeEntity(
        'character',
        BOOK_ID,
        'zh-CN',
        { id, input: { appendAliases: [{ name: '黒騎士', translation: '漆黑骑士' }] } },
        upsert,
      );
      expect(aliasPairs()).toEqual([
        ['レオ', '小莱'],
        ['黒騎士', '漆黑骑士'],
      ]);

      await writeEntity(
        'character',
        BOOK_ID,
        'zh-CN',
        { id, input: { aliases: [{ name: 'レオ', translation: '小莱' }] } },
        upsert,
      );
      expect(aliasPairs()).toEqual([['レオ', '小莱']]);

      // 不合格的别名整项拒绝，不会悄悄丢掉别名
      expect(
        await writeEntity(
          'character',
          BOOK_ID,
          'zh-CN',
          { id, input: { aliases: [{ name: '', translation: '空' }] } },
          upsert,
        ),
      ).toEqual({ ok: false, issue: 'ALIAS_INVALID' });
      expect(aliasPairs()).toEqual([['レオ', '小莱']]);
    });

    it('译名与别名译名的标点规范化由存储层统一完成，两边写入的结果一样', async () => {
      const result = await writeEntity(
        'character',
        BOOK_ID,
        'zh-CN',
        {
          input: {
            name: 'Doctor',
            translation: 'Dr. "Smith"',
            aliases: [{ name: 'Doc', translation: '"Doc"' }],
          },
        },
        upsert,
      );
      if (!result.ok) throw new Error(result.issue);
      expect(result.entity.translation.translation).toBe('Dr。 「Smith」');
      expect(result.entity.aliases[0]!.translation.translation).toBe('「Doc」');
    });

    it('书不存在时报 BOOK_NOT_FOUND（与存储层一致）', async () => {
      await expect(
        writeEntity('term', 'no-book', 'zh-CN', { id: 'x', input: { translation: '塔' } }, update),
      ).rejects.toMatchObject({ code: 'BOOK_NOT_FOUND' });
      await expect(deleteEntity('term', 'no-book', 'x')).rejects.toMatchObject({
        code: 'BOOK_NOT_FOUND',
      });
    });

    it('删除：返回删之前的副本；找不到时不动数据', async () => {
      const created = await writeEntity(
        'term',
        BOOK_ID,
        'zh-CN',
        { input: { name: '魔力炉', translation: '魔力炉' } },
        create,
      );
      if (!created.ok) throw new Error(created.issue);

      expect(await deleteEntity('term', BOOK_ID, 'nope')).toEqual({
        ok: false,
        issue: 'ID_NOT_FOUND',
      });
      expect(storedTerms()).toHaveLength(1);

      const deleted = await deleteEntity('term', BOOK_ID, created.entity.id);
      expect(deleted).toMatchObject({
        ok: true,
        previous: { id: created.entity.id, name: '魔力炉' },
      });
      expect(storedTerms()).toEqual([]);

      const char = await writeEntity(
        'character',
        BOOK_ID,
        'zh-CN',
        { input: { name: 'レオン', translation: '莱昂' } },
        create,
      );
      if (!char.ok) throw new Error(char.issue);
      expect(await deleteEntity('character', BOOK_ID, char.entity.id)).toMatchObject({
        ok: true,
        previous: { name: 'レオン' },
      });
      expect(storedCharacters()).toEqual([]);
    });

    it('新建时允许不给译名：只写名称，译名与说明留空', async () => {
      const manual = { ...create, translationOptional: true } as const;
      const result = await writeEntity(
        'term',
        BOOK_ID,
        'zh-CN',
        { input: { name: ' 魔力炉 ', translation: '', description: '' } },
        manual,
      );
      if (!result.ok) throw new Error(result.issue);
      expect(result.action).toBe('created');
      expect(result.entity.name).toBe('魔力炉');
      expect(getNameTranslation(result.entity, 'zh-CN')).toBeUndefined();
      expect(result.entity.description).toBeUndefined();

      expect(
        await writeEntity('term', BOOK_ID, 'zh-CN', { input: { translation: '塔' } }, manual),
      ).toEqual({ ok: false, issue: 'NAME_BLANK' });
      // 新增或更新没匹配上已有条目时同样可以只带名称新建
      expect(
        await writeEntity(
          'character',
          BOOK_ID,
          'zh-CN',
          { input: { name: 'レオン' } },
          { ...upsert, translationOptional: true },
        ),
      ).toMatchObject({ ok: true, action: 'created', entity: { name: 'レオン' } });
      // 没开这个选项时照旧必须带译名
      expect(
        await writeEntity('term', BOOK_ID, 'zh-CN', { input: { name: '塔' } }, upsert),
      ).toEqual({ ok: false, issue: 'CREATE_FIELDS_REQUIRED' });
    });

    it('按书当前的目标语言写入：书的目标语言已经变了就拒绝，不写进旧的语言', async () => {
      const guarded = { ...create, followsBookLanguage: true } as const;
      const input = { name: '魔力炉', translation: 'Mana Furnace' };
      // 界面拿着的语言与书库里的不一致
      await expect(writeEntity('term', BOOK_ID, 'en-US', { input }, guarded)).rejects.toThrow(
        'BOOK_TARGET_LANGUAGE_CHANGED',
      );
      // 书库还没刷新、存储里的目标语言已被别处改掉：存储层在提交时拒绝
      await BookService.saveBook({
        ...useBooksStore().getBookById(BOOK_ID)!,
        targetLanguage: 'en-US',
      });
      await expect(
        writeEntity(
          'term',
          BOOK_ID,
          'zh-CN',
          { input: { ...input, translation: '魔力炉' } },
          guarded,
        ),
      ).rejects.toThrow('BOOK_TARGET_LANGUAGE_CHANGED');
      expect((await BookService.getBookById(BOOK_ID))!.terminologies ?? []).toEqual([]);
      // 显式给定执行语言（Agent 的任务）不受影响
      expect(
        await writeEntity(
          'term',
          BOOK_ID,
          'zh-CN',
          { input: { ...input, translation: '魔力炉' } },
          create,
        ),
      ).toMatchObject({ ok: true, action: 'created' });
    });

    it('批量删除：返回删掉的条目在删除之前的副本，找不到或删除失败的 id 单独列出', async () => {
      const ids: string[] = [];
      for (const original of ['魔力炉', '塔', '城']) {
        const result = await writeEntity(
          'term',
          BOOK_ID,
          'zh-CN',
          { input: { name: original, translation: original } },
          create,
        );
        if (!result.ok) throw new Error(result.issue);
        ids.push(result.entity.id);
      }
      const result = await deleteEntities('term', BOOK_ID, [ids[0]!, 'nope', ids[2]!]);
      expect(result.deleted.map((entry) => entry.name)).toEqual(['魔力炉', '城']);
      expect(result.failedIds).toEqual(['nope']);
      expect(storedTerms().map((entry) => entry.name)).toEqual(['塔']);
      expect(await deleteEntities('term', BOOK_ID, [])).toEqual({ deleted: [], failedIds: [] });
      await expect(deleteEntities('term', 'no-book', ['x'])).rejects.toMatchObject({
        code: 'BOOK_NOT_FOUND',
      });
    });
  });

  describe('整批导入', () => {
    beforeEach(async () => {
      await useBooksStore().loadBooks();
      await useBooksStore().addBook(createBook());
    });

    it('按 id 对上已有条目就更新、其余新增；带回新增的 id 与被覆盖条目导入之前的副本，并刷新书库', async () => {
      const created = await writeEntity(
        'term',
        BOOK_ID,
        'zh-CN',
        { input: { name: '魔力炉', translation: '旧译名' } },
        { mode: 'create', emptyTranslation: 'clear' },
      );
      if (!created.ok) throw new Error(created.issue);
      const result = await importEntities('term', BOOK_ID, [
        term(created.entity.id, '魔力炉', '魔导炉'),
        term('imported-1', ' 塔 ', '高塔'),
      ]);
      if (!result.ok) throw new Error(result.issue);
      expect(result.addedIds).toEqual(['imported-1']);
      expect(
        result.updatedBefore.map((entry) => getNameTranslation(entry, 'zh-CN')?.translation),
      ).toEqual(['旧译名']);
      // 名称去掉首尾空白，与单条写入一致
      expect(
        storedTerms().map((entry) => [entry.name, getNameTranslation(entry, 'zh-CN')?.translation]),
      ).toEqual([
        ['魔力炉', '魔导炉'],
        ['塔', '高塔'],
      ]);
    });

    it('导入前按单条写入的规则检查：有一条不合格整批不导入，并指出是哪一条', async () => {
      const good = character('c-1', 'レオン', '莱昂');
      expect(
        await importEntities('character', BOOK_ID, [
          good,
          character('c-2', 'ミラ', '米拉', { sex: 'unknown' as never }),
        ]),
      ).toEqual({ ok: false, issue: 'SEX_INVALID', name: 'ミラ' });
      expect(
        await importEntities('character', BOOK_ID, [
          good,
          character('c-3', 'ノア', '诺亚', {
            aliases: [{ id: 'a-1', name: '  ', translation: name('小诺') }],
          }),
        ]),
      ).toEqual({ ok: false, issue: 'ALIAS_INVALID', name: 'ノア' });
      expect(await importEntities('term', BOOK_ID, [term('t-1', '   ', '空')])).toEqual({
        ok: false,
        issue: 'NAME_BLANK',
        name: '',
      });
      expect(storedCharacters()).toEqual([]);
      expect(storedTerms()).toEqual([]);

      // 性别没给（旧文件里可能是 null 或空字符串）视为没给；别名的名称去掉首尾空白
      const imported = await importEntities('character', BOOK_ID, [
        character('c-4', 'ミラ', '米拉', {
          sex: null as never,
          aliases: [{ id: 'a-2', name: ' ミー ', translation: name('小米') }],
        }),
      ]);
      expect(imported).toMatchObject({ ok: true, addedIds: ['c-4'] });
      expect(storedCharacters()[0]).toMatchObject({ name: 'ミラ', aliases: [{ name: 'ミー' }] });
      expect(storedCharacters()[0]!.sex).toBeUndefined();
    });
  });
});
