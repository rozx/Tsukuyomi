import type { AITool, AIToolCall, AIToolCallResult } from 'src/services/ai/types/ai-service';
import type { ActionInfo, ToolDefinition } from './types';
import type { ToastCallback } from './toast-helper';
import { finalizeToolDefinition } from 'src/services/agent-base/tool-descriptions';
import {
  buildErrorToolResult,
  buildUnknownToolResult,
  invokeToolHandler,
  type HandleToolCallOptions,
} from './tool-call-invoker';
import { terminologyTools } from './terminology-tools';
import { characterTools } from './character-tools';
import { paragraphTools } from './paragraph-tools';
import { webSearchTools } from './web-search-tools';
import { bookTools } from './book-tools';
import { memoryTools } from './memory-tools';
import { navigationTools } from './navigation-tools';
import { todoListTools } from './todo-list-tools';
import { askUserTools } from './ask-user-tools';
import { taskStatusTools } from './task-status-tools';
import { createTranslationTools, type CreateTranslationToolsOptions } from './translation-tools';
import { helpDocsTools } from './help-docs-tools';
import { specialInstructionTools } from './special-instruction-tools';
import { GlobalConfig } from 'src/services/global-config-cache';
import { useSettingsStore } from 'src/stores/settings';
import { isLocalEmbeddingEffectivelyEnabled } from 'src/utils/local-embedding';

/** 依赖本地嵌入的工具 —— 总开关 OFF / 手机端时从可用集合里整体剔除 */
const EMBEDDING_DEPENDENT_TOOL_NAMES = ['query_chapter'] as const;

/**
 * 根据当前设置判断本地嵌入是否有效启用(桌面 + 用户 toggle on)。
 * 读 Pinia 失败时按"未启用"处理,避免因未初始化就向模型暴露用不了的工具。
 */
function isLocalEmbeddingOn(): boolean {
  try {
    const store = useSettingsStore();
    return isLocalEmbeddingEffectivelyEnabled(store.settings.enableLocalEmbedding);
  } catch {
    return false;
  }
}

export type { ActionInfo };

/**
 * 工具名称常量
 */
const TRANSLATION_MANAGEMENT_TOOLS = [
  'add_translation',
  'update_translation',
  'remove_translation',
  'select_translation',
  'batch_replace_translations',
] as const;

const NAVIGATION_AND_LIST_TOOLS = [
  'navigate_to_chapter',
  'navigate_to_paragraph',
  'get_book_info',
  'list_chapters',
  'get_chapter_info',
  'update_book_info',
  'move_chapters',
  'list_characters',
  'list_terms',
  'list_memories',
];

const TODO_MUTATION_TOOLS = ['create_todo', 'update_todos', 'delete_todo'] as const;

/** 特殊指令工具：仅聊天助手使用，翻译/润色/校对任务中不暴露（指令已注入提示词） */
const SPECIAL_INSTRUCTION_TOOLS = [
  'get_special_instructions',
  'update_special_instructions',
] as const;

export class ToolRegistry {
  /**
   * 通用的工具过滤方法
   */
  private static filterTools(tools: AITool[], excludedNames: readonly string[]): AITool[] {
    return tools.filter((tool) => !excludedNames.includes(tool.function.name));
  }

  /**
   * 通用的工具映射方法
   */
  private static mapTools(toolDefinitions: ToolDefinition[]): AITool[] {
    return toolDefinitions.map((tool) => finalizeToolDefinition(tool.definition));
  }

  static getTerminologyTools(bookId: string | undefined): AITool[] {
    if (!bookId) return [];
    return this.mapTools(terminologyTools);
  }

  static getCharacterSettingTools(bookId: string | undefined): AITool[] {
    if (!bookId) return [];
    return this.mapTools(characterTools);
  }

  static getParagraphTools(bookId: string | undefined): AITool[] {
    if (!bookId) return [];
    return this.mapTools(paragraphTools);
  }

  static getBookTools(bookId: string | undefined): AITool[] {
    if (!bookId) return [];
    const all = this.mapTools(bookTools);
    // 本地嵌入关闭(手机端 / 用户 toggle off)时,剔除依赖嵌入的工具,
    // 让模型的工具列表和 prompt 描述保持一致 —— 不描述用不了的工具。
    if (!isLocalEmbeddingOn()) {
      return this.filterTools(all, EMBEDDING_DEPENDENT_TOOL_NAMES);
    }
    return all;
  }

