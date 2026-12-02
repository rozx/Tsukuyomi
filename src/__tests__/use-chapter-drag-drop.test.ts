import { describe, expect, it, mock, beforeEach, spyOn, afterEach } from 'bun:test';
import { ref } from 'vue';
import { useChapterDragDrop } from '../composables/book-details/useChapterDragDrop';
import type { Novel, Chapter, Volume } from '../models/novel';
import { generateShortId } from '../utils/id-generator';
import * as BooksStore from '../stores/books';
import * as useToastHistory from '../composables/useToastHistory';
import { useSettingsStore } from '../stores/settings';

// Mock HTMLElement for Node.js/Bun environment
class MockHTMLElement {
  tagName = 'DIV';
  style: { opacity?: string } = {};
  isContentEditable = false;
  constructor() {}
}

// @ts-expect-error - Mock HTMLElement for test environment
global.HTMLElement = MockHTMLElement;

// Helper function to create mock DragEvent
function createMockDragEvent(
  type: string,
  options?: { dataTransfer?: Partial<DataTransfer>; target?: any },
): DragEvent {
  const dataTransfer = {
    effectAllowed: 'all' as DataTransfer['effectAllowed'],
    dropEffect: 'none' as DataTransfer['dropEffect'],
    items: [] as unknown as DataTransferItemList,
    files: [] as unknown as FileList,
    types: [] as readonly string[],
    clearData: mock(() => {}),
    getData: mock(() => ''),
    setData: mock(() => true),
    ...options?.dataTransfer,
  } as DataTransfer;

  // Create a mock HTMLElement-like object
  const mockTarget = options?.target || {
    tagName: 'DIV',
    style: { opacity: '1' },
    isContentEditable: false,
  };

  const event = {
    type,
    dataTransfer,
    preventDefault: mock(() => {}),
    stopPropagation: mock(() => {}),
    stopImmediatePropagation: mock(() => {}),
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    eventPhase: 0,
    isTrusted: true,
    target: mockTarget,
    currentTarget: null,
    timeStamp: Date.now(),
  } as unknown as DragEvent;

  return event;
}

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

// 移动经由基底的 moveBookChapters：它从书库读这本书，再把新的卷章结构写回书库
let libraryBook: Novel | undefined;
const mockBooksStoreUpdateBook = mock((_id: string, _updates: Partial<Novel>) => Promise.resolve());
const layoutOf = (volumes: Volume[] | undefined) =>
  (volumes ?? []).map((volume) => [volume.id, (volume.chapters ?? []).map((ch) => ch.id)]);

// Helper function to create test chapter
function createTestChapter(id: string, title: string): Chapter {
  return {
    id,
    title: {
      original: title,
      translation: { id: generateShortId(), translation: '', aiModelId: '' },
    },
    content: [],
    lastEdited: new Date(),
    createdAt: new Date(),
  };
}

// Helper function to create test novel
function createTestNovel(volumes: Volume[]): Novel {
  return {
    id: 'novel-1',
    title: 'Test Novel',
    volumes,
    lastEdited: new Date(),
    createdAt: new Date(),
  };
}

