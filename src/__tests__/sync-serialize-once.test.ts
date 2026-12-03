import './setup';
import { describe, expect, it } from 'bun:test';
import { uploadIncremental, type UploadPayload } from '../services/gist-sync-incremental';
import { buildLocalManifest, manifestToHashes } from '../services/sync-manifest-builder';
import { MANIFEST_SCHEMA_VERSION, chapterGroupEntryKey } from '../models/manifest';
import { chapterGroupId } from '../services/sync-chapter-layout';
import { SyncType, type SyncConfig } from '../models/sync';
import { hashString } from '../utils/content-hash';
import { decompressString } from '../utils/compression';
import type { Novel } from '../models/novel';
import type { Memory } from '../models/memory';
import type { Octokit } from '@octokit/rest';

/**
 * 每个条目只序列化一次：算哈希用的那段规范 JSON 原样交给上传。
 * 这样上传的字节一定对得上 manifest 里的哈希（等待远端检查期间本地再怎么改也不影响），
 * 也不必为了上传把整本书重新拆分、重新序列化一遍。
 */

const time = new Date('2026-01-01T00:00:00Z');
const novel = (id = 'b'): Novel => ({
  id,
  title: '书',
  createdAt: time,
  lastEdited: time,
  tags: ['原标签'],
  volumes: [
    {
      id: 'v',
      title: '卷',
      chapters: [
        {
          id: `${id}-c1`,
          title: '一',
          createdAt: time,
          lastEdited: time,
          content: [{ id: 'p1', text: '原文', selectedTranslationId: '', translations: [] }],
        },
      ],
    },
  ],
});
const memory = (): Memory => ({
  id: 'm',
  bookId: 'b',
  content: '记忆',
  summary: '',
  createdAt: 1,
  updatedAt: 1,
  lastAccessedAt: 1,
});
const payloadOf = (book: Novel): UploadPayload => ({
  appSettings: { lastEdited: new Date(0) } as UploadPayload['appSettings'],
  aiModels: [],
  coverHistory: [],
  novels: [book],
  memoriesByBook: { b: [memory()] },
});
const config = (known: Record<string, string> = {}): SyncConfig => ({
  enabled: true,
  lastSyncTime: 0,
  syncInterval: 300000,
  syncType: SyncType.Gist,
  syncParams: { gistId: 'gist', username: 'u' },
  secret: 'token',
  apiEndpoint: '',
  lastRemoteETag: 'etag',
  knownRemoteHashes: known,
  knownRemoteSchemaVersion: MANIFEST_SCHEMA_VERSION,
});
function octokit(patches: Array<Record<string, { content: string } | null>>): Octokit {
  return {
    rest: {
      gists: {
        update: (params: { files: Record<string, { content: string } | null> }) => {
          patches.push(params.files);
          return Promise.resolve({ headers: { etag: 'new' }, data: {} });
        },
      },
    },
  } as unknown as Octokit;
}
async function uploadedJson(file: { content: string } | null | undefined): Promise<string> {
  const wrapper = JSON.parse(file!.content) as { data: string };
  return decompressString(wrapper.data);
}

describe('序列化一次，哈希与上传共用', () => {
  it('把要保留的条目的规范 JSON 交给调用方，manifest 里的哈希就是这段 JSON 的哈希', async () => {
    const serialized = new Map<string, string>();
    const manifest = await buildLocalManifest(payloadOf(novel()), {
      serialized,
      retain: () => true,
    });

    expect([...serialized.keys()].sort()).toEqual(Object.keys(manifest.entries).sort());
    for (const [key, json] of serialized) {
      expect(await hashString(json)).toBe(manifest.entries[key]!.hash);
    }
    expect(manifestToHashes(manifest)).toEqual(
      manifestToHashes(await buildLocalManifest(payloadOf(novel()))),
    );
  });

  it('只保留调用方要的条目（哈希与已知远端相同的不占内存）', async () => {
    const known = manifestToHashes(await buildLocalManifest(payloadOf(novel())));
    const changed = novel();
    changed.volumes![0]!.chapters![0]!.content![0]!.text = '改过的原文';
    const serialized = new Map<string, string>();

    await buildLocalManifest(payloadOf(changed), {
      serialized,
      retain: (key, hash) => known[key] !== hash,
    });

    expect([...serialized.keys()]).toEqual([chapterGroupEntryKey('b', chapterGroupId('b-c1'))]);
  });

  it('上传直接用交来的 JSON：算完哈希后载荷再被改动，写上去的仍是算哈希的那一份', async () => {
    const payload = payloadOf(novel());
    const serialized = new Map<string, string>();
    const manifest = await buildLocalManifest(payload, { serialized, retain: () => true });
    // 模拟等待远端检查期间，界面改了书籍的嵌套元数据与正文
    payload.novels[0]!.tags!.push('后来加的标签');
    payload.novels[0]!.volumes![0]!.chapters![0]!.content![0]!.text = '后来改的原文';
    payload.memoriesByBook.b![0]!.content = '后来改的记忆';
    const patches: Array<Record<string, { content: string } | null>> = [];

    const result = await uploadIncremental(
      octokit(patches),
      config(),
      payload,
      {},
      undefined,
      'zh-CN',
      {
        preparedManifest: manifest,
        preparedJson: serialized,
      },
    );

    const files = Object.assign({}, ...patches) as Record<string, { content: string } | null>;
    const book = await uploadedJson(files['book-b.json']);
    const group = await uploadedJson(files[`chapters-b_${chapterGroupId('b-c1')}.json`]);
    const memories = await uploadedJson(files['v6-memories-b.json']);
    expect(book).not.toContain('后来加的标签');
    expect(group).toContain('原文');
    expect(group).not.toContain('后来改的原文');
    expect(memories).not.toContain('后来改的记忆');
    expect(await hashString(book)).toBe(result.manifest.entries['novel:b']!.hash);
    expect(await hashString(group)).toBe(
      result.manifest.entries[chapterGroupEntryKey('b', chapterGroupId('b-c1'))]!.hash,
    );
    expect(await hashString(memories)).toBe(result.manifest.entries['memories:b']!.hash);
  });

  it('没有交来 JSON 的条目从载荷序列化；内容已与 manifest 的哈希不符时停止上传', async () => {
    const payload = payloadOf(novel());
    const manifest = await buildLocalManifest(payload);
    payload.novels[0]!.tags!.push('后来加的标签');
    const patches: Array<Record<string, { content: string } | null>> = [];

    const error = await uploadIncremental(
      octokit(patches),
      config(),
      payload,
      {},
      undefined,
      'zh-CN',
      {
        preparedManifest: manifest,
      },
    ).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect((error as { code?: string } | undefined)?.code).toBe('SYNC_LOCAL_CHANGED');
    expect(patches).toHaveLength(0);
  });

  it('没有交来 JSON 但载荷未变时，照常从载荷序列化上传', async () => {
    const payload = payloadOf(novel());
    const manifest = await buildLocalManifest(payload);
    const patches: Array<Record<string, { content: string } | null>> = [];

    const result = await uploadIncremental(
      octokit(patches),
      config(),
      payload,
      {},
      undefined,
      'zh-CN',
      {
        preparedManifest: manifest,
      },
    );

    const files = Object.assign({}, ...patches) as Record<string, { content: string } | null>;
    expect(await hashString(await uploadedJson(files['book-b.json']))).toBe(
      result.manifest.entries['novel:b']!.hash,
    );
  });
});
