import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

import { getDB } from '../utils/indexed-db';
import { canonicalStringify } from '../utils/canonical-json';
import { useBooksStore } from '../stores/books';
import { useSettingsStore } from '../stores/settings';
import { SyncDataService } from '../services/sync-data-service';
import type { EntityRestoreOperation } from '../services/localization/restore';
import type { Novel } from '../models/novel';

afterEach(() => vi.restoreAllMocks());

const time = new Date('2026-01-01T00:00:00Z');
const SIGNATURE = `sha256:${'0'.repeat(64)}`;

function book(id: string, text = '原文'): Novel {
  return {
    id,
    title: id,
    createdAt: time,
    lastEdited: time,
    characterSettings: [
      {
        id: `${id}-char`,
        name: 'Alice',
        sex: undefined,
        translation: { id: 'cn', translation: '爱丽丝', aiModelId: 'm' },
        aliases: [],
      },
    ],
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

async function start() {
  setActivePinia(createPinia());
  const settings = useSettingsStore();
  await settings.loadSettings();
  const books = useBooksStore();
  await books.loadBooks();
  return { settings, books, db: await getDB() };
}

/** 书库里先有一本书，再像重新打开应用那样从数据库读出（内存里不带正文） */
async function startWithBook(existing: Novel) {
  const first = await start();
  await first.books.addBook(existing);
  return start();
}

type Db = Awaited<ReturnType<typeof getDB>>;

/** 仍带着整本书的回执 */
async function wholeBookReceipts(db: Db): Promise<EntityRestoreOperation[]> {
  return (await db.getAll('entity-operations')).filter((receipt) => receipt.result !== undefined);
}

function bookReceipt(
  operationId: string,
  bookId: string,
  state: EntityRestoreOperation['state'],
): EntityRestoreOperation {
  return {
    id: canonicalStringify(['book', operationId, bookId]),
    scope: 'book',
    state,
    bookId,
    signature: SIGNATURE,
    sourceSignature: SIGNATURE,
    result: book(bookId, '以前留下的整本正文'),
  };
}

function snapshotReceipt(operationId: string): EntityRestoreOperation {
  return {
    id: canonicalStringify(['snapshot', operationId, null]),
    scope: 'snapshot',
    state: 'applied',
    signature: SIGNATURE,
  };
}

/** 统计把整本书写进回执的次数 */
function countWholeBookReceiptWrites(): { count: number } {
  const counter = { count: 0 };
  const originalPut = Reflect.get(IDBObjectStore.prototype, 'put') as IDBObjectStore['put'];
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof originalPut>
  ) {
    const value = args[0] as { result?: unknown } | undefined;
    if (this.name === 'entity-operations' && value?.result !== undefined) counter.count++;
    return originalPut.apply(this, args);
  });
  return counter;
}