describe('useChapterDragDrop', () => {
  beforeEach(async () => {
    // 断言简中撤销标签；英文见本文件「英文界面」用例
    await useSettingsStore().setUiLocale('zh-CN');
    mockToastAdd.mockClear();
    mockBooksStoreUpdateBook.mockClear();
    libraryBook = undefined;
    spyOn(BooksStore, 'useBooksStore').mockReturnValue({
      updateBook: mockBooksStoreUpdateBook,
      getBookById: (id: string) => (libraryBook?.id === id ? libraryBook : undefined),
    } as any);
    spyOn(useToastHistory, 'useToastWithHistory').mockImplementation(mockUseToastWithHistory);
  });

  afterEach(() => {
    mock.restore();
  });

  it('应该初始化拖拽状态', () => {
    const book = ref<Novel | undefined>(undefined);

    const { draggedChapter, dragOverVolumeId, dragOverIndex } = useChapterDragDrop(book);

    expect(draggedChapter.value).toBeNull();
    expect(dragOverVolumeId.value).toBeNull();
    expect(dragOverIndex.value).toBeNull();
  });

  it('应该在拖拽开始时设置状态', () => {
    const chapter = createTestChapter('chapter-1', 'Chapter 1');
    const volume: Volume = {
      id: 'volume-1',
      title: {
        original: 'Volume 1',
        translation: { id: generateShortId(), translation: '', aiModelId: '' },
      },
      chapters: [chapter],
    };
    const book = ref<Novel | undefined>(createTestNovel([volume]));

    const { handleDragStart, draggedChapter } = useChapterDragDrop(book);

    const event = createMockDragEvent('dragstart', {
      dataTransfer: {
        effectAllowed: 'move',
        setData: mock(() => {}),
      },
    });

    handleDragStart(event, chapter, 'volume-1', 0);

    expect(draggedChapter.value).toBeDefined();
    expect(draggedChapter.value?.chapter.id).toBe('chapter-1');
    expect(draggedChapter.value?.sourceVolumeId).toBe('volume-1');
    expect(draggedChapter.value?.sourceIndex).toBe(0);
  });

  it('应该在拖拽结束时清除状态', () => {
    const chapter = createTestChapter('chapter-1', 'Chapter 1');
    const book = ref<Novel | undefined>(createTestNovel([]));

    const { handleDragStart, handleDragEnd, draggedChapter, dragOverVolumeId, dragOverIndex } =
      useChapterDragDrop(book);

    const dragStartEvent = createMockDragEvent('dragstart', {
      dataTransfer: {
        effectAllowed: 'move',
        setData: mock(() => {}),
      },
    });

    handleDragStart(dragStartEvent, chapter, 'volume-1', 0);
    expect(draggedChapter.value).not.toBeNull();

    const dragEndEvent = createMockDragEvent('dragend');
    handleDragEnd(dragEndEvent);

    expect(draggedChapter.value).toBeNull();
    expect(dragOverVolumeId.value).toBeNull();
    expect(dragOverIndex.value).toBeNull();
  });

  it('应该在拖拽悬停时更新状态', () => {
    const book = ref<Novel | undefined>(createTestNovel([]));

    const { handleDragOver, dragOverVolumeId, dragOverIndex } = useChapterDragDrop(book);

    const event = createMockDragEvent('dragover', {
      dataTransfer: {
        dropEffect: 'move',
      },
    });

    handleDragOver(event, 'volume-2', 1);

    expect(dragOverVolumeId.value).toBe('volume-2');
    expect(dragOverIndex.value).toBe(1);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const preventDefaultMock = event.preventDefault;
    expect(preventDefaultMock).toHaveBeenCalled();
    expect(event.dataTransfer?.dropEffect).toBe('move');
  });

  it('应该在放下时移动章节', async () => {
    const chapter = createTestChapter('chapter-1', 'Chapter 1');
    const volume1: Volume = {
      id: 'volume-1',
      title: {
        original: 'Volume 1',
        translation: { id: generateShortId(), translation: '', aiModelId: '' },
      },
      chapters: [chapter],
    };
    const volume2: Volume = {
      id: 'volume-2',
      title: {
        original: 'Volume 2',
        translation: { id: generateShortId(), translation: '', aiModelId: '' },
      },
      chapters: [],
    };
    const book = ref<Novel | undefined>(createTestNovel([volume1, volume2]));
    libraryBook = book.value;

    const saveState = mock(() => {});
    const { handleDragStart, handleDrop, draggedChapter } = useChapterDragDrop(book, saveState);

    // 开始拖拽
    const dragStartEvent = createMockDragEvent('dragstart', {
      dataTransfer: {
        effectAllowed: 'move',
        setData: mock(() => {}),
      },
    });
    handleDragStart(dragStartEvent, chapter, 'volume-1', 0);

    // 放下
    const dropEvent = createMockDragEvent('drop');
    await handleDrop(dropEvent, 'volume-2', 0);

    // eslint-disable-next-line @typescript-eslint/unbound-method
    const preventDefaultMock = dropEvent.preventDefault;
    expect(preventDefaultMock).toHaveBeenCalled();
    expect(saveState).toHaveBeenCalledWith('移动章节');
    expect(mockBooksStoreUpdateBook).toHaveBeenCalledTimes(1);
    const [bookId, updates] = mockBooksStoreUpdateBook.mock.calls[0]!;
    expect(bookId).toBe('novel-1');
    expect(layoutOf(updates.volumes)).toEqual([
      ['volume-1', []],
      ['volume-2', ['chapter-1']],
    ]);
    expect(mockToastAdd).toHaveBeenCalledTimes(1);
    expect(draggedChapter.value).toBeNull();
  });

  it('英文界面：撤销标签与同卷排序提示为英文', async () => {
    await useSettingsStore().setUiLocale('en-US');
    const chapter = createTestChapter('chapter-1', 'Chapter 1');
    const volume1: Volume = {
      id: 'volume-1',
      title: {
        original: 'Volume 1',
        translation: { id: generateShortId(), translation: '', aiModelId: '' },
      },
      chapters: [chapter, createTestChapter('chapter-2', 'Chapter 2')],
    };
    const book = ref<Novel | undefined>(createTestNovel([volume1]));
    libraryBook = book.value;
    const saveState = mock(() => {});
    const { handleDragStart, handleDrop } = useChapterDragDrop(book, saveState);
    handleDragStart(
      createMockDragEvent('dragstart', {
        dataTransfer: { effectAllowed: 'move', setData: mock(() => {}) },
      }),
      chapter,
      'volume-1',
      0,
    );
    await handleDrop(createMockDragEvent('drop'), 'volume-1', 1);
    expect(saveState).toHaveBeenCalledWith('Move chapter');
    expect(layoutOf(mockBooksStoreUpdateBook.mock.calls[0]![1].volumes)).toEqual([
      ['volume-1', ['chapter-2', 'chapter-1']],
    ]);
    expect(mockToastAdd).toHaveBeenCalledWith(
      expect.objectContaining({ summary: 'Moved', detail: 'Reordered chapter “Chapter 1”' }),
    );
  });

  it('应该在书籍为空时不执行移动', async () => {
    const book = ref<Novel | undefined>(undefined);

    const { handleDrop } = useChapterDragDrop(book);

    const dropEvent = createMockDragEvent('drop');

    await handleDrop(dropEvent, 'volume-2', 0);

    // eslint-disable-next-line @typescript-eslint/unbound-method
    const preventDefaultMock = dropEvent.preventDefault;
    expect(preventDefaultMock).toHaveBeenCalled();
    expect(mockBooksStoreUpdateBook).not.toHaveBeenCalled();
  });

  it('放回原处：不写入，也不提示「已移动」', async () => {
    const chapter = createTestChapter('chapter-1', 'Chapter 1');
    const volume1: Volume = {
      id: 'volume-1',
      title: {
        original: 'Volume 1',
        translation: { id: generateShortId(), translation: '', aiModelId: '' },
      },
      chapters: [chapter, createTestChapter('chapter-2', 'Chapter 2')],
    };
    const book = ref<Novel | undefined>(createTestNovel([volume1]));
    libraryBook = book.value;
    const saveState = mock(() => {});
    const { handleDragStart, handleDrop, draggedChapter } = useChapterDragDrop(book, saveState);
    handleDragStart(
      createMockDragEvent('dragstart', {
        dataTransfer: { effectAllowed: 'move', setData: mock(() => {}) },
      }),
      chapter,
      'volume-1',
      0,
    );
    await handleDrop(createMockDragEvent('drop'), 'volume-1', 0);
    expect(mockBooksStoreUpdateBook).not.toHaveBeenCalled();
    expect(mockToastAdd).not.toHaveBeenCalled();
    // 没有改动就不留撤销点（否则多出一条撤销不了任何东西的记录，还会清掉重做）
    expect(saveState).not.toHaveBeenCalled();
    expect(draggedChapter.value).toBeNull();
  });

  it('目标卷已经不在：不写入，提示没有完成', async () => {
    const chapter = createTestChapter('chapter-1', 'Chapter 1');
    const volume1: Volume = {
      id: 'volume-1',
      title: {
        original: 'Volume 1',
        translation: { id: generateShortId(), translation: '', aiModelId: '' },
      },
      chapters: [chapter],
    };
    const book = ref<Novel | undefined>(createTestNovel([volume1]));
    libraryBook = book.value;
    const saveState = mock(() => {});
    const { handleDragStart, handleDrop } = useChapterDragDrop(book, saveState);
    handleDragStart(
      createMockDragEvent('dragstart', {
        dataTransfer: { effectAllowed: 'move', setData: mock(() => {}) },
      }),
      chapter,
      'volume-1',
      0,
    );
    await handleDrop(createMockDragEvent('drop'), 'volume-gone', 0);
    expect(mockBooksStoreUpdateBook).not.toHaveBeenCalled();
    expect(saveState).not.toHaveBeenCalled();
    expect(mockToastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'error',
        summary: '操作没有完成',
        detail: '这一卷已经不存在',
      }),
    );
  });
});
