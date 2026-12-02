import { agentText } from 'src/i18n/translate';
import { toolErrorJson, validToolQuery } from './tool-feedback';
import {
  describeTool,
  stringToolParameter,
  toolDefinition,
} from 'src/services/agent-base/tooling/tool-descriptions';
import {
  fetchWebPage,
  searchWeb,
  type WebPageResult,
  type WebSearchResult,
} from 'src/services/agent-base/app/web-search';
import type { ToolDefinition, ToolContext } from './types';

/**
 * 网络搜索 / 网页读取工具。提供方的选择与回退、地址校验都在基底（agent-base/app/web-search）；
 * 这里只解析参数、上报操作并把结果写成返回给模型的 JSON（失败说明固定简中）。
 */

/** 返回给模型的 JSON：失败时把说明的身份写成句子，外部原始诊断保持原文。 */
function modelJson(result: WebSearchResult | WebPageResult): string {
  if (result.success) return JSON.stringify(result);
  const { error, message } = result.feedback;
  return JSON.stringify({
    success: false,
    error_code: result.error_code,
    error: error ? agentText(`aiWebFeedback.${error.key}`, error.values) : result.detail,
    message: agentText(`aiWebFeedback.${message.key}`, message.values),
  });
}

export const webSearchTools: ToolDefinition[] = [
  {
    definition: toolDefinition('search_web', {
      type: 'object',
      properties: {
        query: stringToolParameter('search_web.parameters.properties.query'),
      },
      required: ['query'],
    }),
    handler: async (args, context: ToolContext) => {
      const { query } = args;
      const { onAction, signal } = context;

      if (!validToolQuery(query, 'WebSearch')) {
        return toolErrorJson('WEB_QUERY_REQUIRED', 'aiWebFeedback.queryRequired');
      }

      const result = await searchWeb(query, signal);

      // 报告操作
      if (onAction) {
        onAction({
          type: 'web_search',
          entity: 'web',
          data: {
            query,
            results: result.success ? result.results : [],
          },
        });
      }

      return modelJson(result);
    },
  },
  {
    definition: toolDefinition('fetch_webpage', {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: describeTool('fetch_webpage.parameters.properties.url'),
        },
      },
      required: ['url'],
    }),
    handler: async (args, context: ToolContext) => {
      const { url } = args;
      const { onAction, signal } = context;

      if (!url || typeof url !== 'string') {
        console.error('[WebPage] ❌ 无效的 URL', {
          url,
          urlType: typeof url,
        });
        return toolErrorJson('WEB_URL_REQUIRED', 'aiWebFeedback.urlRequired');
      }

      const result = await fetchWebPage(url, signal);

      // 报告操作
      if (onAction) {
        const actionData: { url: string; title?: string; success: boolean } = {
          url,
          success: result.success,
        };
        if (result.success && result.title) {
          actionData.title = result.title;
        }
        onAction({
          type: 'web_fetch',
          entity: 'web',
          data: actionData,
        });
      }

      return modelJson(result);
    },
  },
];