  static getSpecialInstructionTools(bookId: string | undefined): AITool[] {
    if (!bookId) return [];
    return this.mapTools(specialInstructionTools);
  }

  static getMemoryTools(bookId: string | undefined): AITool[] {
    if (!bookId) return [];
    return this.mapTools(memoryTools);
  }

  static getNavigationTools(bookId: string | undefined): AITool[] {
    if (!bookId) return [];
    return this.mapTools(navigationTools);
  }

  /**
   * 网络搜索 / 网页读取工具。配置 Tavily Key 时总是提供；
   * allowFirecrawlOnly（助手聊天）时，Firecrawl 回退开启也可提供（未配置 Tavily 时经 Firecrawl）。
   * 翻译 / 润色 / 校对任务不传该选项，避免长任务消耗与网页抓取共用的 keyless 额度。
   */
  static getWebSearchTools(options: { allowFirecrawlOnly?: boolean }): AITool[] {
    if (GlobalConfig.getTavilyApiKey()) return this.mapTools(webSearchTools);
    if (options.allowFirecrawlOnly && GlobalConfig.getFirecrawlFallbackEnabled()) {
      return this.mapTools(webSearchTools);
    }
    return [];
  }

  static getTodoListTools(): AITool[] {
    return this.mapTools(todoListTools);
  }

  static getAskUserTools(): AITool[] {
    return this.mapTools(askUserTools);
  }

  static getTaskStatusTools(): AITool[] {
    return this.mapTools(taskStatusTools);
  }

  static getHelpDocsTools(): AITool[] {
    return this.mapTools(helpDocsTools);
  }

  /**
   * 仅用于聊天助手的工具集合（包含帮助文档工具）
   */
  static getAssistantTools(bookId: string | undefined): AITool[] {
    return [
      ...this.getAllTools(bookId, undefined, { allowFirecrawlOnly: true }),
      ...this.getHelpDocsTools(),
    ];
  }

  static getTranslationToolsForAI(options: CreateTranslationToolsOptions | undefined): AITool[] {
    return this.mapTools(createTranslationTools(options));
  }

  static getAllTools(
    bookId: string | undefined,
    toolOptions: CreateTranslationToolsOptions | undefined,
    webSearchOptions: { allowFirecrawlOnly?: boolean },
  ): AITool[] {
    const tools: AITool[] = [
      // 网络搜索工具（不需要 bookId；可用性见 getWebSearchTools）
      ...this.getWebSearchTools(webSearchOptions),
      // 待办事项工具始终可用（不需要 bookId）
      ...this.getTodoListTools(),
      // ask_user 始终可用（不需要 bookId；会阻塞等待用户回答）
      ...this.getAskUserTools(),
      // AI 任务状态工具始终可用
      ...this.getTaskStatusTools(),
    ];

    // 其他工具需要 bookId
    if (bookId) {
      tools.push(
        ...this.getTerminologyTools(bookId),
        ...this.getCharacterSettingTools(bookId),
        ...this.getParagraphTools(bookId),
        ...this.getBookTools(bookId),
        ...this.getSpecialInstructionTools(bookId),
        ...this.getMemoryTools(bookId),
        ...this.getNavigationTools(bookId),
        // 翻译相关工具（add_translation_batch）- 用于 translation/polish/proofreading
        ...this.getTranslationToolsForAI(toolOptions),
      );
    }

    return tools;
  }

  /**
   * 获取工具列表，排除翻译管理工具（add_translation, update_translation, remove_translation, select_translation, batch_replace_translations）
   * 用于需要避免 AI 直接修改翻译历史的服务（例如：润色/校对等只返回 JSON 的服务）
   */
  static getToolsExcludingTranslationManagement(
    bookId: string | undefined,
    toolOptions: CreateTranslationToolsOptions | undefined,
  ): AITool[] {
    const allTools = this.getAllTools(bookId, toolOptions, {});
    return this.filterTools(allTools, TRANSLATION_MANAGEMENT_TOOLS);
  }

  /**
   * 聊天助手专用工具（排除翻译管理工具和任务状态工具）
   * 排除的工具：
   * - add_translation_batch: 翻译/润色/校对专用，不在助手聊天中可用
   * - update_task_status: 任务状态管理专用，不在助手聊天中可用
   */
  static getAssistantToolsExcludingTranslationManagement(bookId: string | undefined): AITool[] {
    const allTools = this.getAssistantTools(bookId);
    return this.filterTools(allTools, ['add_translation_batch', 'update_task_status']);
  }

