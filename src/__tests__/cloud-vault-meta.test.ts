import { describe, expect, it } from 'vitest';
import type { CloudSyncPersistedAccount, CloudVaultItemSyncState } from 'src/models/cloud-sync';
import { CloudVaultMetaService } from 'src/services/cloud/cloud-vault-meta';

describe('CloudVaultMetaService', () => {
  it('saves, loads, and clears persisted account state without storing plaintext keys', async () => {
    expect(await CloudVaultMetaService.loadAccount()).toBeUndefined();

    const account: CloudSyncPersistedAccount = {
      key: 'account',
      email: 'reader@example.com',
      userId: 'u-1',
      sessionId: 's-1',
      enabled: true,
      useCookie: false,
      refreshToken: 'rt-1',
      lastSyncedSeq: 12,
      lastSyncTime: 1700000000000,
      planId: 'free',
      planName: 'Free',
      quotaBytes: 20_000_000,
      storageUsedBytes: 12345,
      storageDriver: 'durable-object',
      storageWritePaused: false,
      vaultCrypto: {
        kdfAlg: 'pbkdf2-sha256',
        kdfParams: { iterations: 600_000 },
        kdfSalt: 'AAAAAAAAAAAAAAAAAAAAAA==',
        wrappedVaultKey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        keyVersion: 1,
      },
    };

    await CloudVaultMetaService.saveAccount(account);
    const loaded = await CloudVaultMetaService.loadAccount();
    expect(loaded).toEqual(account);

    await CloudVaultMetaService.clearAll();
    expect(await CloudVaultMetaService.loadAccount()).toBeUndefined();
  });

  it('tracks per-item version, dirty flag, and book-scoped removal', async () => {
    const ch1: CloudVaultItemSyncState = {
      key: 'item:chapter:b1:c1',
      vaultKey: 'chapter:b1:c1',
      kind: 'chapter',
      bookId: 'b1',
      itemId: 'c1',
      version: 2,
      seq: 5,
      etag: '"v2-abcdef"',
      localHash: 'hash1',
      remoteNeedsFetch: false,
      dirty: true,
      deletedLocally: false,
      updatedAt: 1000,
    };
    const ch2: CloudVaultItemSyncState = {
      key: 'item:chapter:b2:c9',
      vaultKey: 'chapter:b2:c9',
      kind: 'chapter',
      bookId: 'b2',
      itemId: 'c9',
      version: 1,
      seq: 6,
      remoteNeedsFetch: true,
      dirty: false,
      deletedLocally: false,
      updatedAt: 1001,
    };

    await CloudVaultMetaService.putItems([ch1, ch2]);
    expect(await CloudVaultMetaService.getItem('chapter:b1:c1')).toEqual(ch1);

    const dirtyItems = await CloudVaultMetaService.listDirtyItems();
    expect(dirtyItems.map((i) => i.vaultKey)).toEqual(['chapter:b1:c1']);

    await CloudVaultMetaService.deleteItemsForBook('b1');
    expect(await CloudVaultMetaService.getItem('chapter:b1:c1')).toBeUndefined();
    expect(await CloudVaultMetaService.getItem('chapter:b2:c9')).toEqual(ch2);
  });

  it('reads single incomplete book state by bookId via getIncompleteBook', async () => {
    expect(await CloudVaultMetaService.getIncompleteBook('missing-book')).toBeUndefined();

    await CloudVaultMetaService.putIncompleteBooks([
      {
        key: 'incomplete:b-inc',
        bookId: 'b-inc',
        ownerUserId: 'u-1',
        memoriesMissing: true,
        pendingChapterIds: ['ch-1', 'ch-2'],
        updatedAt: 2000,
      },
    ]);

    const loaded = await CloudVaultMetaService.getIncompleteBook('b-inc');
    expect(loaded).toEqual({
      key: 'incomplete:b-inc',
      bookId: 'b-inc',
      ownerUserId: 'u-1',
      memoriesMissing: true,
      pendingChapterIds: ['ch-1', 'ch-2'],
      updatedAt: 2000,
    });

    await CloudVaultMetaService.deleteIncompleteBooks(['b-inc']);
    expect(await CloudVaultMetaService.getIncompleteBook('b-inc')).toBeUndefined();
  });
});
