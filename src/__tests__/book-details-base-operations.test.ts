import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from 'vue';
import type { App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import ToastService from 'primevue/toastservice';
import { createMemoryHistory, createRouter } from 'vue-router';
import { useBooksStore } from '../stores/books';
import { useSettingsStore } from '../stores/settings';
import { provideBookDetailsPage } from '../composables/book-details/useBookDetailsPage';
import { getMemory, saveMemory } from '../services/agent-base/worldbuilding/memories';
import { ChapterContentService } from '../services/chapter-content-service';
import type { Chapter, Paragraph } from '../models/novel';

/**
 * 书籍详情页里 Agent 工具也能做的操作（术语、角色、记忆的写入，翻译进度，章节顺序）经由基底：
 * 界面与 Agent 守同一套规则，界面只把结果写成提示。
 */

const toast = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('src/composables/useToastHistory', () => ({
  useToastWithHistory: () => toast,
}));

const now = new Date(0);
const paragraph = (id: string, text: string, translation?: string): Paragraph => ({
  id,
  text,
  selectedTranslationId: translation === undefined ? '' : `t-${id}`,
  translations:
    translation === undefined
      ? []
      : [{ id: `t-${id}`, translation, aiModelId: '', language: 'zh-CN' }],
});
const chapter = (id: string, content: Paragraph[]): Chapter => ({
  id,
  title: { original: id, translation: { id: `ct-${id}`, translation: '', aiModelId: '' } },
  content,
  contentLoaded: true,
  createdAt: now,
  lastEdited: now,
});

let app: App | undefined;
beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.unstubAllGlobals();
  toast.add.mockReset();
});

async function setup() {
  const pinia = createPinia();
  setActivePinia(pinia);
  await useSettingsStore().setUiLocale('zh-CN');
  const books = useBooksStore();
  await books.addBook({
    id: 'a',
    title: '书',
    targetLanguage: 'zh-CN',
    createdAt: now,
    lastEdited: now,
    terminologies: [],
    characterSettings: [],
    volumes: [
      {
        id: 'v1',
        title: '卷',
        chapters: [
          // 没有正文的章节排在最前面
          chapter('empty', []),
          chapter('done', [paragraph('p1', '一', '译一')]),
          chapter('partial', [paragraph('p2', '二', '译二'), paragraph('p3', '三')]),
        ],
      },
    ],
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/books/:id', component: { render: () => null } }],
  });
  await router.push('/books/a');
  let details!: ReturnType<typeof provideBookDetailsPage>;
  app = createApp({
    setup() {
      details = provideBookDetailsPage();
      return () => null;
    },
  });
  app.use(pinia).use(router).use(ToastService).mount(document.createElement('div'));
  await vi.waitFor(() => expect(details.book.value?.id).toBe('a'));
  return { books, details };
}

const lastToast = () => toast.add.mock.calls.at(-1)![0] as Record<string, unknown>;

