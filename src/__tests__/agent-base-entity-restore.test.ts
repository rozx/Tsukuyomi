import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chapterTranslationFixture, translationChapter } from './chapter-translation-fixture';
import { importEntities, writeEntity } from 'src/services/agent-base/worldbuilding/entities';
import {
  restoreDeletedEntity,
  restoreEntitySnapshots,
  revertEntityImport,
  revertEntityUpdate,
} from 'src/services/agent-base/worldbuilding/entity-restore';
import { BookService } from 'src/services/book-service';
import { CharacterSettingService } from 'src/services/character-setting-service';
import { TerminologyService } from 'src/services/terminology-service';
import { getNameTranslation } from 'src/services/localization/selection';
import { useBooksStore } from 'src/stores/books';

const BOOK_ID = 'fixture-book';
const storeTerms = () => useBooksStore().getBookById(BOOK_ID)?.terminologies ?? [];

afterEach(() => vi.restoreAllMocks());

describe('基底 · 撤销对术语 / 角色的操作', () => {
  it('撤销单语言更新：只把这次改过的译名改回去，之后别的语言的编辑保留', async () => {
    await chapterTranslationFixture([translationChapter('c', '11111111')]);
    const term = await TerminologyService.addTerminology(
      BOOK_ID,
      { name: 'Doctor', translation: '简中旧值' },
      'zh-CN',
    );
    await TerminologyService.updateTerminology(
      BOOK_ID,
      term.id,
      { translation: 'before' },
      'en-US',
    );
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
    // 书库随之刷新，界面不用再自己读一遍
    expect(storeTerms().map((item) => item.name)).toEqual(['Doctor']);
  });

  it('撤销更新之后书库随之刷新', async () => {
    await chapterTranslationFixture([translationChapter('c', '11111111')]);
    const term = await TerminologyService.addTerminology(
      BOOK_ID,
      { name: 'Doctor', translation: '旧' },
      'zh-CN',
    );
    const before = (await BookService.getBookById(BOOK_ID))!.terminologies![0]!;
    await TerminologyService.updateTerminology(BOOK_ID, term.id, { translation: '新' }, 'zh-CN');
    const after = (await BookService.getBookById(BOOK_ID))!.terminologies![0]!;
    await revertEntityUpdate({
      bookId: BOOK_ID,
      kind: 'term',
      before,
      after,
      language: 'zh-CN',
      operationId: 'op-refresh',
    });
    expect(getNameTranslation(storeTerms()[0]!, 'zh-CN')?.translation).toBe('旧');
  });

  it('整条恢复成快照：改过的条目整条改回去，删掉的条目恢复回来，一次写入', async () => {
    await chapterTranslationFixture([translationChapter('c', '11111111')]);
    const edited = await TerminologyService.addTerminology(
      BOOK_ID,
      { name: 'Doctor', translation: '博士', description: '旧说明' },
      'zh-CN',
    );
    const removed = await TerminologyService.addTerminology(
      BOOK_ID,
      { name: 'Tower', translation: '塔' },
      'zh-CN',
    );
    const snapshots = (await BookService.getBookById(BOOK_ID))!.terminologies!;
    await TerminologyService.updateTerminology(
      BOOK_ID,
      edited.id,
      { name: 'Doc', translation: '医生', description: '' },
      'zh-CN',
    );
    await TerminologyService.deleteTerminology(BOOK_ID, removed.id);

    await restoreEntitySnapshots(BOOK_ID, 'term', snapshots, 'op-snapshots');

    // 改过的那条不会与恢复回来的并存；书库随之刷新
    const restored = storeTerms();
    expect(restored.map((item) => item.name).sort()).toEqual(['Doctor', 'Tower']);
    const doctor = restored.find((item) => item.name === 'Doctor')!;
    expect(doctor.description).toBe('旧说明');
    expect(getNameTranslation(doctor, 'zh-CN')?.translation).toBe('博士');
    expect((await BookService.getBookById(BOOK_ID))!.terminologies).toHaveLength(2);

    // 同一操作重试不会再多出一份
    await restoreEntitySnapshots(BOOK_ID, 'term', snapshots, 'op-snapshots');
    expect(storeTerms()).toHaveLength(2);

    // 没有要恢复的条目时不写入
    const restore = vi.spyOn(BookService, 'restoreEntities');
    await restoreEntitySnapshots(BOOK_ID, 'term', [], 'op-empty');
    expect(restore).not.toHaveBeenCalled();
  });

  it('撤销导入：删掉导入时新增、现在还在的条目，被覆盖的条目整条恢复成导入之前的样子', async () => {
    await chapterTranslationFixture([translationChapter('c', '11111111')]);
    const existing = await writeEntity(
      'term',
      BOOK_ID,
      'zh-CN',
      { input: { name: 'Doctor', translation: '博士' } },
      { mode: 'create', emptyTranslation: 'clear' },
    );
    if (!existing.ok) throw new Error(existing.issue);
    const translation = (text: string) => ({ id: `t-${text}`, translation: text, aiModelId: '' });
    const imported = await importEntities('term', BOOK_ID, [
      { id: existing.entity.id, name: 'Doctor', translation: translation('医生') },
      { id: 'new-1', name: 'Tower', translation: translation('塔') },
      { id: 'new-2', name: 'Castle', translation: translation('城') },
    ]);
    if (!imported.ok) throw new Error(imported.issue);
    // 导入之后用户自己删掉了其中一条新增的
    await TerminologyService.deleteTerminology(BOOK_ID, 'new-2');

    await revertEntityImport(BOOK_ID, 'term', imported, 'op-import');

    const terms = storeTerms();
    expect(terms.map((item) => item.name)).toEqual(['Doctor']);
    expect(getNameTranslation(terms[0]!, 'zh-CN')?.translation).toBe('博士');
  });
});
