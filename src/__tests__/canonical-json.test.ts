import { describe, expect, it } from 'bun:test';
import './setup';

import { canonicalStringify } from '../utils/canonical-json';
import { hashJson } from '../utils/content-hash';

describe('canonicalStringify', () => {
  it('keeps own keys named like Object.prototype members (e.g. translation version IDs)', () => {
    const value = JSON.parse('{"__proto__":{"at":1},"constructor":2,"toString":3}');
    expect(JSON.parse(canonicalStringify(value))).toEqual(value);
    expect(canonicalStringify(value)).toBe('{"__proto__":{"at":1},"constructor":2,"toString":3}');
    const nested = { when: new Date(0), records: value };
    expect(canonicalStringify(nested)).toContain('"__proto__":{"at":1}');
  });

  it('sorts object keys alphabetically regardless of insertion order', () => {
    const a = { b: 1, a: 2, c: 3 };
    const b = { c: 3, a: 2, b: 1 };
    expect(canonicalStringify(a)).toBe(canonicalStringify(b));
    expect(canonicalStringify(a)).toBe('{"a":2,"b":1,"c":3}');
  });

  it('recursively sorts nested object keys', () => {
    const value = { outer: { z: 1, a: 2 }, inner: [{ y: 1, x: 2 }] };
    expect(canonicalStringify(value)).toBe('{"inner":[{"x":2,"y":1}],"outer":{"a":2,"z":1}}');
  });

  it('preserves array order', () => {
    const value = [3, 1, 2];
    expect(canonicalStringify(value)).toBe('[3,1,2]');
  });

  it('converts Date to ISO string via serializeDates', () => {
    const value = { d: new Date('2026-01-01T00:00:00Z') };
    expect(canonicalStringify(value)).toBe('{"d":"2026-01-01T00:00:00.000Z"}');
  });

  it('drops undefined values but keeps null', () => {
    const value = { a: undefined, b: null, c: 1 };
    expect(canonicalStringify(value)).toBe('{"b":null,"c":1}');
  });
});

describe('canonicalStringify 与「先转日期、再排序键」的参照实现逐字节一致', () => {
  // 参照实现：两遍遍历。实际实现合并成一遍，输出必须完全相同，否则已同步条目的哈希会全部漂移。
  const reference = (value: unknown): string => {
    const dates = (v: unknown): unknown => {
      if (v === null || v === undefined) return v;
      if (v instanceof Date) return v.toISOString();
      if (Array.isArray(v)) return v.map(dates);
      if (typeof v === 'object')
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, dates(x)]));
      return v;
    };
    const sorted = (v: unknown): unknown => {
      if (v === null || v === undefined) return v;
      if (Array.isArray(v)) return v.map(sorted);
      if (typeof v === 'object') {
        const entries = Object.entries(v);
        entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return Object.fromEntries(
          entries.filter(([, x]) => x !== undefined).map(([k, x]) => [k, sorted(x)]),
        );
      }
      return v;
    };
    return JSON.stringify(sorted(dates(value)));
  };

  const cases: Array<[string, unknown]> = [
    ['嵌套日期', { b: [{ when: new Date(86400000), z: 1, a: new Date(0) }], a: new Date(1) }],
    ['数组里的 undefined 与 null', { list: [undefined, null, 1, [undefined]], gone: undefined }],
    ['形如整数的键', { 10: 'a', 9: 'b', '01': 'c', b: 1, a: 2, '-1': 3 }],
    ['原型成员同名键', JSON.parse('{"__proto__":{"b":1,"a":2},"constructor":2}')],
    ['大小写与中文键', { 乙: 1, 甲: 2, B: 3, a: 4, A: 5 }],
    ['空容器与基础类型', { o: {}, l: [], s: '', n: 0, f: false, x: null, nan: NaN }],
    ['顶层数组', [{ b: 1, a: new Date(5) }, 'x', 3]],
    ['顶层日期', new Date(7)],
    ['顶层字符串', '文字'],
    ['顶层 null', null],
  ];
  for (const [label, value] of cases) {
    it(label, () => {
      expect(canonicalStringify(value)).toBe(reference(value));
    });
  }
});

describe('hashJson canonical form', () => {
  it('produces the same hash regardless of key insertion order', async () => {
    const a = { name: 'x', id: 'a1', enabled: true };
    const b = { id: 'a1', enabled: true, name: 'x' };
    expect(await hashJson(a)).toBe(await hashJson(b));
  });

  it('produces different hashes for different array orderings', async () => {
    const a = [{ id: '1' }, { id: '2' }];
    const b = [{ id: '2' }, { id: '1' }];
    expect(await hashJson(a)).not.toBe(await hashJson(b));
  });

  it('treats undefined as equivalent to missing', async () => {
    const a = { id: 'x', optional: undefined, content: 'hi' };
    const b = { id: 'x', content: 'hi' };
    expect(await hashJson(a)).toBe(await hashJson(b));
  });
});
