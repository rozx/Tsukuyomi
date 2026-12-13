import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { createApp, h, nextTick } from 'vue';
import type { App, Component } from 'vue';
import { createI18n } from 'vue-i18n';
import { createPinia } from 'pinia';
import PrimeVue from 'primevue/config';
import ConfirmationService from 'primevue/confirmationservice';
import ToastService from 'primevue/toastservice';
import messages from '../i18n';
import { translateText } from '../i18n/translate';
import TerminologyPanel from '../components/novel/TerminologyPanel.vue';
import CharacterSettingPanel from '../components/novel/CharacterSettingPanel.vue';
import MemoryPanel from '../components/novel/MemoryPanel.vue';
import {
  entityImportIssueMessageKey,
  entityIssueMessageKey,
  memoryIssueMessageKey,
  undoEntityCreate,
} from '../composables/book-details/manual-entity-edits';
import type { CharacterSetting, Novel, Terminology } from '../models/novel';
import { CharacterSettingService } from '../services/character-setting-service';
import { EmbeddingService } from '../services/embedding-service';
import { getNameTranslation } from '../services/localization/selection';
import { MemoryService } from '../services/memory-service';
import { TerminologyService } from '../services/terminology-service';
import { useBooksStore } from '../stores/books';

type ToastPayload = {
  severity: string;
  summary: string;
  detail: string;
  onRevert?: () => void | Promise<void>;
};
const toast = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('src/composables/useToastHistory', () => ({ useToastWithHistory: () => toast }));

let app: App | undefined;
beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  app?.unmount();
  app = undefined;
  toast.add.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

const BOOK_ID = 'b';
const name = (text: string) => ({ id: `t-${text}`, translation: text, aiModelId: '' });

/** 用真实书库挂载一个面板（英文界面），返回读书库里这本书的函数 */
async function mountPanel(panel: Component, book: Partial<Novel> = {}) {
  const pinia = createPinia();
  const books = useBooksStore(pinia);
  await books.addBook({
    id: BOOK_ID,
    title: '用户书名',
    targetLanguage: 'zh-CN',
    createdAt: new Date(0),
    lastEdited: new Date(0),
    terminologies: [],
    characterSettings: [],
    ...book,
  });
  app = createApp({ setup: () => () => h(panel, { book: books.getBookById(BOOK_ID)! }) });
  app
    .use(pinia)
    .use(createI18n({ legacy: false, locale: 'en-US', messages }))
    .use(PrimeVue)
    .use(ToastService)
    .use(ConfirmationService)
    .mount(document.body.appendChild(document.createElement('div')));
  await nextTick();
  return () => books.getBookById(BOOK_ID)!;
}

