import {
  deleteEntity,
  entitiesInChapter,
  findEntity,
  searchEntities,
  writeEntity,
  type EntityPatchInput,
} from 'src/services/agent-base/entities';
import {
  describeTool,
  singleIdToolParameters,
  stringToolParameter,
  toolDefinition,
} from 'src/services/agent-base/tool-descriptions';
import { AGENT_LOCALE, translateText } from 'src/i18n/translate';
import { LocalizedError } from 'src/utils/localized-error';
import { requireValidKeywords, resolveBookSync } from './chapter-scope-helpers';
import { characterEditContext, serializeCharacterForTool } from './character-tool-helpers';
import { entityIssueError } from './entity-tool-feedback';
import { searchRelatedMemoriesHybrid } from './memory-helper';
import { bookToolContext, fuzzyMatches } from './tool-feedback';
import { parseToolArgs, type ToolDefinition, type ToolContext } from './types';

/**
 * 角色工具。校验、查找、筛选与写入都在基底（agent-base/entities），与外部 Agent 的
 * upsert_characters / list_characters / delete_characters 共用；这里只解析参数、
 * 上报操作（供撤销）并把结果写成工具 JSON。
 */

/** 回退搜索最大返回条目数，避免 token 膨胀 */
const MAX_FALLBACK_RESULTS = 10;

/** 把工具参数对应到基底的补丁字段 */
function characterInput(args: Record<string, unknown>): EntityPatchInput {
  return {
    name: args.name,
    translation: args.translation,
    sex: args.sex,
    description: args.description,
    speakingStyle: args.speaking_style,
    aliases: args.aliases,
  };
}