  /**
   * 获取单段落润色/校对模式的工具集
   * 包含只读上下文工具 + add_translation_batch
   * 排除数据修改工具、update_task_status、ask_user、待办事项和导航工具
   */
  static getSingleParagraphPolishTools(bookId: string | undefined): AITool[] {
    if (!bookId) return [];

    const allowedToolNames = [
      // 段落工具（只读）
      'get_previous_paragraphs',
      'get_next_paragraphs',
      'get_paragraph_info',
      'get_paragraph_position',
      'find_paragraph_by_keywords',
      'search_paragraphs_by_regex',
      'get_translation_history',
      // 术语工具（只读）
      'get_term',
      'search_terms_by_keywords',
      'list_terms',
      // 角色工具（只读）
      'get_character',
      'search_characters_by_keywords',
      'list_characters',
      // 记忆工具（只读）
      'search_memories',
      'get_memory',
      'list_memories',
      // 书籍工具（只读）
      'get_book_info',
      'get_chapter_info',
      'query_chapter',
      // 网络搜索
      'search_web',
      'fetch_webpage',
      // 翻译提交
      'add_translation_batch',
    ];

    const allTools = [
      ...this.getParagraphTools(bookId),
      ...this.getTerminologyTools(bookId),
      ...this.getCharacterSettingTools(bookId),
      ...this.getMemoryTools(bookId),
      ...this.getBookTools(bookId),
      ...this.getWebSearchTools({}),
      ...this.getTranslationToolsForAI(undefined),
    ];

    return allTools.filter((tool) => allowedToolNames.includes(tool.function.name));
  }

  /**
   * 获取翻译服务允许的工具
   * 排除翻译管理工具和导航/列表工具，让AI专注于当前文本块
   */
  static getTranslationTools(
    bookId: string | undefined,
    options: { excludeAskUser?: boolean; enableOriginalTextValidation?: boolean } | undefined,
  ): AITool[] {
    const toolOptions: CreateTranslationToolsOptions | undefined =
      options?.enableOriginalTextValidation !== undefined
        ? { enableOriginalTextValidation: options.enableOriginalTextValidation }
        : undefined;
    const allTools = this.getToolsExcludingTranslationManagement(bookId, toolOptions);
    let tools = this.filterTools(allTools, NAVIGATION_AND_LIST_TOOLS);
    tools = this.filterTools(tools, TODO_MUTATION_TOOLS);
    tools = this.filterTools(tools, SPECIAL_INSTRUCTION_TOOLS);

    // 书籍级配置：在翻译相关任务中跳过 ask_user（不向模型提供该工具）
    if (options?.excludeAskUser) {
      tools = this.filterTools(tools, ['ask_user', 'ask_user_batch']);
    }

    return tools;
  }

  /**
   * 获取所有工具定义（用于工具调用处理）
   */
  private static getAllToolDefinitions(): ToolDefinition[] {
    return [
      ...terminologyTools,
      ...characterTools,
      ...paragraphTools,
      ...webSearchTools,
      ...bookTools,
      ...specialInstructionTools,
      ...memoryTools,
      ...navigationTools,
      ...todoListTools,
      ...askUserTools,
      ...taskStatusTools,
      ...createTranslationTools(),
      ...helpDocsTools,
    ];
  }

  /**
   * 执行一次工具调用。languages 为执行启动时的快照，handler 的自然语言反馈使用同一语言；
   * 必填以避免调用方遗漏时静默回退简中。
   */
  static async handleToolCall(
    toolCall: AIToolCall,
    options: HandleToolCallOptions,
  ): Promise<AIToolCallResult> {
    const functionName = toolCall.function.name;
    if (options.allowedToolNames && !options.allowedToolNames.has(functionName)) {
      console.warn(`[ToolRegistry] ⛔ 拒绝未授权工具调用: ${functionName}`);
      return {
        tool_call_id: toolCall.id,
        role: 'tool',
        name: functionName,
        content: JSON.stringify({
          success: false,
          error_code: 'TOOL_NOT_ALLOWED',
          error: `Tool "${functionName}" is not allowed in the current task.`,
        }),
      };
    }

    const tool = this.getAllToolDefinitions().find(
      (t) => t.definition.function.name === functionName,
    );

    if (!tool) {
      return buildUnknownToolResult(toolCall);
    }

    try {
      return await invokeToolHandler(tool, toolCall, options);
    } catch (error) {
      return buildErrorToolResult(toolCall, error);
    }
  }
}