describe('整份导入 / 恢复完成后不留下带整本书的回执', () => {
  it('导入备份成功后，逐本书的回执已清掉，同一操作重试仍然不再写入', async () => {
    const { books, db } = await start();
    await books.addBook(book('a', '本机原有正文'));

    await SyncDataService.importSettingsSnapshot(
      { novels: [book('a', '快照正文'), book('b')] },
      'import-clean',
    );

    expect(await wholeBookReceipts(db)).toEqual([]);
    await books.updateBook('a', { title: '导入后改的标题' });
    await SyncDataService.importSettingsSnapshot(
      { novels: [book('a', '快照正文'), book('b')] },
      'import-clean',
    );
    expect((await db.get('books', 'a'))!.title).toBe('导入后改的标题');
  });

  it('恢复到修订版本成功后，逐本书的回执已清掉，同一操作重试仍然不再写入', async () => {
    const { books, db } = await start();
    await books.addBook(book('a', '本机原有正文'));

    await SyncDataService.overwriteFromSnapshot(
      { novels: [book('a', '快照正文')] },
      'restore-clean',
    );

    expect(await wholeBookReceipts(db)).toEqual([]);
    await books.updateBook('a', { title: '恢复后改的标题' });
    await SyncDataService.overwriteFromSnapshot(
      { novels: [book('a', '快照正文')] },
      'restore-clean',
    );
    expect((await db.get('books', 'a'))!.title).toBe('恢复后改的标题');
  });

  it('以前完成的导入与恢复留下的整本回执，在下一次成功后一并清掉', async () => {
    const { db } = await start();
    await db.put('entity-operations', bookReceipt('settings:old-import:books', 'x', 'applied'));
    await db.put('entity-operations', snapshotReceipt('settings:old-import'));
    await db.put('entity-operations', bookReceipt('old-restore', 'y', 'applied'));
    await db.put('entity-operations', snapshotReceipt('old-restore'));

    await SyncDataService.importSettingsSnapshot({ novels: [book('a')] }, 'import-sweep');

    expect(await wholeBookReceipts(db)).toEqual([]);
    // 完成标记本身留着：同一操作再来一次仍被认出
    expect(
      await db.get('entity-operations', canonicalStringify(['snapshot', 'old-restore', null])),
    ).toBeDefined();
  });

  it('没有完成的整份操作、撤销删除与导入撤销的回执不动', async () => {
    const { db } = await start();
    const kept = [
      // 整份导入中途失败，还没有完成标记：同一操作重试要用
      bookReceipt('settings:unfinished:books', 'x', 'prepared'),
      // 撤销术语 / 角色删除
      bookReceipt('undo-entity', 'y', 'applied'),
      // 导入 Agent 的撤销
      bookReceipt('import-revert:op-1', 'z', 'prepared'),
    ];
    for (const receipt of kept) await db.put('entity-operations', receipt);

    await SyncDataService.overwriteFromSnapshot({ novels: [book('a')] }, 'restore-keeps');

    expect((await wholeBookReceipts(db)).map((receipt) => receipt.id).sort()).toEqual(
      kept.map((receipt) => receipt.id).sort(),
    );
  });

  it('清理失败不影响已经完成的导入', async () => {
    const { db } = await start();
    await db.put('entity-operations', bookReceipt('old-restore', 'y', 'applied'));
    await db.put('entity-operations', snapshotReceipt('old-restore'));
    vi.spyOn(IDBObjectStore.prototype, 'getAllKeys').mockImplementation(() => {
      throw new Error('cleanup failed');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await SyncDataService.importSettingsSnapshot({ novels: [book('a', '快照正文')] }, 'import-ok');

    expect((await db.get('chapter-contents', 'a-c'))!.content).toContain('快照正文');
  });
});

describe('失败后用同一操作重试仍沿用已分配的身份', () => {
  it('导入：后续步骤失败回滚，重试写入的角色身份与第一次准备的相同，成功后回执清掉', async () => {
    const { settings, books, db } = await start();
    await books.addBook(book('a', '本机原有正文'));
    const imported = { novels: [book('a', '快照正文')], appSettings: { ...settings.settings } };
    vi.spyOn(settings, 'importSettings').mockRejectedValueOnce(new Error('quota'));

    await expect(SyncDataService.importSettingsSnapshot(imported, 'retry-import')).rejects.toThrow(
      'quota',
    );

    const prepared = await wholeBookReceipts(db);
    expect(prepared).toHaveLength(1);
    const preparedId = prepared[0]!.result!.characterSettings![0]!.id;
    expect(preparedId).not.toBe('a-char');
    expect((await db.get('books', 'a'))!.characterSettings![0]!.id).toBe('a-char');

    await SyncDataService.importSettingsSnapshot(imported, 'retry-import');

    expect((await db.get('books', 'a'))!.characterSettings![0]!.id).toBe(preparedId);
    expect(await wholeBookReceipts(db)).toEqual([]);
  });

  it('恢复到修订版本：写入失败回滚，重试写入的角色身份与第一次准备的相同', async () => {
    const { books, db } = await startWithBook(book('a', '本机原有正文'));
    const snapshot = { novels: [book('a', '快照正文')] };
    vi.spyOn(books, 'bulkAddBooks').mockRejectedValueOnce(new Error('quota'));

    await expect(SyncDataService.overwriteFromSnapshot(snapshot, 'retry-restore')).rejects.toThrow(
      'quota',
    );

    const prepared = await wholeBookReceipts(db);
    expect(prepared).toHaveLength(1);
    const preparedId = prepared[0]!.result!.characterSettings![0]!.id;

    await SyncDataService.overwriteFromSnapshot(snapshot, 'retry-restore');

    expect((await db.get('books', 'a'))!.characterSettings![0]!.id).toBe(preparedId);
    expect(await wholeBookReceipts(db)).toEqual([]);
  });
});

describe('整本书的回执只写一次', () => {
  it('导入：每本书的回执不再为了改状态重写一遍', async () => {
    const { books } = await start();
    await books.addBook(book('a', '本机原有正文'));
    const writes = countWholeBookReceiptWrites();

    await SyncDataService.importSettingsSnapshot(
      { novels: [book('a', '快照正文'), book('b')] },
      'import-writes',
    );

    expect(writes.count).toBe(2);
  });

  it('恢复到修订版本：每本书的回执不再为了改状态重写一遍', async () => {
    const { books } = await start();
    await books.addBook(book('a', '本机原有正文'));
    const writes = countWholeBookReceiptWrites();

    await SyncDataService.overwriteFromSnapshot(
      { novels: [book('a', '快照正文'), book('b')] },
      'restore-writes',
    );

    expect(writes.count).toBe(2);
  });

  it('导入失败回滚：已准备的回执不再重写', async () => {
    const { settings, books } = await start();
    await books.addBook(book('a', '本机原有正文'));
    vi.spyOn(settings, 'importSettings').mockRejectedValueOnce(new Error('quota'));
    const writes = countWholeBookReceiptWrites();

    await expect(
      SyncDataService.importSettingsSnapshot(
        { novels: [book('a', '快照正文')], appSettings: { ...settings.settings } },
        'rollback-writes',
      ),
    ).rejects.toThrow('quota');

    expect(writes.count).toBe(1);
  });
});
