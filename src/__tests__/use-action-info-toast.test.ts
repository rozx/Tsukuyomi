import { describe, expect, it, mock, beforeEach, spyOn, afterEach } from 'bun:test';
import { ref } from 'vue';
import {
  countUniqueActions,
  useActionInfoToast,
} from '../composables/book-details/useActionInfoToast';
import type { ActionInfo } from '../services/ai/tools/types';
import type { Novel, Terminology, CharacterSetting } from '../models/novel';
import { TerminologyService } from 'src/services/terminology-service';
import { CharacterSettingService } from 'src/services/character-setting-service';
import * as BooksStore from 'src/stores/books';
import * as EntityRestore from 'src/services/agent-base/entity-restore';
import * as Entities from 'src/services/agent-base/entities';
import * as useToastHistory from '../composables/useToastHistory';
import { useSettingsStore } from '../stores/settings';

const mockToastAdd = mock(() => {});
const mockToastRemove = mock(() => {});
const mockToastRemoveGroup = mock(() => {});
const mockToastRemoveAllGroups = mock(() => {});
const mockUseToastWithHistory = mock(() => ({
  add: mockToastAdd,
  remove: mockToastRemove,
  removeGroup: mockToastRemoveGroup,
  removeAllGroups: mockToastRemoveAllGroups,
}));

const mockBooksStoreGetBookById = mock(() => null);
const mockRestoreEntity = mock(
  (_bookId: string, _kind: string, _entity: Terminology | CharacterSetting, _operationId: string) =>
    Promise.resolve({} as Terminology),
);
const mockBooksStoreUpdateBook = mock(() => Promise.resolve());
const mockUseBooksStore = mock(() => ({
  getBookById: mockBooksStoreGetBookById,
  updateBook: mockBooksStoreUpdateBook,
  restoreEntity: mockRestoreEntity,
}));

const mockDeleteTerminology = mock(() => Promise.resolve());
const mockUpdateTerminology = mock(() => Promise.resolve({} as Terminology));
const mockDeleteCharacterSetting = mock(() => Promise.resolve());
const mockUpdateCharacterSetting = mock(() => Promise.resolve({} as CharacterSetting));

describe('countUniqueActions', () => {
  it('应该正确统计唯一的术语操作', () => {
    const actions: ActionInfo[] = [
      {
        entity: 'term',
        type: 'create',
        data: { id: 'term-1', name: '术语1' } as Terminology,
      },
      {
        entity: 'term',
        type: 'update',
        data: { id: 'term-2', name: '术语2' } as Terminology,
      },
      {
        entity: 'term',
        type: 'create',
        data: { id: 'term-1', name: '术语1' } as Terminology, // 重复
      },
    ];

    const result = countUniqueActions(actions);

    expect(result.terms).toBe(2); // term-1:create 和 term-2:update
    expect(result.characters).toBe(0);
  });

  it('应该正确统计唯一的角色操作', () => {
    const actions: ActionInfo[] = [
      {
        entity: 'character',
        type: 'create',
        data: { id: 'char-1', name: '角色1' } as CharacterSetting,
      },
      {
        entity: 'character',
        type: 'delete',
        data: { id: 'char-2', name: '角色2' } as { id: string; name?: string },
      },
      {
        entity: 'character',
        type: 'update',
        data: { id: 'char-1', name: '角色1' } as CharacterSetting, // 不同操作类型
      },
    ];

    const result = countUniqueActions(actions);

    expect(result.characters).toBe(3); // char-1:create, char-2:delete, char-1:update
    expect(result.terms).toBe(0);
  });

  it('应该忽略不支持的操作类型', () => {
    const actions: ActionInfo[] = [
      {
        entity: 'term',
        type: 'read',
        data: { id: 'term-1' } as Terminology,
      },
      {
        entity: 'term',
        type: 'create',
        data: { id: 'term-1', name: '术语1' } as Terminology,
      },
    ];

    const result = countUniqueActions(actions);

    expect(result.terms).toBe(1); // 只统计 create，忽略 read
  });

  it('应该忽略不支持的实体类型', () => {
    const actions: ActionInfo[] = [
      {
        entity: 'other' as any,
        type: 'create',
        data: { id: 'other-1' },
      },
      {
        entity: 'term',
        type: 'create',
        data: { id: 'term-1', name: '术语1' } as Terminology,
      },
    ];

    const result = countUniqueActions(actions);

    expect(result.terms).toBe(1); // 只统计 term，忽略 other
  });

  it('应该处理空数组', () => {
    const result = countUniqueActions([]);

    expect(result.terms).toBe(0);
    expect(result.characters).toBe(0);
  });

  it('应该处理没有 ID 的操作', () => {
    const actions: ActionInfo[] = [
      {
        entity: 'term',
        type: 'create',
        data: { name: '术语1' } as any, // 没有 id
      },
    ];

    const result = countUniqueActions(actions);

    expect(result.terms).toBe(0); // 没有 ID 的操作被忽略
  });
});

