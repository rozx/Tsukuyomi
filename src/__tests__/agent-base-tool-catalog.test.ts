import { describe, expect, it } from 'vitest';
import {
  catalogParameter,
  catalogParameters,
  catalogTool,
  parameterSource,
  TOOL_CATALOG,
} from 'src/services/agent-base/tooling/tool-catalog';
import {
  describeTool,
  finalizeToolDefinition,
} from 'src/services/agent-base/tooling/tool-descriptions';

type Schema = {
  type: string;
  description?: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
};

describe('基底 · 工具目录（站内工具与外部 Agent 工具的参数与说明取自同一份定义）', () => {
  it('整套参数：类型、取值、必填来自目录，说明取自简中文字', () => {
    const schema = catalogParameters('create_character') as unknown as Schema;
    expect(schema.type).toBe('object');
    expect(Object.keys(schema.properties!)).toEqual([
      'name',
      'translation',
      'sex',
      'description',
      'speaking_style',
      'aliases',
    ]);
    expect(schema.required).toEqual(['name', 'translation']);
    expect(schema.properties!.sex).toEqual({
      type: 'string',
      enum: ['male', 'female', 'other'],
      description: describeTool('create_character.parameters.properties.sex'),
    });
    const aliases = schema.properties!.aliases!;
    expect(aliases.type).toBe('array');
    expect(aliases.items!.required).toEqual(['name', 'translation']);
    expect(aliases.items!.properties!.id!.description).toBe(
      describeTool('create_character.parameters.properties.aliases.items.properties.id'),
    );
  });

  it('目录里显式写空必填的工序照样带空的 required；数组元素是文字时只有类型', () => {
    const schema = catalogParameters('update_book_info') as unknown as Schema;
    expect(schema.required).toEqual([]);
    expect(schema.properties!.tags).toEqual({
      type: 'array',
      items: { type: 'string' },
      description: describeTool('update_book_info.parameters.properties.tags'),
    });
  });

  it('站内工具由目录直接得到，经定稿后说明与协议保持不变', () => {
    const tool = catalogTool('delete_term');
    expect(tool).toEqual({
      type: 'function',
      function: {
        name: 'delete_term',
        description: describeTool('delete_term'),
        parameters: {
          type: 'object',
          properties: {
            term_id: {
              type: 'string',
              description: describeTool('delete_term.parameters.properties.term_id'),
            },
          },
          required: ['term_id'],
        },
      },
    });
    expect(finalizeToolDefinition(tool)).toEqual(tool);
  });

  it('通道选项：改名、略去、必填各自声明，定义本身不变', () => {
    const schema = catalogParameters('find_paragraph_by_keywords', {
      audience: 'external',
      omit: ['keywords', 'translation_keywords', 'include_memory'],
      rename: { only_with_translation: 'only_translated', max_paragraphs: 'limit' },
      required: ['chapter_id'],
      params: { max_paragraphs: { limits: { default: 20, max: 100 } } },
    }) as unknown as Schema;
    expect(Object.keys(schema.properties!)).toEqual(['chapter_id', 'limit', 'only_translated']);
    expect(schema.required).toEqual(['chapter_id']);
    expect(schema.properties!.limit!.description).toBe(
      '可选的最大返回段落数量（默认 20，最多 100）',
    );
    // 站内用自己的默认值，文字仍是同一条
    expect(
      catalogParameter('find_paragraph_by_keywords.max_paragraphs', { limits: { default: 1 } })
        .description,
    ).toBe('可选的最大返回段落数量（默认 1）');
  });

  it('改名后的必填项跟着改名，略去的必填项不再出现', () => {
    const renamed = catalogParameters('update_term', {
      rename: { term_id: 'id' },
    }) as unknown as Schema;
    expect(renamed.required).toEqual(['id']);
    const omitted = catalogParameters('create_term', { omit: ['name'] }) as unknown as Schema;
    expect(omitted.required).toEqual(['translation']);
  });

  it('单个参数：外部一侧换成外部的工具名与写法，可补一句本通道的说明', () => {
    const external = catalogParameter('query_chapter.limit', {
      audience: 'external',
      limits: { default: 5, max: 20 },
    });
    expect(external.type).toBe('number');
    expect(external.description).toContain('默认 5，最多 20');
    expect(external.description).toContain('get_chapter_paragraphs');
    expect(external.description).not.toContain('get_chapter_info');
    const builtin = catalogParameter('query_chapter.limit', { limits: { default: 5 } });
    expect(builtin.description).toContain('get_chapter_info');
    expect(builtin.description!.startsWith('默认 5。')).toBe(true);

    const noted = catalogParameter('search_help_docs.query', {
      audience: 'external',
      note: 'Omit to list all guides.',
    });
    // 说明没有句末标点时先补句号，再接补充
    expect(noted.description).toBe(
      `${describeTool('search_help_docs.parameters.properties.query')}。 Omit to list all guides.`,
    );
    expect(
      catalogParameter('get_chapter_info.offset', { note: 'Ignored when from_end is true.' })
        .description,
    ).toBe(
      `${describeTool('get_chapter_info.parameters.properties.offset')} Ignored when from_end is true.`,
    );
  });

  it('数组元素里的参数：可单独取用，也可在整套参数里略去或改必填', () => {
    const aliasName = catalogParameter('create_character.aliases.name', { audience: 'external' });
    expect(aliasName).toEqual({
      type: 'string',
      description: describeTool(
        'create_character.parameters.properties.aliases.items.properties.name',
      ),
    });
    const aliases = catalogParameter('create_character.aliases', {
      audience: 'external',
      items: { omit: ['id'] },
    }) as unknown as Schema;
    expect(Object.keys(aliases.items!.properties!)).toEqual(['name', 'translation']);
    expect(aliases.items!.required).toEqual(['name', 'translation']);
  });

  it('说明的变体：按开关选用同一参数登记的另一条文字', () => {
    for (const variant of ['enabled', 'disabled'] as const) {
      const schema = catalogParameters('add_translation_batch', {
        params: {
          paragraphs: {
            items: {
              required: ['paragraph_id', 'translated_text'],
              params: { original_text_prefix: { variant } },
            },
          },
        },
      }) as unknown as Schema;
      const items = schema.properties!.paragraphs!.items!;
      expect(items.required).toEqual(['paragraph_id', 'translated_text']);
      expect(items.properties!.original_text_prefix!.description).toBe(
        describeTool(
          'add_translation_batch.parameters.properties.paragraphs.items.properties.original_text_prefix.' +
            variant,
        ),
      );
    }
  });

  it('取值范围是通道选项：目录不写范围时，各通道自己声明', () => {
    const builtin = catalogParameter('list_memories.limit', {
      range: { minimum: 1, maximum: 100 },
      limits: { default: 20, suggested: 50 },
    });
    expect(builtin).toEqual({
      type: 'number',
      minimum: 1,
      maximum: 100,
      description: '返回数量（默认 20，建议不超过 50）',
    });
    const external = catalogParameter('list_memories.limit', {
      audience: 'external',
      limits: { default: 50, max: 200 },
    });
    expect(external).toEqual({ type: 'number', description: '返回数量（默认 50，最多 200）' });
  });

  it('默认返回全部的条数上限也用同一条文字', () => {
    expect(catalogParameter('list_terms.limit', { limits: { default: 'all' } }).description).toBe(
      '返回的术语数量限制（可选，默认返回所有）',
    );
    expect(
      catalogParameter('list_terms.limit', {
        audience: 'external',
        limits: { default: 'all', max: 500 },
      }).description,
    ).toBe('返回的术语数量限制（可选，默认返回所有，最多 500）');
  });

  it('说明里要填的值没给时拒绝，避免把占位符原样交给模型', () => {
    expect(() => catalogParameter('list_terms.limit')).toThrow(/MISSING_TOOL_DESCRIPTION_VALUE/);
    expect(() => catalogParameter('update_special_instructions.mode')).toThrow(
      /MISSING_TOOL_DESCRIPTION_VALUE/,
    );
  });

  it('不存在的工序、参数、被略去或改名的参数名写错时拒绝', () => {
    expect(() => catalogParameter('no_such_tool.name' as never)).toThrow(/UNKNOWN_TOOL_PARAMETER/);
    expect(() => catalogParameter('create_term.nope' as never)).toThrow(/UNKNOWN_TOOL_PARAMETER/);
    expect(() => catalogParameters('create_term', { omit: ['nope'] })).toThrow(
      /UNKNOWN_TOOL_PARAMETER/,
    );
    expect(() => catalogParameters('create_term', { rename: { nope: 'x' } })).toThrow(
      /UNKNOWN_TOOL_PARAMETER/,
    );
    expect(() => catalogParameters('create_term', { required: ['nope'] })).toThrow(
      /UNKNOWN_TOOL_PARAMETER/,
    );
  });

  it('每次取用得到新的对象并记下出处，改动一处不影响别处', () => {
    const first = catalogParameter('create_term.name');
    const second = catalogParameter('create_term.name', { audience: 'external' });
    expect(first).not.toBe(second);
    expect(parameterSource(first)).toEqual({ ref: 'create_term.name', options: {} });
    expect(parameterSource(second)).toEqual({
      ref: 'create_term.name',
      options: { audience: 'external' },
    });
    expect(parameterSource({ ...first })).toBeUndefined();
    const whole = catalogParameters('create_term', { audience: 'external' });
    expect(parameterSource(whole.properties.translation as object)).toEqual({
      ref: 'create_term.translation',
      options: { audience: 'external' },
    });
  });

  it('共用参数：外部各工具的 book_id、目标语言、翻页起点用同一条定义', () => {
    const bookId = catalogParameter('shared.book_id', { audience: 'external' });
    expect(bookId.type).toBe('string');
    expect(bookId.description).toContain('ID');
    expect(catalogParameter('shared.target_language', { audience: 'external' })).toMatchObject({
      type: 'string',
      enum: ['zh-CN', 'zh-TW', 'en-US'],
    });
    expect(catalogParameter('shared.offset', { audience: 'external' }).description).toContain(
      'next_offset',
    );
  });

  it('目录里每个参数在两个通道都能给出说明（需要填值的除外）', () => {
    const NEEDS_VALUES = /MISSING_TOOL_DESCRIPTION_VALUE/;
    let described = 0;
    for (const [operation, definition] of Object.entries(TOOL_CATALOG)) {
      for (const name of Object.keys(definition.parameters)) {
        for (const audience of ['builtin', 'external'] as const) {
          try {
            const schema = catalogParameter(`${operation}.${name}` as never, { audience });
            expect(schema.description!.length, `${operation}.${name}`).toBeGreaterThan(0);
            described++;
          } catch (error) {
            // 只允许「要填值」这一种拒绝；键缺失会在这里暴露
            expect(String(error), `${operation}.${name}`).toMatch(NEEDS_VALUES);
          }
        }
      }
    }
    expect(described).toBeGreaterThan(150);
  });
});
