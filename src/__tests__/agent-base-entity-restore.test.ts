import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chapterTranslationFixture, translationChapter } from './chapter-translation-fixture';
import { restoreDeletedEntity, revertEntityUpdate } from 'src/services/agent-base/entity-restore';
import { BookService } from 'src/services/book-service';
import { CharacterSettingService } from 'src/services/character-setting-service';
import { TerminologyService } from 'src/services/terminology-service';
import { getNameTranslation } from 'src/services/localization/selection';

const BOOK_ID = 'fixture-book';

afterEach(() => vi.restoreAllMocks());

describe('基底 · 撤销对术语 / 角色的操作', () => {
  it('撤销单语言更新：只把这次改过的译名改回去，之后别的语言的编辑保留', async () => {
    await chapterTranslationFixture([translationChapter('c', '11111111')]);
    const term = await TerminologyService.addTerminology(
      BOOK_ID,
      { name: 'Doctor', translation: '简中旧值' },
      'zh-CN',
    );
    await TerminologyService.updateTerminology(BOOK_ID, term.id, { translation: 'before' }, 'en-US');
    const before = (await BookService.getBookById(BOOK_ID))!.terminologies![0]!;
    await TerminologyService.updateTerminology(BOOK_ID, term.id, { translation: 'after' }, 'en-US');
    const after = (await BookService.getBookById(BOOK_ID))!.terminologies![0]!;
    await TerminologyService.updateTerminology(
      BOOK_ID,
      term.id,
      { translation: '简中新值' },
      'zh-CN',
    );

    expect(
      await revertEntityUpdate({
        bookId: BOOK_ID,
        kind: 'term',
        before,
        after,
        language: 'en-US',
        operationId: 'op-1',
      }),
    ).toEqual({ ok: true });

    const restored = (await BookService.getBookById(BOOK_ID))!.terminologies![0]!;
    expect(restored.id).toBe(term.id);
    expect(getNameTranslation(restored, 'en-US')?.translation).toBe('before');
    expect(getNameTranslation(restored, 'zh-CN')?.translation).toBe('简中新值');
  });

  it('撤销角色更新：被这次操作删掉的别名以新身份恢复，同一操作重试不会再多出一条', async () => {
    await chapterTranslationFixture([translationChapter('c', '11111111')]);
    const character = await CharacterSettingService.addCharacterSetting(
      BOOK_ID,
      {
        name: 'Person',
        translation: '主名',
        aliases: [
          { name: 'First', translation: '别名甲' },
          { name: 'Removed', translation: '别名乙' },
        ],
      },
      'zh-CN',
    );
    const before = (await BookService.getBookById(BOOK_ID))!.characterSettings![0]!;
    const firstId = character.aliases[0]!.id!;
    await CharacterSettingService.updateCharacterSetting(
      BOOK_ID,
      character.id,
      { aliases: [{ id: firstId, name: 'First', translation: '别名甲' }] },
      'zh-CN',
    );
    const after = (await BookService.getBookById(BOOK_ID))!.characterSettings![0]!;
    const params = {
      bookId: BOOK_ID,
      kind: 'character' as const,
      before,
      after,
      language: 'zh-CN' as const,
      operationId: 'same-operation',
    };

    expect(await revertEntityUpdate(params)).toEqual({ ok: true });
    let saved = (await BookService.getBookById(BOOK_ID))!.characterSettings![0]!;
    // 别名的存储顺序与身份有关，这里不看先后
    expect(saved.aliases.map((alias) => alias.name).sort()).toEqual(['First', 'Removed']);
    const restoredAliasId = saved.aliases.find((alias) => alias.name === 'Removed')!.id;
    expect(before.aliases.map((alias) => alias.id)).not.toContain(restoredAliasId);

    expect(await revertEntityUpdate(params)).toEqual({ ok: true });
    saved = (await BookService.getBookById(BOOK_ID))!.characterSettings![0]!;
    expect(saved.aliases.map((alias) => alias.id).sort()).toEqual(
      [firstId, restoredAliasId].sort(),
    );
  });

  it('书不存在或条目已被删除时给出原因，不写入', async () => {
    await chapterTranslationFixture([translationChapter('c', '11111111')]);
    const term = await TerminologyService.addTerminology(
      BOOK_ID,
      { name: 'Doctor', translation: '旧' },
      'zh-CN',
    );
    const params = {
      kind: 'term' as const,
      before: term,
      after: term,
      language: 'zh-CN' as const,
      operationId: 'op-1',
    };
    expect(await revertEntityUpdate({ ...params, bookId: 'missing-book' })).toEqual({
      ok: false,
      reason: 'BOOK_MISSING',
    });
    await TerminologyService.deleteTerminology(BOOK_ID, term.id);
    expect(await revertEntityUpdate({ ...params, bookId: BOOK_ID })).toEqual({
      ok: false,
      reason: 'ENTITY_DELETED',
    });
  });

  it('撤销删除：把整条恢复回书里', async () => {
    await chapterTranslationFixture([translationChapter('c', '11111111')]);
    const term = await TerminologyService.addTerminology(
      BOOK_ID,
      { name: 'Doctor', translation: '旧' },
      'zh-CN',
    );
    await TerminologyService.deleteTerminology(BOOK_ID, term.id);
    expect((await BookService.getBookById(BOOK_ID))!.terminologies ?? []).toEqual([]);

    await restoreDeletedEntity(BOOK_ID, 'term', term, 'op-restore');
    const restored = (await BookService.getBookById(BOOK_ID))!.terminologies ?? [];
    expect(restored.map((item) => item.name)).toEqual(['Doctor']);
  });
});
