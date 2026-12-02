import { withBuiltinGuidance } from './shared-descriptions';
import { getUiLocale } from 'src/services/agent-base/app/app-context';
import { listHelpDocs, readHelpDoc } from 'src/services/agent-base/app/help-docs';
import { searchHelpDocs } from 'src/services/agent-base/app/help-search';
import type { HelpDocument } from 'src/models/help';
import { agentMcpError, type AgentMcpToolSpec } from '../types';
import { sharedParameter } from './helpers';
import { readTrimmedString } from 'src/services/agent-base/tooling/tool-args';

function summarizeDoc(doc: HelpDocument) {
  return {
    id: doc.id,
    title: doc.title,
    category: doc.category,
    description: doc.description,
  };
}

export const agentMcpHelpTools: AgentMcpToolSpec[] = [
  {
    name: 'search_help_docs',
    description: withBuiltinGuidance(
      'search_help_docs',
      "Search the built-in Tsukuyomi user guide (in the user's UI language) by title, description and content; omit query to list every guide. Use this, then get_help_doc, whenever the user asks how to do something in Tsukuyomi instead of answering from memory.",
    ),
    category: 'context',
    permission: 'read_only',
    readOnlyHint: true,
    requiresBookStore: false,
    inputSchema: {
      type: 'object',
      properties: {
        // 站内必须给 query；外部不给时列出全部文档
        query: sharedParameter('search_help_docs.query', {
          note: 'Case-insensitive. Omit to list all guides.',
        }),
        fuzzy: sharedParameter('search_help_docs.fuzzy', {
          note: 'About one differing character per 4 characters of query is tolerated; queries shorter than 4 characters still need an exact match.',
        }),
      },
    },
    execute: async (args) => {
      const locale = getUiLocale();
      const query = readTrimmedString(args.query);
      if (!query) {
        const docs = await listHelpDocs(locale);
        return { locale, query: '', total: docs.length, docs: docs.map(summarizeDoc) };
      }
      // 搜索本身与站内工具共用 agent-base/app/help-search
      const hits = await searchHelpDocs(locale, query, { fuzzy: args.fuzzy === true });
      return {
        locale,
        query,
        total: hits.length,
        docs: hits.map(({ doc, snippet }) => ({
          ...summarizeDoc(doc),
          ...(snippet !== undefined ? { snippet } : {}),
        })),
      };
    },
  },
  {
    name: 'get_help_doc',
    description: withBuiltinGuidance(
      'get_help_doc',
      "Read one built-in Tsukuyomi user guide in full (Markdown, in the user's UI language). Get doc_id from search_help_docs.",
    ),
    category: 'context',
    permission: 'read_only',
    readOnlyHint: true,
    requiresBookStore: false,
    inputSchema: {
      type: 'object',
      properties: {
        doc_id: sharedParameter('get_help_doc.doc_id', {
          note: 'Returned by search_help_docs.',
        }),
      },
      required: ['doc_id'],
    },
    execute: async (args) => {
      const docId = readTrimmedString(args.doc_id);
      if (!docId) return agentMcpError('INVALID_ARGS', 'doc_id is required.');
      const locale = getUiLocale();
      const content = await readHelpDoc(docId, locale);
      if (!content) {
        return agentMcpError(
          'HELP_DOC_NOT_FOUND',
          `Help document not found: ${docId}. Call search_help_docs to list available guides.`,
        );
      }
      return {
        locale,
        ...summarizeDoc(content.doc),
        sections: content.headings.map((heading) => heading.text),
        content: content.markdown,
      };
    },
  },
];
