import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

import { getDB } from '../utils/indexed-db';
import { useBooksStore } from '../stores/books';
import { useSettingsStore } from '../stores/settings';
import { SyncDataService } from '../services/sync-data-service';
import type { Novel } from '../models/novel';

/** 送去编码（随后做 SHA-256）的文本片段；恢复签名把规范 JSON 分片送进来 */
let encoded: string[] = [];

beforeEach(() => {
  encoded = [];
  const encode = Object.getOwnPropertyDescriptor(TextEncoder.prototype, 'encode')!.value as (
    this: TextEncoder,
    text?: string,
  ) => ReturnType<TextEncoder['encode']>;
  vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(function (
    this: TextEncoder,
    text?: string,
  ) {
    encoded.push(text ?? '');
    return encode.call(this, text);
  });
});

afterEach(() => vi.restoreAllMocks());

const time = new Date('2026-01-01T00:00:00Z');

function book(id: string, text: string): Novel {
  return {
    id,
    title: id,
    createdAt: time,
    lastEdited: time,
    volumes: [
      {
        id: `${id}-v`,
        title: '卷',
        chapters: [
          {
            id: `${id}-c`,
            title: '章',
            createdAt: time,
            lastEdited: time,
            content: [{ id: `${id}-p`, text, translations: [], selectedTranslationId: '' }],
          },
        ],
      },
    ],
  };
}

/** 有多少次签名把这段正文算了进去（按规范 JSON 里的写法匹配） */
function passesOver(text: string): number {
  return encoded.filter((chunk) => chunk.includes(`"text":"${text}"`)).length;
}

async function start() {
  setActivePinia(createPinia());
  await useSettingsStore().loadSettings();
  const books = useBooksStore();
  await books.loadBooks();
  return { books, db: await getDB() };
}

describe('恢复签名只把每本书的正文算一遍', () => {
  it('导入备份：快照里每本书的正文只签名一次', async () => {
    await start();
    await SyncDataService.importSettingsSnapshot(
      { novels: [book('a', '快照正文甲'), book('b', '快照正文乙')] },
      'import-once',
    );
    expect(passesOver('快照正文甲')).toBe(1);
    expect(passesOver('快照正文乙')).toBe(1);
  });

  it('导入到已有同一本书的书库：快照与本机原有正文各签名一次', async () => {
    const { books } = await start();
    await books.addBook(book('a', '本机原有正文'));
    encoded.length = 0;
    await SyncDataService.importSettingsSnapshot(
      { novels: [book('a', '快照正文甲')] },
      'import-existing',
    );
    expect(passesOver('快照正文甲')).toBe(1);
    expect(passesOver('本机原有正文')).toBe(1);
  });

  it('恢复到修订版本：快照与本机原有正文各签名一次', async () => {
    const { books } = await start();
    await books.addBook(book('a', '本机原有正文'));
    encoded.length = 0;
    await SyncDataService.overwriteFromSnapshot(
      { novels: [book('a', '快照正文甲')] },
      'restore-once',
    );
    expect(passesOver('快照正文甲')).toBe(1);
    expect(passesOver('本机原有正文')).toBe(1);
  });
});

describe('签名仍然覆盖每本书的全部内容', () => {
  it('导入：同一操作重试不再写入；同一操作换了正文则拒绝', async () => {
    const { books, db } = await start();
    await SyncDataService.importSettingsSnapshot({ novels: [book('a', '第一版')] }, 'same-op');
    await books.updateBook('a', { title: '导入后改的标题' });

    await SyncDataService.importSettingsSnapshot({ novels: [book('a', '第一版')] }, 'same-op');
    expect((await db.get('books', 'a'))!.title).toBe('导入后改的标题');

    await expect(
      SyncDataService.importSettingsSnapshot({ novels: [book('a', '第二版')] }, 'same-op'),
    ).rejects.toThrow('RESTORE_OPERATION_CONFLICT');
    expect((await db.get('chapter-contents', 'a-c'))!.content).toContain('第一版');
  });

  it('导入：书的先后顺序不同算不同的内容', async () => {
    await start();
    const first = [book('a', '甲'), book('b', '乙')];
    await SyncDataService.importSettingsSnapshot({ novels: first }, 'ordered');
    await expect(
      SyncDataService.importSettingsSnapshot({ novels: [first[1]!, first[0]!] }, 'ordered'),
    ).rejects.toThrow('RESTORE_OPERATION_CONFLICT');
  });

  it('导入：没有书籍字段与空书籍列表算不同的内容', async () => {
    await start();
    await SyncDataService.importSettingsSnapshot({ memories: [] }, 'presence');
    await expect(
      SyncDataService.importSettingsSnapshot({ memories: [], novels: [] }, 'presence'),
    ).rejects.toThrow('RESTORE_OPERATION_CONFLICT');
  });

  it('恢复到修订版本：同一操作重试不再写入；换了正文则拒绝', async () => {
    const { books, db } = await start();
    await books.addBook(book('a', '本机原有正文'));
    await SyncDataService.overwriteFromSnapshot({ novels: [book('a', '第一版')] }, 'same-restore');
    await books.updateBook('a', { title: '恢复后改的标题' });

    await SyncDataService.overwriteFromSnapshot({ novels: [book('a', '第一版')] }, 'same-restore');
    expect((await db.get('books', 'a'))!.title).toBe('恢复后改的标题');

    await expect(
      SyncDataService.overwriteFromSnapshot({ novels: [book('a', '第二版')] }, 'same-restore'),
    ).rejects.toThrow('RESTORE_OPERATION_CONFLICT');
    expect((await db.get('chapter-contents', 'a-c'))!.content).toContain('第一版');
  });
});
