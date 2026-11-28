import type { AIToolCall, ChatMessage } from 'src/services/ai/types/ai-service';
import { isTranslationRelatedTask } from '../task-types';
import { TOOL_CALL_LIMITS } from '../productivity-monitor';
import { createStatusUpdateHandler } from './handlers/status-update-handler';
import { createTranslationBatchHandler } from './handlers/translation-batch-handler';
import { createDefaultToolHandler } from './handlers/default-tool-handler';
import type { ToolExecutionResult, ToolHandler, ToolHandlerContext } from './types';

export type { ToolExecutionResult, ToolHandler, ToolHandlerContext } from './types';

/**
 * 写入类工具名称集合
 * 在翻译相关任务的特定状态下限制使用（仅 planning 和 review 阶段允许）
 */
const DATA_WRITE_TOOL_NAMES = new Set([
  'create_term',
  'update_term',
  'delete_term',
  'create_character',
  'update_character',
  'delete_character',
  'create_memory',
  'update_memory',
  'delete_memory',
]);

interface DispatcherConstructorOptions {
  context: ToolHandlerContext;
  allowedToolNames: Set<string>;
  toolCallCounts: Map<string, number>;
  productiveTools: Set<string>;
}

export class ToolDispatcher {
  private readonly handlers: ToolHandler[];

  constructor(private readonly options: DispatcherConstructorOptions) {
    this.handlers = [
      createStatusUpdateHandler(),
      createTranslationBatchHandler(),
      createDefaultToolHandler(),
    ];
  }

  public async dispatchToolCalls(
    toolCalls: AIToolCall[],
    assistantText: string,
  ): Promise<{
    toolMessages: ChatMessage[];
    pendingUserMessages: ChatMessage[];
    hasProductiveTool: boolean;
  }> {
    const toolMessages: ChatMessage[] = [];
    const pendingUserMessages: ChatMessage[] = [];
    let hasProductiveTool = false;

    for (const toolCall of toolCalls) {
      if (this.options.context.config?.aiServiceConfig?.signal?.aborted) {
        break;
      }
      const maybeResult = await this.dispatchSingleTool(toolCall, assistantText);
      if (!maybeResult) {
        continue;
      }

      if (maybeResult.toolMessage) {
        toolMessages.push(maybeResult.toolMessage);
      }
      if (maybeResult.pendingUserMessage) {
        pendingUserMessages.push(maybeResult.pendingUserMessage);
      }
      hasProductiveTool = hasProductiveTool || !!maybeResult.hasProductiveTool;
    }

    return { toolMessages, pendingUserMessages, hasProductiveTool };
  }

  private async dispatchSingleTool(
    toolCall: AIToolCall,
    assistantText: string,
  ): Promise<ToolExecutionResult | undefined> {
    const toolName = toolCall.function.name;

    if (!this.options.allowedToolNames.has(toolName)) {
      return {
        toolMessage: {
          role: 'tool',
          content: this.options.context.promptPolicy.getUnauthorizedToolPrompt(
            this.options.context.taskType,
            toolName,
          ),
          tool_call_id: toolCall.id,
          name: toolName,
        },
      };
    }

    if (!this.isToolAllowedByStatus(toolCall)) {
      return {
        toolMessage: {
          role: 'tool',
          content: this.options.context.promptPolicy.getStatusRestrictedToolPrompt(
            toolName,
            this.options.context.getCurrentStatus(),
            this.options.context.taskType,
          ),
          tool_call_id: toolCall.id,
          name: toolName,
        },
      };
    }

    const limit = TOOL_CALL_LIMITS[toolName] ?? TOOL_CALL_LIMITS.default;
    const currentCount = this.options.toolCallCounts.get(toolName) || 0;
    if (typeof limit === 'number' && limit !== Infinity && currentCount >= limit) {
      return {
        toolMessage: {
          role: 'tool',
          content: this.options.context.promptPolicy.getToolLimitReachedPrompt(toolName, limit),
          tool_call_id: toolCall.id,
          name: toolName,
        },
      };
    }

    this.options.toolCallCounts.set(toolName, currentCount + 1);

    const toolResult = await this.options.context.executeToolCall(toolCall, toolName);
    const handler = this.handlers.find((item) => item.canHandle(toolName));

    // Safety fallback: currently unreachable because createDefaultToolHandler
    // has canHandle: () => true, but kept as a defensive measure.
    if (!handler) {
      return {
        toolMessage: {
          role: 'tool',
          content: toolResult.content,
          tool_call_id: toolCall.id,
          name: toolName,
        },
        hasProductiveTool: this.options.productiveTools.has(toolName),
      };
    }

    const handled = await handler.execute(
      toolCall,
      toolResult,
      assistantText,
      this.options.context,
    );
    return {
      ...handled,
      hasProductiveTool: !!handled.hasProductiveTool || this.options.productiveTools.has(toolName),
    };
  }

  /**
   * 检查写入工具在当前状态下是否被允许。
   * 翻译相关任务仅在 planning（规划兼数据维护）和 review（补充修正）阶段允许写入工具，
   * working 阶段不允许（应专注翻译输出）。
   * preparing 已并入 planning，仍放行以兼容旧持久化任务恢复到该状态的场景。
   */
  private isToolAllowedByStatus(toolCall: AIToolCall): boolean {
    const toolName = toolCall.function.name;
    const taskType = this.options.context.taskType;

    if (!isTranslationRelatedTask(taskType)) {
      return true;
    }

    if (!DATA_WRITE_TOOL_NAMES.has(toolName)) {
      return true;
    }

    const currentStatus = this.options.context.getCurrentStatus();

    if (
      currentStatus === 'planning' ||
      currentStatus === 'preparing' ||
      currentStatus === 'review'
    ) {
      return true;
    }

    if (currentStatus === 'working') {
      this.options.context.incrementWorkingRejectedWriteCount();
    }

    return false;
  }
}
