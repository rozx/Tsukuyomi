import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { prettyJsonBlob, prettyJsonParts } from '../utils/json-blob';
import { SettingsService } from '../services/settings-service';
import type { Settings } from '../models/settings';

afterEach(() => vi.restoreAllMocks());

const joined = (data: unknown) => [...prettyJsonParts(data)].join('');

/** [undefined, 函数, <空位>, 'x'] */
function sparseList(): unknown[] {
  const list: unknown[] = [undefined, () => 1];
  list[3] = 'x';
  return list;
}

describe('prettyJsonParts：分块生成，拼起来与 JSON.stringify(data, null, 2) 逐字相同', () => {
  const cases: Array<[string, unknown]> = [
    [
      '整份备份的形状',
      {
        aiModels: [{ id: 'm', name: 'M', nested: { a: [1, 2, { b: null }] } }],
        sync: [],
        novels: [
          { id: 'a', title: '书 "甲"\n第二行', volumes: [{ chapters: [{ content: [] }] }] },
          { id: 'b', createdAt: new Date('2026-01-01T00:00:00Z'), tags: ['x', 'y'] },
        ],
        coverHistory: [{ id: 'c', url: 'https://example.invalid/a.png' }],
        memories: [{ id: 'mem', content: '内容', embeddings: [[0.5, -1e-7]] }],
        appSettings: { uiLocale: 'zh-CN', flags: { a: true, b: false }, list: [] },
      },
    ],
    ['空对象', {}],
    ['只有被省略的字段', { a: undefined, b: () => 1, c: Symbol('s') }],
    ['被省略的字段夹在中间', { a: 1, b: undefined, c: [1], d: undefined, e: {} }],
    ['第一个字段被省略', { a: undefined, b: [{ x: 1 }] }],
    ['数组里的 undefined、函数与空位写成 null', { list: sparseList() }],
    ['数组元素是基本类型与嵌套数组', { list: [1, 'two', null, true, [3, [4]], {}] }],
    ['字段值是基本类型', { a: 'text', b: 0, c: null, d: false, e: -1.5 }],
    ['字段名需要转义', { 'a"b': [1], '换行\n': { x: 1 }, '': [] }],
    ['数字样的字段名按 JSON.stringify 的顺序', { b: 1, 2: [2], a: 3, 1: [1] }],
    ['带 toJSON 的字段值与数组元素', { at: new Date(0), list: [new Date(1), { toJSON: () => 7 }] }],
    ['toJSON 返回 undefined 的字段被省略', { a: { toJSON: () => undefined }, b: 1 }],
    ['顶层是数组', [{ a: 1 }, [2], 'x']],
    ['顶层是基本类型', 'text'],
    ['顶层是 null', null],
    ['顶层带 toJSON', new Date(0)],
  ];

  for (const [name, data] of cases) {
    it(name, () => {
      expect(joined(data)).toBe(JSON.stringify(data, null, 2));
    });
  }

  it('顶层是 undefined 时不产生内容', () => {
    expect([...prettyJsonParts(undefined)]).toEqual([]);
  });

  it('整库不会被序列化成一个字符串：每次只序列化一条记录', () => {
    const record = (id: string) => ({ id, text: 'x'.repeat(10_000) });
    const data = {
      novels: Array.from({ length: 20 }, (_, index) => record(`book-${index}`)),
      memories: Array.from({ length: 20 }, (_, index) => record(`mem-${index}`)),
    };
    const expected = JSON.stringify(data, null, 2);
    const stringify = JSON.stringify;
    let longest = 0;
    vi.spyOn(JSON, 'stringify').mockImplementation(((...args: Parameters<typeof stringify>) => {
      const result = stringify(...args);
      longest = Math.max(longest, result?.length ?? 0);
      return result;
    }) as typeof stringify);

    const parts = [...prettyJsonParts(data)];

    expect(parts.join('')).toBe(expected);
    // 一条记录约一万字符；整库约四十万字符
    expect(longest).toBeLessThan(11_000);
    expect(Math.max(...parts.map((part) => part.length))).toBeLessThan(11_000);
  });
});

describe('prettyJsonBlob', () => {
  it('内容与 JSON.stringify(data, null, 2) 相同，类型为 application/json', async () => {
    const data = { novels: [{ id: 'a', text: '正文' }], appSettings: { uiLocale: 'zh-CN' } };

    const blob = await prettyJsonBlob(data);

    expect(blob.type).toBe('application/json');
    expect(await blob.text()).toBe(JSON.stringify(data, null, 2));
  });

  it('数据很大时分段封存并在段与段之间让出主线程，内容不变', async () => {
    const data = {
      novels: Array.from({ length: 12 }, (_, index) => ({ id: index, text: '字'.repeat(10_000) })),
    };
    const timers = vi.spyOn(globalThis, 'setTimeout');

    const blob = await prettyJsonBlob(data, { chunkChars: 30_000 });

    expect(await blob.text()).toBe(JSON.stringify(data, null, 2));
    // 12 万字符、每段 3 万：中途至少让出 3 次
    expect(timers.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});

describe('SettingsService.exportSettings：整份备份分块生成', () => {
  function captureDownload() {
    const created: Blob[] = [];
    Object.assign(URL, {
      createObjectURL: vi.fn((blob: Blob) => {
        created.push(blob);
        return 'blob:test';
      }),
      revokeObjectURL: vi.fn(),
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    return { created, click };
  }

  it('下载的文件内容与原先的缩进格式逐字相同', async () => {
    const { created, click } = captureDownload();
    const settings = {
      aiModels: [],
      sync: [],
      novels: [{ id: 'a', title: '书', createdAt: new Date(0), lastEdited: new Date(0) }],
      memories: [{ id: 'm', bookId: 'a', content: '内容', summary: '摘要' }],
    } as unknown as Settings;

    const result = await SettingsService.exportSettings(settings, 'zh-CN');

    expect(result.success).toBe(true);
    expect(click).toHaveBeenCalledTimes(1);
    expect(await created[0]!.text()).toBe(JSON.stringify(settings, null, 2));
  });

  it('生成失败时返回失败结果，不抛出', async () => {
    captureDownload();
    const settings = { novels: [{ id: 1n }] } as unknown as Settings;

    const result = await SettingsService.exportSettings(settings, 'zh-CN');

    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
  });
});
