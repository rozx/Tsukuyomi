import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HelpContent, HelpDocument } from 'src/models/help';
import {
  listHelpDocs,
  readHelpDoc,
  resolveHelpDocTarget,
} from 'src/services/agent-base/app/help-docs';
import { HelpService } from 'src/services/help-service';
import { LocalizedError } from 'src/utils/localized-error';

/**
 * 帮助文档的列出、读取与定位只在基底写一次：站内的 list_help_docs / get_help_doc /
 * navigate_to_help_doc 与外部 Agent 的 search_help_docs / get_help_doc 共用。
 */

const DOCS: HelpDocument[] = [
  {
    id: 'import-guide',
    title: '导入小说',
    file: 'import-guide.md',
    path: 'help/zh-CN',
    category: '使用指南',
    description: '从网址或本地文件导入小说。',
    categoryId: 'guides',
    sectionAliases: { 旧锚点: 'from-url' },
  },
  {
    id: 'v1.0.0',
    title: 'v1.0.0 更新日志',
    file: 'v1.0.0.md',
    path: 'releaseNotes',
    category: '更新日志',
    description: '首个版本。',
    categoryId: 'release-notes',
  },
];

function mockHelp() {
  const indexSpy = vi.spyOn(HelpService, 'getIndex').mockResolvedValue(DOCS);
  const docSpy = vi.spyOn(HelpService, 'getDocument').mockImplementation((id, locale) => {
    const doc = DOCS.find((entry) => entry.id === id);
    if (!doc) {
      return Promise.reject(
        new LocalizedError('HELP_DOCUMENT_NOT_FOUND', 'helpFeedback.notFound', { id }, locale),
      );
    }
    const content: HelpContent = {
      doc,
      markdown: '# 导入小说\n\n## 从网址导入\n',
      headings: [{ id: 'from-url', text: '从网址导入', level: 2 }],
    };
    return Promise.resolve(content);
  });
  return { indexSpy, docSpy };
}

describe('基底 · 帮助文档', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('列出：默认只有使用文档，要求时带上更新日志；按给定的语言读取', async () => {
    const { indexSpy } = mockHelp();
    expect((await listHelpDocs('en-US')).map((doc) => doc.id)).toEqual(['import-guide']);
    expect(indexSpy).toHaveBeenCalledWith('en-US');
    expect(
      (await listHelpDocs('zh-CN', { includeReleaseNotes: true })).map((doc) => doc.id),
    ).toEqual(['import-guide', 'v1.0.0']);
  });

  it('读取：返回文档、正文与各节标题；没有这篇文档时为 null', async () => {
    const { docSpy } = mockHelp();
    const content = await readHelpDoc('import-guide', 'zh-TW');
    expect(docSpy).toHaveBeenCalledWith('import-guide', 'zh-TW');
    expect(content?.doc.id).toBe('import-guide');
    expect(content?.markdown).toContain('从网址导入');
    expect(content?.headings).toEqual([{ id: 'from-url', text: '从网址导入', level: 2 }]);
    expect(await readHelpDoc('missing', 'zh-CN')).toBeNull();
  });

  it('读取：找不到以外的失败照常抛出', async () => {
    mockHelp().docSpy.mockRejectedValue(
      new LocalizedError('HELP_DOCUMENT_LOAD_FAILED', 'helpFeedback.documentFailed', {
        title: '导入小说',
        detail: 'network',
      }),
    );
    await expect(readHelpDoc('import-guide', 'zh-CN')).rejects.toMatchObject({
      code: 'HELP_DOCUMENT_LOAD_FAILED',
    });
  });

  it('定位：只查目录不读正文；节的旧锚点换成现在的，没有别名的原样保留', async () => {
    const { docSpy } = mockHelp();
    expect(await resolveHelpDocTarget('import-guide', undefined, 'zh-CN')).toEqual({
      doc: DOCS[0],
    });
    expect(await resolveHelpDocTarget('import-guide', '旧锚点', 'zh-CN')).toEqual({
      doc: DOCS[0],
      section: 'from-url',
    });
    expect(await resolveHelpDocTarget('import-guide', 'other', 'zh-CN')).toEqual({
      doc: DOCS[0],
      section: 'other',
    });
    // 更新日志也可以打开
    expect((await resolveHelpDocTarget('v1.0.0', '', 'zh-CN'))?.doc.id).toBe('v1.0.0');
    expect(await resolveHelpDocTarget('missing', undefined, 'zh-CN')).toBeNull();
    expect(docSpy).not.toHaveBeenCalled();
  });
});