describe('书籍详情页：术语与角色经由基底写入', () => {
  it('新增术语必须有名称（基底的规则）：不合格时不写入、不留撤销点，弹窗保持打开', async () => {
    const { books, details } = await setup();
    details.openCreateTermDialog();
    await details.handleSaveTerm({ name: '  ', translation: '魔导书', description: '' });
    expect(books.getBookById('a')?.terminologies).toEqual([]);
    expect(details.showEditTermDialog.value).toBe(true);
    expect(details.canUndo.value).toBe(false);
    expect(lastToast()).toMatchObject({ severity: 'error', summary: '保存失败' });

    await details.handleSaveTerm({ name: ' 魔導書 ', translation: ' 魔导书 ', description: '' });
    expect(books.getBookById('a')?.terminologies?.map((term) => term.name)).toEqual(['魔導書']);
    expect(details.showEditTermDialog.value).toBe(false);
    expect(lastToast()).toMatchObject({ severity: 'success' });
  });

  it('新增术语可以先不给译名（与设定面板一致，留给 AI 补）', async () => {
    const { books, details } = await setup();
    details.openCreateTermDialog();
    await details.handleSaveTerm({ name: '魔導書', translation: '', description: '' });
    expect(books.getBookById('a')?.terminologies?.map((term) => term.name)).toEqual(['魔導書']);
    expect(details.showEditTermDialog.value).toBe(false);
    expect(lastToast()).toMatchObject({ severity: 'success' });
  });

  it('译名只有空格时拒绝，提示说的是实际的规则（可以留空，不能只有空白）', async () => {
    const { books, details } = await setup();
    details.openCreateTermDialog();
    await details.handleSaveTerm({ name: '魔導書', translation: '   ', description: '' });
    expect(books.getBookById('a')?.terminologies).toEqual([]);
    expect(lastToast()).toMatchObject({
      severity: 'error',
      detail: '翻译不能只有空白字符；不需要翻译时请留空',
    });
  });

  it('修改术语：改成已有的名称时由存储层拒绝并提示；删除走基底', async () => {
    const { books, details } = await setup();
    details.openCreateTermDialog();
    await details.handleSaveTerm({ name: '甲', translation: 'A', description: '' });
    details.openCreateTermDialog();
    await details.handleSaveTerm({ name: '乙', translation: 'B', description: '' });
    const names = () =>
      (books.getBookById('a')?.terminologies ?? []).map((term) => term.name).sort();
    const term = (name: string) =>
      books.getBookById('a')!.terminologies!.find((item) => item.name === name)!;

    details.openEditTermDialog(term('乙'));
    await details.handleSaveTerm({ name: '甲', translation: 'B', description: '' });
    expect(names()).toEqual(['乙', '甲']);
    expect(lastToast()).toMatchObject({ severity: 'error', summary: '保存失败' });
    expect(String(lastToast().detail)).toContain('已存在');

    details.openEditTermDialog(term('乙'));
    await details.handleSaveTerm({ name: '乙', translation: '新译名', description: '说明' });
    expect(term('乙')).toMatchObject({ description: '说明' });

    details.openDeleteTermConfirm(term('甲'));
    await details.confirmDeleteTerm();
    expect(names()).toEqual(['乙']);
  });

  it('新增、删除角色：别名与译名按基底的规则保存', async () => {
    const { books, details } = await setup();
    details.openCreateCharacterDialog();
    await details.handleSaveCharacter({
      name: '田中',
      sex: 'male',
      translation: '',
      description: '',
      speakingStyle: '',
      aliases: [],
    });
    // 新建可以先不给译名（与设定面板一致）
    expect(books.getBookById('a')?.characterSettings?.map((item) => item.name)).toEqual(['田中']);
    expect(lastToast()).toMatchObject({ severity: 'success' });

    details.openCreateCharacterDialog();
    await details.handleSaveCharacter({
      name: '佐藤',
      sex: 'male',
      translation: '佐藤',
      description: '',
      speakingStyle: '',
      aliases: [{ name: ' サトウ ', translation: '佐藤' }],
    });
    const characters = () => books.getBookById('a')!.characterSettings!;
    const saved = characters().find((item) => item.name === '佐藤')!;
    expect(saved).toMatchObject({ name: '佐藤', sex: 'male' });
    expect(saved.aliases?.map((alias) => alias.name)).toEqual(['サトウ']);

    details.openDeleteCharacterConfirm(saved);
    await details.confirmDeleteCharacter();
    expect(characters().map((item) => item.name)).toEqual(['田中']);
  });
});

describe('书籍详情页：记忆经由基底写入', () => {
  it('保存记忆：内容与摘要去掉首尾空白，为空时不保存并提示；删除后关闭详情', async () => {
    const { details } = await setup();
    const created = await saveMemory('a', { content: '内容', summary: '摘要' }, { mode: 'create' });
    if (!created.ok) throw new Error(created.reason);
    const id = created.memory.id;
    await details.handleViewMemory(id);
    expect(details.detailMemory.value?.id).toBe(id);

    await details.handleMemorySave(id, '   ', '新内容');
    expect((await getMemory('a', id))?.content).toBe('内容');
    expect(lastToast()).toMatchObject({
      severity: 'error',
      summary: '保存失败',
      detail: '摘要不能为空',
    });

    await details.handleMemorySave(id, ' 新摘要 ', ' 新内容 ');
    expect(await getMemory('a', id)).toMatchObject({ summary: '新摘要', content: '新内容' });
    expect(details.detailMemory.value).toMatchObject({ summary: '新摘要', content: '新内容' });

    await details.handleMemoryDelete(details.detailMemory.value!);
    expect(await getMemory('a', id)).toBeNull();
    expect(details.showMemoryDetailDialog.value).toBe(false);
  });
});

describe('书籍详情页：翻译进度用基底的定义', () => {
  it('完成度按段落统计；「继续」从第一个有正文且没译完的章节开始，跳过没有正文的章节', async () => {
    const { details } = await setup();
    await vi.waitFor(() => expect(details.mobileBookProgress.value).toBe(67));
    // 三段里译了两段；排在最前面的空章节不算「没译完」
    expect(details.continueReadingChapter.value?.id).toBe('partial');
    expect(details.chapterStatusLabel('done')).toBeTruthy();
  });
});

describe('书籍详情页：触屏上移下移走基底的移动章节', () => {
  it('下移一位后顺序写入存储', async () => {
    const { books, details } = await setup();
    const first = books.getBookById('a')!.volumes![0]!.chapters![0]!;
    await details.onMoveChapter({ chapter: first, volumeId: 'v1', index: 0, direction: 'down' });
    expect(books.getBookById('a')!.volumes![0]!.chapters!.map((item) => item.id)).toEqual([
      'done',
      'empty',
      'partial',
    ]);
    // 正文没有受影响
    expect((await ChapterContentService.loadChapterContent('partial'))?.length).toBe(2);
  });
});