describe('useActionInfoToast', () => {
  it('删除撤销固定原书籍和操作身份，重复点击使用同一回执', async () => {
    const originalBook = ref({ id: 'original', title: 'Original' } as Novel);
    const { handleActionInfoToast } = useActionInfoToast(originalBook);
    const previous: Terminology = {
      id: 'term',
      name: 'Term',
      translation: { id: 'cn', translation: '术语', aiModelId: 'm' },
    };
    handleActionInfoToast(
      {
        entity: 'term',
        type: 'delete',
        data: { id: 'term', name: 'Term' },
        previousData: previous,
      },
      { withRevert: true },
    );
    const callback = (
      mockToastAdd.mock.calls as unknown as Array<[{ onRevert: () => Promise<void> }]>
    ).at(-1)![0].onRevert;
    originalBook.value = { id: 'another', title: 'Another' } as Novel;
    // 撤销经由基底（agent-base/entity-restore）恢复，不再直接调用书库
    const restore = spyOn(EntityRestore, 'restoreDeletedEntity').mockResolvedValue(undefined);
    await callback();
    await callback();
    const first = restore.mock.calls.at(-2);
    const second = restore.mock.calls.at(-1);
    expect(first?.[0]).toBe('original');
    expect(first?.[1]).toBe('term');
    expect(first?.[2]).toEqual(previous);
    expect(first?.[3]).toBeTruthy();
    expect(first).toEqual(second);
  });

  it('撤销 AI 新建的条目经由基底删除；条目已经不在时算撤销失败', async () => {
    const { handleActionInfoToast } = useActionInfoToast(
      ref({ id: 'book-1', title: 'Book' } as Novel),
    );
    const created = { id: 'char-1', name: '角色' } as CharacterSetting;
    handleActionInfoToast(
      { entity: 'character', type: 'create', data: created },
      { withRevert: true },
    );
    const callback = (
      mockToastAdd.mock.calls as unknown as Array<[{ onRevert: () => Promise<void> }]>
    ).at(-1)![0].onRevert;
    const remove = spyOn(Entities, 'deleteEntity').mockResolvedValue({
      ok: true,
      previous: created,
    });
    await callback();
    expect(remove).toHaveBeenCalledWith('character', 'book-1', 'char-1');
    expect(mockDeleteCharacterSetting).not.toHaveBeenCalled();

    remove.mockResolvedValue({ ok: false, issue: 'ID_NOT_FOUND' });
    const failure = await callback().then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ code: 'CHARACTER_NOT_FOUND' });
  });

  let mockBook: Novel;

  beforeEach(() => {
    mockToastAdd.mockClear();
    mockBooksStoreGetBookById.mockClear();
    mockBooksStoreUpdateBook.mockClear();
    mockRestoreEntity.mockClear();
    mockDeleteTerminology.mockClear();
    mockUpdateTerminology.mockClear();
    mockDeleteCharacterSetting.mockClear();
    mockUpdateCharacterSetting.mockClear();

    spyOn(TerminologyService, 'deleteTerminology').mockImplementation(mockDeleteTerminology);
    spyOn(TerminologyService, 'updateTerminology').mockImplementation(mockUpdateTerminology);
    spyOn(CharacterSettingService, 'deleteCharacterSetting').mockImplementation(
      mockDeleteCharacterSetting,
    );
    spyOn(CharacterSettingService, 'updateCharacterSetting').mockImplementation(
      mockUpdateCharacterSetting,
    );
    spyOn(BooksStore, 'useBooksStore').mockReturnValue({
      getBookById: mockBooksStoreGetBookById,
      updateBook: mockBooksStoreUpdateBook,
      restoreEntity: mockRestoreEntity,
    } as any);
    spyOn(useToastHistory, 'useToastWithHistory').mockImplementation(mockUseToastWithHistory);

    mockBook = {
      id: 'book-1',
      title: 'Test Book',
      lastEdited: new Date(),
      createdAt: new Date(),
    };
    useSettingsStore().settings.uiLocale = 'zh-CN';
  });

  afterEach(() => {
    mock.restore();
  });

  it('应该显示创建术语的 toast', () => {
    const bookRef = ref<Novel | undefined>(mockBook);
    const { handleActionInfoToast } = useActionInfoToast(bookRef);

    const action: ActionInfo = {
      entity: 'term',
      type: 'create',
      data: {
        id: 'term-1',
        name: '测试术语',
        translation: { id: 'trans-1', translation: 'test term', aiModelId: 'model-1' },
      } as Terminology,
    };

    handleActionInfoToast(action);

    expect(mockToastAdd).toHaveBeenCalledTimes(1);
    const calls = mockToastAdd.mock.calls as unknown as Array<[any]>;
    expect(calls.length).toBeGreaterThan(0);
    const callArgs = calls[0]?.[0];
    expect(callArgs).toBeDefined();
    expect(callArgs.severity).toBe('info');
    expect(callArgs.summary).toBe('已创建术语');
    expect(callArgs.detail).toContain('术语 "测试术语"');
  });

  it('应该显示更新角色的 toast', () => {
    const bookRef = ref<Novel | undefined>(mockBook);
    const { handleActionInfoToast } = useActionInfoToast(bookRef);

    const action: ActionInfo = {
      entity: 'character',
      type: 'update',
      data: {
        id: 'char-1',
        name: '测试角色',
        translation: { id: 'trans-1', translation: 'test character', aiModelId: 'model-1' },
      } as CharacterSetting,
    };

    handleActionInfoToast(action);

    expect(mockToastAdd).toHaveBeenCalledTimes(1);
    const calls = mockToastAdd.mock.calls as unknown as Array<[any]>;
    expect(calls.length).toBeGreaterThan(0);
    const callArgs = calls[0]?.[0];
    expect(callArgs).toBeDefined();
    expect(callArgs.summary).toBe('已更新角色');
    expect(callArgs.detail).toContain('角色 "测试角色"');
  });

  it('英文界面的 toast 固定文字为英文，用户名称原样保留', () => {
    useSettingsStore().settings.uiLocale = 'en-US';
    const { handleActionInfoToast } = useActionInfoToast(ref<Novel | undefined>(mockBook));
    handleActionInfoToast({ entity: 'term', type: 'delete', data: { id: 't', name: '测试术语' } });
    const callArgs = (mockToastAdd.mock.calls as unknown as Array<[any]>)[0]![0];
    expect(callArgs.summary).toBe('Deleted term');
    expect(callArgs.detail).toBe('Deleted term “测试术语”');
  });

  it('有执行快照时使用快照的界面语言与目标语言译名', () => {
    const { handleActionInfoToast } = useActionInfoToast(ref<Novel | undefined>(mockBook));
    const revision = { counter: 1, actorId: 'a' };
    handleActionInfoToast({
      entity: 'term',
      type: 'create',
      data: {
        id: 't',
        name: 'ゆうしゃ',
        translation: { id: 'z', translation: '勇者', aiModelId: 'm' },
        translationsByLanguage: {
          'zh-CN': {
            value: { id: 'z', translation: '勇者', aiModelId: 'm' },
            revision,
            updatedAt: 1,
          },
          'zh-TW': {
            value: { id: 'w', translation: '勇者大人', aiModelId: 'm' },
            revision,
            updatedAt: 1,
          },
        },
      } as Terminology,
      execution: { bookId: 'book-1', languages: { uiLocale: 'zh-TW', targetLanguage: 'zh-TW' } },
    });
    const callArgs = (mockToastAdd.mock.calls as unknown as Array<[any]>)[0]![0];
    expect(callArgs.summary).toBe('已建立術語');
    expect(callArgs.detail).toBe('術語 "ゆうしゃ"，翻譯: "勇者大人"');
  });

  it('应该显示删除术语的 toast', () => {
    const bookRef = ref<Novel | undefined>(mockBook);
    const { handleActionInfoToast } = useActionInfoToast(bookRef);

    const action: ActionInfo = {
      entity: 'term',
      type: 'delete',
      data: { id: 'term-1', name: '测试术语' },
    };

    handleActionInfoToast(action);

    expect(mockToastAdd).toHaveBeenCalledTimes(1);
    const calls = mockToastAdd.mock.calls as unknown as Array<[any]>;
    expect(calls.length).toBeGreaterThan(0);
    const callArgs = calls[0]?.[0];
    expect(callArgs).toBeDefined();
    expect(callArgs.summary).toBe('已删除术语');
    expect(callArgs.detail).toContain('术语 "测试术语"');
  });

  it('应该忽略不支持的操作类型', () => {
    const bookRef = ref<Novel | undefined>(mockBook);
    const { handleActionInfoToast } = useActionInfoToast(bookRef);

    const action: ActionInfo = {
      entity: 'term',
      type: 'read',
      data: { id: 'term-1' } as any,
    };

    handleActionInfoToast(action);

    expect(mockToastAdd).not.toHaveBeenCalled();
  });

  it('应该使用自定义的 severity', () => {
    const bookRef = ref<Novel | undefined>(mockBook);
    const { handleActionInfoToast } = useActionInfoToast(bookRef);

    const action: ActionInfo = {
      entity: 'term',
      type: 'create',
      data: { id: 'term-1', name: '测试术语' } as Terminology,
    };

    handleActionInfoToast(action, { severity: 'success' });

    expect(mockToastAdd).toHaveBeenCalledTimes(1);
    const calls = mockToastAdd.mock.calls as unknown as Array<[any]>;
    expect(calls.length).toBeGreaterThan(0);
    const callArgs = calls[0]?.[0];
    expect(callArgs).toBeDefined();
    expect(callArgs.severity).toBe('success');
  });

  it('应该支持撤销功能', () => {
    const bookRef = ref<Novel | undefined>(mockBook);
    const { handleActionInfoToast } = useActionInfoToast(bookRef);

    const action: ActionInfo = {
      entity: 'term',
      type: 'create',
      data: { id: 'term-1', name: '测试术语' } as Terminology,
    };

    handleActionInfoToast(action, { withRevert: true });

    expect(mockToastAdd).toHaveBeenCalledTimes(1);
    const calls = mockToastAdd.mock.calls as unknown as Array<[any]>;
    expect(calls.length).toBeGreaterThan(0);
    const callArgs = calls[0]?.[0];
    expect(callArgs).toBeDefined();
    expect(callArgs.onRevert).toBeDefined();
    expect(typeof callArgs.onRevert).toBe('function');
  });
});