const clickButton = async (label: string, root: ParentNode = document) => {
  const button = [...root.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  if (!button) throw new Error(`没有找到按钮: ${label}`);
  button.click();
  await nextTick();
};
const type = async (selector: string, value: string) => {
  const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
  if (!input) throw new Error(`没有找到输入框: ${selector}`);
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await nextTick();
};
const dialog = () => document.querySelector('.p-dialog')!;
const lastToast = () => toast.add.mock.calls.at(-1)![0] as ToastPayload;
const waitForToast = (expected: Partial<ToastPayload>) =>
  vi.waitFor(() => expect(toast.add).toHaveBeenCalledWith(expect.objectContaining(expected)));

function importFile() {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', {
    value: [new File(['[]'], '导入.json', { type: 'application/json' })],
  });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('设置面板经由基底写入（与 Agent 工具同一套规则）', () => {
  describe('基底没通过的原因换成界面文字', () => {
    it('每个原因都有三种语言的说明，面板上不会出现的原因交给兜底说明', () => {
      const keys = [
        entityIssueMessageKey('term', 'NAME_BLANK'),
        entityIssueMessageKey('character', 'NAME_BLANK'),
        entityIssueMessageKey('character', 'TRANSLATION_BLANK'),
        entityIssueMessageKey('character', 'SEX_INVALID'),
        entityIssueMessageKey('character', 'ALIAS_INVALID'),
        entityIssueMessageKey('term', 'ID_NOT_FOUND'),
        entityIssueMessageKey('character', 'ID_NOT_FOUND'),
        entityImportIssueMessageKey('NAME_BLANK'),
        entityImportIssueMessageKey('SEX_INVALID'),
        entityImportIssueMessageKey('ALIAS_INVALID'),
        memoryIssueMessageKey('CONTENT_REQUIRED'),
        memoryIssueMessageKey('SUMMARY_REQUIRED'),
        memoryIssueMessageKey('NOT_FOUND'),
      ];
      expect(new Set(keys).size).toBe(keys.length);
      for (const key of keys) {
        const texts = (['zh-CN', 'zh-TW', 'en-US'] as const).map((locale) =>
          translateText(locale, key!, { name: 'X' }),
        );
        for (const text of texts) expect(text).not.toBe(key);
        expect(new Set(texts).size).toBeGreaterThan(1);
      }
      expect(entityIssueMessageKey('term', 'NAME_BLANK')).toBe('panelUi.termNameRequired');
      expect(entityIssueMessageKey('character', 'NAME_BLANK')).toBe(
        'panelUi.characterNameRequired',
      );
      for (const issue of ['TARGET_REQUIRED', 'NAME_AMBIGUOUS', 'WRITE_REJECTED'] as const) {
        expect(entityIssueMessageKey('term', issue)).toBeNull();
      }
      expect(memoryIssueMessageKey('ID_REQUIRED')).toBeNull();
    });
  });

  describe('术语面板', () => {
    it('手动添加可以只填名称：经由基底写入，撤销把它删掉', async () => {
      const book = await mountPanel(TerminologyPanel);
      const add = vi.spyOn(TerminologyService, 'addTerminology');
      await clickButton('Add term');
      await type('input[placeholder="Enter a term name"]', '魔力炉');
      await clickButton('Save', dialog());
      await waitForToast({ summary: 'Saved', detail: 'Added term “魔力炉”' });
      const [created] = book().terminologies!;
      expect(created!.name).toBe('魔力炉');
      expect(getNameTranslation(created!, 'zh-CN')).toBeUndefined();
      // 不带显式语言：存储层按书的目标语言写入并核对它没有变
      expect(add).toHaveBeenCalledWith(
        BOOK_ID,
        expect.objectContaining({ name: '魔力炉' }),
        undefined,
      );

      await lastToast().onRevert!();
      expect(book().terminologies).toEqual([]);
    });

    it('重名照旧由存储层拒绝，对话框保持打开', async () => {
      const book = await mountPanel(TerminologyPanel, {
        terminologies: [{ id: 't', name: '魔力炉', translation: name('魔力炉') }],
      });
      await clickButton('Add term');
      await type('input[placeholder="Enter a term name"]', '魔力炉');
      await clickButton('Save', dialog());
      await waitForToast({ severity: 'error', summary: 'Could not save' });
      expect(lastToast().detail).toContain('魔力炉');
      expect(book().terminologies).toHaveLength(1);
      expect(document.querySelector('input[placeholder="Enter a term name"]')).not.toBeNull();
    });

    it('编辑只提交改过的字段；撤销把整条恢复成编辑之前的样子', async () => {
      const book = await mountPanel(TerminologyPanel, {
        terminologies: [
          { id: 't', name: '魔力炉', translation: name('旧译名'), description: '说明' },
        ],
      });
      const update = vi.spyOn(TerminologyService, 'updateTerminology');
      document.querySelector<HTMLButtonElement>('button[aria-label="Edit"], .pi-pencil')!.click();
      await nextTick();
      await type('input[placeholder="Enter a translation"]', ' 新译名 ');
      await clickButton('Save', dialog());
      await waitForToast({ summary: 'Saved', detail: 'Updated term “魔力炉”' });
      expect(update).toHaveBeenCalledWith(BOOK_ID, 't', { translation: '新译名' }, undefined);
      expect(getNameTranslation(book().terminologies![0]!, 'zh-CN')?.translation).toBe('新译名');

      await lastToast().onRevert!();
      const [restored] = book().terminologies!;
      expect(book().terminologies).toHaveLength(1);
      expect(restored).toMatchObject({ name: '魔力炉', description: '说明' });
      expect(getNameTranslation(restored!, 'zh-CN')?.translation).toBe('旧译名');
    });

    it('导入的文件里有名称为空的条目：整批不导入并说明原因', async () => {
      const book = await mountPanel(TerminologyPanel);
      vi.spyOn(TerminologyService, 'importTerminologiesFromFile').mockResolvedValue([
        { id: 't-1', name: '塔', translation: name('塔') },
        { id: 't-2', name: '  ', translation: name('空') },
      ] as Terminology[]);
      importFile();
      await waitForToast({
        severity: 'error',
        summary: 'Import failed',
        detail: 'The file has an entry with an empty name. Nothing was imported.',
      });
      expect(book().terminologies).toEqual([]);
    });

    it('导入之后撤销：新增的删掉，被覆盖的恢复成导入之前的样子', async () => {
      const book = await mountPanel(TerminologyPanel, {
        terminologies: [{ id: 't-1', name: '塔', translation: name('旧塔') }],
      });
      vi.spyOn(TerminologyService, 'importTerminologiesFromFile').mockResolvedValue([
        { id: 't-1', name: '塔', translation: name('新塔') },
        { id: 't-2', name: '城', translation: name('城') },
      ] as Terminology[]);
      importFile();
      await waitForToast({ detail: 'Imported 2 terms (1 added, 1 updated)' });
      expect(book().terminologies).toHaveLength(2);

      await lastToast().onRevert!();
      expect(book().terminologies!.map((term) => term.name)).toEqual(['塔']);
      expect(getNameTranslation(book().terminologies![0]!, 'zh-CN')?.translation).toBe('旧塔');
    });
  });

  describe('角色面板', () => {
    const openAddDialog = async (characterName: string) => {
      await clickButton('Add character');
      await type('input[placeholder="Enter a character name"]', characterName);
    };

    it('名称去掉首尾空白再保存，与 Agent 写入的一致', async () => {
      const book = await mountPanel(CharacterSettingPanel);
      await openAddDialog('  レオン  ');
      await type('input[placeholder="Enter a translation"]', ' 莱昂 ');
      await clickButton('Save', dialog());
      await waitForToast({ summary: 'Added', detail: 'Added character “レオン”' });
      const [created] = book().characterSettings!;
      expect(created!.name).toBe('レオン');
      expect(getNameTranslation(created!, 'zh-CN')?.translation).toBe('莱昂');

      await lastToast().onRevert!();
      expect(book().characterSettings).toEqual([]);
    });

    it('留着没填名称的别名：不再悄悄丢掉，而是提示并且不保存', async () => {
      const book = await mountPanel(CharacterSettingPanel);
      const add = vi.spyOn(CharacterSettingService, 'addCharacterSetting');
      await openAddDialog('レオン');
      await clickButton('Add alias', dialog());
      await clickButton('Save', dialog());
      await waitForToast({
        severity: 'warn',
        summary: 'Validation failed',
        detail: 'An alias needs a name. Fill it in, or remove the empty alias.',
      });
      expect(add).not.toHaveBeenCalled();
      expect(book().characterSettings).toEqual([]);
      // 对话框与已填的内容保留，方便改完再存
      expect(
        document.querySelector<HTMLInputElement>('input[placeholder="Enter a character name"]')
          ?.value,
      ).toBe('レオン');
    });

    it('翻译只有空白：提示并且不保存', async () => {
      const book = await mountPanel(CharacterSettingPanel);
      await openAddDialog('レオン');
      await type('input[placeholder="Enter a translation"]', '   ');
      await clickButton('Save', dialog());
      await waitForToast({
        severity: 'warn',
        summary: 'Validation failed',
        detail: 'A translation cannot be only spaces. Leave it empty if you do not need one.',
      });
      expect(book().characterSettings).toEqual([]);
    });

    it('导入的角色性别不合规：整批不导入并指出是哪一个', async () => {
      const book = await mountPanel(CharacterSettingPanel);
      vi.spyOn(CharacterSettingService, 'importCharacterSettingsFromFile').mockResolvedValue([
        { id: 'c', name: 'ミラ', sex: 'girl', translation: name('米拉'), aliases: [] },
      ] as unknown as CharacterSetting[]);
      importFile();
      await waitForToast({
        severity: 'error',
        summary: 'Import failed',
        detail: 'The sex of “ミラ” is not male, female or other. Nothing was imported.',
      });
      expect(book().characterSettings).toEqual([]);
    });
  });

  describe('记忆面板', () => {
    const openAddDialog = async (content: string, summary: string) => {
      await clickButton('Add memory');
      await type('.p-dialog textarea', content);
      await type('.p-dialog input', summary);
    };

    it('摘要为空：基底拒绝并给出明确说明，不再写到存储层才报错', async () => {
      await mountPanel(MemoryPanel);
      const create = vi.spyOn(MemoryService, 'createMemory');
      await openAddDialog('用户待保存正文', '   ');
      await clickButton('Save', dialog());
      await waitForToast({
        severity: 'error',
        summary: 'Could not save',
        detail: 'Memory summary is required',
      });
      expect(create).not.toHaveBeenCalled();
      expect(document.querySelector<HTMLTextAreaElement>('.p-dialog textarea')?.value).toBe(
        '用户待保存正文',
      );
    });

    it('内容与摘要去掉首尾空白再保存；撤销把它删掉', async () => {
      vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(false);
      await mountPanel(MemoryPanel);
      await openAddDialog('  魔力炉是能源  ', ' 魔力炉 ');
      await clickButton('Save', dialog());
      await waitForToast({ summary: 'Saved', detail: 'Memory added' });
      const stored = await MemoryService.getAllMemories(BOOK_ID);
      expect(stored).toMatchObject([{ content: '魔力炉是能源', summary: '魔力炉' }]);

      await lastToast().onRevert!();
      expect(await MemoryService.getAllMemories(BOOK_ID)).toEqual([]);
    });

    it('导入：内容或摘要为空的条目跳过并在提示里说明', async () => {
      vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(false);
      await mountPanel(MemoryPanel);
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
      const entries = [{ content: '塔在北方', summary: '塔' }, { content: '没有摘要' }];
      Object.defineProperty(input, 'files', {
        value: [new File([JSON.stringify(entries)], '记忆.json', { type: 'application/json' })],
      });
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await waitForToast({
        summary: 'Imported',
        detail: 'Imported 2 memories (1 added, 0 updated, 1 skipped for empty content or summary)',
      });
      expect(await MemoryService.getAllMemories(BOOK_ID)).toMatchObject([{ content: '塔在北方' }]);
    });
  });

  describe('撤销新建', () => {
    it('那一条已经不在书里时算撤销失败', async () => {
      await mountPanel(TerminologyPanel);
      await expect(undoEntityCreate('term', BOOK_ID, 'gone')).rejects.toMatchObject({
        code: 'TERM_NOT_FOUND',
      });
      await expect(undoEntityCreate('character', BOOK_ID, 'gone')).rejects.toMatchObject({
        code: 'CHARACTER_NOT_FOUND',
      });
    });
  });
});