export const characterTools: ToolDefinition[] = [
  {
    definition: toolDefinition('create_character', {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: describeTool('create_character.parameters.properties.name'),
        },
        translation: {
          type: 'string',
          description: describeTool('create_character.parameters.properties.translation'),
        },
        sex: {
          type: 'string',
          enum: ['male', 'female', 'other'],
          description: describeTool('create_character.parameters.properties.sex'),
        },
        description: {
          type: 'string',
          description: describeTool('create_character.parameters.properties.description'),
        },
        speaking_style: {
          type: 'string',
          description: describeTool('create_character.parameters.properties.speaking_style'),
        },
        aliases: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: {
                type: 'string',
                description: describeTool(
                  'create_character.parameters.properties.aliases.items.properties.id',
                ),
              },
              name: {
                type: 'string',
                description: describeTool(
                  'create_character.parameters.properties.aliases.items.properties.name',
                ),
              },
              translation: {
                type: 'string',
                description: describeTool(
                  'create_character.parameters.properties.aliases.items.properties.translation',
                ),
              },
            },
            required: ['name', 'translation'],
          },
          description: describeTool('create_character.parameters.properties.aliases'),
        },
      },
      required: ['name', 'translation'],
    }),
    handler: async (args, context: ToolContext) => {
      const { bookId, onAction, language } = bookToolContext(context);
      const result = await writeEntity(
        'character',
        bookId,
        language,
        { input: characterInput(args) },
        { mode: 'create', emptyTranslation: 'clear' },
      );
      if (!result.ok) throw entityIssueError('character', result.issue, undefined);
      const character = result.entity;

      onAction?.({ type: 'create', entity: 'character', data: character });

      return JSON.stringify({
        success: true,
        message: translateText(AGENT_LOCALE, 'aiEntityFeedback.characterCreated'),
        character: serializeCharacterForTool(character, language),
      });
    },
  },
  {
    definition: toolDefinition('get_character', {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: describeTool('get_character.parameters.properties.name'),
        },
        include_memory: {
          type: 'boolean',
          description: describeTool('get_character.parameters.properties.include_memory'),
        },
      },
      required: ['name'],
    }),
    handler: async (args, context: ToolContext) => {
      const { bookId, onAction, language } = bookToolContext(context);
      const parsedArgs = parseToolArgs<{ name: string; include_memory?: boolean }>(args);
      const { include_memory = true } = parsedArgs;
      // 类型守卫：确保 name 为有效字符串
      const name = typeof parsedArgs.name === 'string' ? parsedArgs.name.trim() : '';
      if (!name) {
        throw new LocalizedError(
          'CHARACTER_NAME_REQUIRED',
          'aiEntityFeedback.characterNameRequired',
          {},
        );
      }

      const book = resolveBookSync(bookId);

      const allCharacters = book.characterSettings ?? [];
      const found = findEntity(allCharacters, { name });
      if (found.status === 'ambiguous') {
        throw entityIssueError('character', 'NAME_AMBIGUOUS', undefined);
      }

      if (found.status !== 'found') {
        // 精确匹配没有：给出名称、译名、说明或别名里含有它的角色
        const fallbackMatches = searchEntities('character', allCharacters, [name], { language });
        if (fallbackMatches.length > 0) {
          onAction?.({
            type: 'read',
            entity: 'character',
            data: { character_name: name, tool_name: 'get_character (fallback search)' },
          });

          // 限制返回条目数，避免 token 膨胀
          const { items: limitedMatches, ...matchSummary } = fuzzyMatches(
            fallbackMatches,
            MAX_FALLBACK_RESULTS,
            name,
          );
          return JSON.stringify({
            ...matchSummary,
            characters: limitedMatches.map((char) => serializeCharacterForTool(char, language)),
          });
        }

        return JSON.stringify({
          success: false,
          error_code: 'CHARACTER_NOT_FOUND',
          message: translateText(AGENT_LOCALE, 'aiEntityFeedback.characterNoMatch', { name }),
        });
      }
      const character = found.entity;

      // 报告读取操作
      if (onAction) {
        onAction({
          type: 'read',
          entity: 'character',
          data: {
            character_name: name,
            tool_name: 'get_character',
          },
        });
      }

      // 搜索相关记忆
      let relatedMemories: Array<{ id: string; summary: string }> = [];
      if (include_memory && bookId) {
        const aliasKeywords = character.aliases?.map((alias) => alias.name) || [];
        relatedMemories = await searchRelatedMemoriesHybrid(
          bookId,
          [{ type: 'character', id: character.id }],
          [name, ...aliasKeywords],
          5,
          language,
        );
      }

      return JSON.stringify({
        success: true,
        character: serializeCharacterForTool(character, language),
        ...(include_memory && relatedMemories.length > 0
          ? { related_memories: relatedMemories }
          : {}),
      });
    },
  },
  {
    definition: toolDefinition('update_character', {
      type: 'object',
      properties: {
        character_id: stringToolParameter('update_character.parameters.properties.character_id'),
        name: {
          type: 'string',
          description: describeTool('update_character.parameters.properties.name'),
        },
        translation: {
          type: 'string',
          description: describeTool('update_character.parameters.properties.translation'),
        },
        sex: {
          type: 'string',
          enum: ['male', 'female', 'other'],
          description: describeTool('update_character.parameters.properties.sex'),
        },
        description: {
          type: 'string',
          description: describeTool('update_character.parameters.properties.description'),
        },
        speaking_style: {
          type: 'string',
          description: describeTool('update_character.parameters.properties.speaking_style'),
        },
        aliases: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: {
                type: 'string',
                description: describeTool(
                  'update_character.parameters.properties.aliases.items.properties.id',
                ),
              },
              name: {
                type: 'string',
                description: describeTool(
                  'update_character.parameters.properties.aliases.items.properties.name',
                ),
              },
              translation: {
                type: 'string',
                description: describeTool(
                  'update_character.parameters.properties.aliases.items.properties.translation',
                ),
              },
            },
            required: ['name', 'translation'],
          },
          description: describeTool('update_character.parameters.properties.aliases'),
        },
      },
      required: ['character_id'],
    }),
    handler: async (args, context: ToolContext) => {
      const { bookId, onAction, language, character_id } = characterEditContext(args, context);

      // 空字符串的译名（角色或别名）表示清除执行语言下的译名
      const result = await writeEntity(
        'character',
        bookId,
        language,
        { id: character_id, input: characterInput(args) },
        { mode: 'update', emptyTranslation: 'clear' },
      );
      if (!result.ok) throw entityIssueError('character', result.issue, character_id);
      const character = result.entity;

      // previousData 是改之前的副本，用于 revert
      onAction?.({
        type: 'update',
        entity: 'character',
        data: character,
        ...(result.previous ? { previousData: result.previous } : {}),
      });

      return JSON.stringify({
        success: true,
        message: translateText(AGENT_LOCALE, 'aiEntityFeedback.characterUpdated'),
        character: serializeCharacterForTool(character, language),
      });
    },
  },
  {
    definition: toolDefinition(
      'delete_character',
      singleIdToolParameters('delete_character', 'character_id'),
    ),
    handler: async (args, context: ToolContext) => {
      const { bookId, onAction, character_id } = characterEditContext(args, context);

      const result = await deleteEntity('character', bookId, character_id);
      if (!result.ok) throw entityIssueError('character', result.issue, character_id);

      // previousData 是删之前的副本，用于在 toast 中显示详细信息和 revert
      onAction?.({
        type: 'delete',
        entity: 'character',
        data: { id: character_id, name: result.previous.name },
        previousData: result.previous,
      });

      return JSON.stringify({
        success: true,
        message: translateText(AGENT_LOCALE, 'aiEntityFeedback.characterDeleted'),
      });
    },
  },
  {
    definition: toolDefinition('search_characters_by_keywords', {
      type: 'object',
      properties: {
        keywords: {
          type: 'array',
          items: {
            type: 'string',
          },
          description: describeTool('search_characters_by_keywords.parameters.properties.keywords'),
        },
        translation_only: {
          type: 'boolean',
          description: describeTool(
            'search_characters_by_keywords.parameters.properties.translation_only',
          ),
        },
        include_memory: {
          type: 'boolean',
          description: describeTool(
            'search_characters_by_keywords.parameters.properties.include_memory',
          ),
        },
        fuzzy: {
          type: 'boolean',
          description: describeTool('search_characters_by_keywords.parameters.properties.fuzzy'),
        },
      },
      required: ['keywords'],
    }),
    handler: async (args, context: ToolContext) => {
      const { bookId, onAction, language } = bookToolContext(context);
      const parsedArgs = parseToolArgs<{
        keywords: string[];
        translation_only?: boolean;
        include_memory?: boolean;
        fuzzy?: boolean;
      }>(args);
      const {
        keywords,
        translation_only = false,
        include_memory = true,
        fuzzy = false,
      } = parsedArgs;
      const validKeywords = requireValidKeywords(keywords);

      const book = resolveBookSync(bookId);

      // 报告读取操作
      if (onAction) {
        onAction({
          type: 'read',
          entity: 'character',
          data: {
            tool_name: 'search_characters_by_keywords',
            keywords: validKeywords,
          },
        });
      }

      // 名称、译名、说明或别名匹配任一关键词即可（OR 逻辑）；translation_only 时不看原名与
      // 说明，并且角色本身必须有译名。匹配规则在基底，与外部 Agent 的 list_characters 共用。
      const filteredCharacters = searchEntities(
        'character',
        book.characterSettings ?? [],
        validKeywords,
        { language, fuzzy, translationOnly: translation_only },
      );

      // 搜索相关记忆
      let relatedMemories: Array<{ id: string; summary: string }> = [];
      if (include_memory && bookId) {
        const attachments = filteredCharacters.map((char) => ({
          type: 'character' as const,
          id: char.id,
        }));
        relatedMemories = await searchRelatedMemoriesHybrid(
          bookId,
          attachments,
          validKeywords,
          5,
          language,
        );
      }

      return JSON.stringify({
        success: true,
        characters: filteredCharacters.map((char) => serializeCharacterForTool(char, language)),
        count: filteredCharacters.length,
        ...(include_memory && relatedMemories.length > 0
          ? { related_memories: relatedMemories }
          : {}),
      });
    },
  },
  {
    definition: toolDefinition('list_characters', {
      type: 'object',
      properties: {
        chapter_id: {
          type: 'string',
          description: describeTool('list_characters.parameters.properties.chapter_id'),
        },
        all_chapters: {
          type: 'boolean',
          description: describeTool('list_characters.parameters.properties.all_chapters'),
        },
        limit: {
          type: 'number',
          description: describeTool('list_characters.parameters.properties.limit'),
        },
      },
      required: [],
    }),
    handler: async (args, context: ToolContext) => {
      const { bookId, onAction, language } = bookToolContext(context);
      const parsedArgs = parseToolArgs<{
        chapter_id?: string;
        all_chapters?: boolean;
        limit?: number;
      }>(args);
      const { chapter_id, all_chapters = false, limit } = parsedArgs;
      const book = resolveBookSync(bookId);

      // 报告读取操作
      if (onAction) {
        onAction({
          type: 'read',
          entity: 'character',
          data: {
            tool_name: 'list_characters',
            chapter_id,
          },
        });
      }

      // all_chapters 为 false 且提供了 chapter_id 时，只留在该章原文里出现的角色
      let characters =
        !all_chapters && chapter_id
          ? await entitiesInChapter('character', book, chapter_id)
          : (book.characterSettings ?? []);

      if (limit && limit > 0) {
        characters = characters.slice(0, limit);
      }

      return JSON.stringify({
        success: true,
        characters: characters.map((char) => serializeCharacterForTool(char, language)),
        total: characters.length,
        all_characters_count: book.characterSettings?.length || 0,
        ...(chapter_id ? { chapter_id } : {}),
        ...(all_chapters ? { all_chapters: true } : {}),
      });
    },
  },
];
