import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { computed, createApp } from 'vue';
import type { App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { useChapterManagement } from '../composables/book-details/useChapterManagement';
import { formatTitle } from '../services/agent-base/library/book-info';
import type { Chapter, Novel, Volume } from '../models/novel';
import { useSettingsStore } from '../stores/settings';
import { useBooksStore } from '../stores/books';

/**
 * 目录上的卷章操作（新建、改标题与章节表单、删除）经由基底：界面只负责表单状态与提示。
 */

const toast = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('src/composables/useToastHistory', () => ({ useToastWithHistory: () => toast }));

const now = new Date(0);
const chapter = (id: string, translation = ''): Chapter => ({
  id,
  title: { original: `原题${id}`, translation: { id: `t-${id}`, translation, aiModelId: '' } },
  createdAt: now,
  lastEdited: now,
});
const volume = (id: string, chapters: Chapter[]): Volume => ({
  id,
  title: { original: `卷${id}`, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
  chapters,
});

let app: App | undefined;
let management: ReturnType<typeof useChapterManagement>;
const library = () => useBooksStore().getBookById('b')!;
const layout = () =>
  (library().volumes ?? []).map((vol) => [vol.id, (vol.chapters ?? []).map((ch) => ch.id)]);
const findChapter = (id: string) =>
  library()
    .volumes!.flatMap((vol) => vol.chapters ?? [])
    .find((ch) => ch.id === id)!;
const lastToast = () => toast.add.mock.calls.at(-1)![0] as Record<string, unknown>;

beforeEach(async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  await useSettingsStore().setUiLocale('zh-CN');
  const books = useBooksStore();
  const book: Novel = {
    id: 'b',
    title: '书',
    targetLanguage: 'zh-CN',
    createdAt: now,
    lastEdited: now,
    volumes: [volume('v1', [chapter('c1', '译题'), chapter('c2')]), volume('v2', [])],
  };
  await books.addBook(book);
  app = createApp({
    setup() {
      management = useChapterManagement(computed(() => books.getBookById('b')));
      return () => null;
    },
  });
  app.use(pinia).mount(document.createElement('div'));
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  toast.add.mockClear();
});

describe('目录的卷章操作经由基底', () => {
  it('新建章节：加到选中的卷末尾，没有正文', async () => {
    management.newChapterTitle.value = ' 新章 ';
    management.selectedVolumeId.value = 'v2';
    await management.handleAddChapter();
    const added = library().volumes![1]!.chapters![0]!;
    expect(formatTitle(added.title, 'zh-CN').original).toBe('新章');
    expect(lastToast()).toMatchObject({ severity: 'success', detail: '已添加章节“新章”' });
    expect(management.showAddChapterDialog.value).toBe(false);
  });

  it('改卷标题后可以撤销', async () => {
    management.openEditVolumeDialog(library().volumes![0]!);
    management.editingVolumeTitle.value = '卷v1';
    management.editingVolumeTranslation.value = ' 第一卷 ';
    await management.handleEditVolume();
    expect(formatTitle(library().volumes![0]!.title, 'zh-CN').translation).toBe('第一卷');
    await (lastToast().onRevert as () => Promise<void>)();
    expect(formatTitle(library().volumes![0]!.title, 'zh-CN').translation).toBe('');
  });

  it('章节表单：只提交改过的附加字段，换卷后可以整体撤销', async () => {
    management.openEditChapterDialog(findChapter('c1'));
    management.editingChapterTranslation.value = '新译题';
    management.editingChapterWebUrl.value = ' https://example.com/c1 ';
    management.editingChapterTargetVolumeId.value = 'v2';
    await management.handleEditChapter();
    expect(layout()).toEqual([
      ['v1', ['c2']],
      ['v2', ['c1']],
    ]);
    expect(findChapter('c1').webUrl).toBe('https://example.com/c1');
    expect(formatTitle(findChapter('c1').title, 'zh-CN').translation).toBe('新译题');
    expect(lastToast()).toMatchObject({ detail: '已更新章节标题并移动到新卷' });
    expect(management.showEditChapterDialog.value).toBe(false);

    await (lastToast().onRevert as () => Promise<void>)();
    expect(layout()).toEqual([
      ['v1', ['c2', 'c1']],
      ['v2', []],
    ]);
    expect(findChapter('c1').webUrl).toBeUndefined();
    expect(formatTitle(findChapter('c1').title, 'zh-CN').translation).toBe('译题');
  });

  it('章节表单：来源网址不是 http(s) 时不保存，表单保持打开并提示原因', async () => {
    management.openEditChapterDialog(findChapter('c1'));
    management.editingChapterWebUrl.value = 'example.com/c1';
    await management.handleEditChapter();
    expect(findChapter('c1').webUrl).toBeUndefined();
    expect(management.showEditChapterDialog.value).toBe(true);
    expect(lastToast()).toMatchObject({
      severity: 'error',
      summary: '操作没有完成',
      detail: '来源网址必须是 http 或 https 开头的完整网址',
    });
  });

  it('删除章节与卷；要删的章节已经不在时提示原因并关闭确认框', async () => {
    management.openDeleteChapterConfirm(findChapter('c2'));
    await management.handleDeleteChapter();
    expect(layout()[0]).toEqual(['v1', ['c1']]);
    expect(lastToast()).toMatchObject({ severity: 'success' });

    management.openDeleteChapterConfirm(chapter('c2'));
    await management.handleDeleteChapter();
    expect(lastToast()).toMatchObject({ severity: 'error', detail: '这一章已经不存在' });
    expect(management.showDeleteChapterConfirm.value).toBe(false);

    management.openDeleteVolumeConfirm(library().volumes![1]!);
    await management.handleDeleteVolume();
    expect(layout()).toEqual([['v1', ['c1']]]);
  });
});
