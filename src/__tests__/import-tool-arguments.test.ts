import './setup';
import { describe, expect, it } from 'vitest';
import { validateImportToolArguments } from '../services/import/import-tool-arguments';

const schema = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    mode: { type: 'string', enum: ['fast', 'full'] },
    count: { type: 'integer', minimum: 1, maximum: 5 },
    ratio: { type: 'number' },
    target: { type: ['string', 'null'] },
    ids: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string' } },
    scope: {
      type: 'object',
      properties: {
        chapters: {
          type: 'array',
          items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        },
      },
      required: ['chapters'],
    },
  },
  required: ['name'],
};

function message(value: unknown, path?: string): string | undefined {
  try {
    validateImportToolArguments(schema, value, path);
  } catch (error) {
    return (error as Error).message;
  }
  return undefined;
}

describe('导入工具参数校验（规则在基底，这里只写成导入的错误）', () => {
  it('合规的参数通过', () => {
    expect(
      message({
        name: '书',
        mode: 'full',
        count: 5,
        ratio: 0.5,
        target: null,
        ids: ['a', 'b'],
        scope: { chapters: [{ id: 'c1' }] },
      }),
    ).toBeUndefined();
  });

  it('各种不合规写成 INVALID_ARGUMENTS 并指出字段的位置', () => {
    expect(message('书')).toBe('INVALID_ARGUMENTS: arguments 类型须为 object');
    expect(message({})).toBe('INVALID_ARGUMENTS: name 缺失');
    expect(message({ name: '书', extra: 1 })).toBe('INVALID_ARGUMENTS: extra 不是允许的字段');
    expect(message({ name: 3 })).toBe('INVALID_ARGUMENTS: name 类型须为 string');
    expect(message({ name: '书', target: 3 })).toBe(
      'INVALID_ARGUMENTS: target 类型须为 string / null',
    );
    expect(message({ name: '书', mode: 'slow' })).toBe('INVALID_ARGUMENTS: mode 不在允许值中');
    expect(message({ name: '书', count: 1.5 })).toBe('INVALID_ARGUMENTS: count 类型须为 integer');
    expect(message({ name: '书', count: 0 })).toBe('INVALID_ARGUMENTS: count 不能小于 1');
    expect(message({ name: '书', count: 6 })).toBe('INVALID_ARGUMENTS: count 不能大于 5');
    expect(message({ name: '书', ratio: Number.NaN })).toBe(
      'INVALID_ARGUMENTS: ratio 类型须为 number',
    );
    expect(message({ name: '书', ids: [] })).toBe('INVALID_ARGUMENTS: ids 至少需要 1 项');
    expect(message({ name: '书', ids: ['a', 'b', 'c'] })).toBe('INVALID_ARGUMENTS: ids 最多 2 项');
    expect(message({ name: '书', ids: ['a', 2] })).toBe(
      'INVALID_ARGUMENTS: ids[1] 类型须为 string',
    );
    expect(message({ name: '书', scope: {} })).toBe('INVALID_ARGUMENTS: scope.chapters 缺失');
    expect(message({ name: '书', scope: { chapters: [{ id: 'c1' }, {}] } })).toBe(
      'INVALID_ARGUMENTS: scope.chapters[1].id 缺失',
    );
    expect(message({ name: '书', scope: { chapters: [{ id: 'c1', title: '一' }] } })).toBe(
      'INVALID_ARGUMENTS: scope.chapters[0].title 不是允许的字段',
    );
  });

  it('只报第一处：按参数里字段的先后，先查已有字段再查缺失的必填字段', () => {
    expect(message({ mode: 'slow', count: 9 })).toBe('INVALID_ARGUMENTS: mode 不在允许值中');
    expect(message({ extra: 1 })).toBe('INVALID_ARGUMENTS: extra 不是允许的字段');
  });

  it('给出起始位置时，字段的位置接在它后面', () => {
    expect(message({}, 'input')).toBe('INVALID_ARGUMENTS: input.name 缺失');
    expect(message(3, 'input')).toBe('INVALID_ARGUMENTS: input 类型须为 object');
  });
});
