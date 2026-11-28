import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  InvalidSearchPatternError,
  validateSafeRegexPattern,
} from '../services/library-query/paragraph-scan';
import { validateImportToolArguments } from '../services/import/import-tool-arguments';
import { validateImportMetadata } from '../services/import/import-metadata-validation';
import { NcodeSyosetuScraper } from '../services/scraper/scrapers/ncode-syosetu-scraper';
import { SyosetuScraper } from '../services/scraper/scrapers/syosetu-scraper';
import { KakuyomuScraper } from '../services/scraper/scrapers/kakuyomu-scraper';
import { parseCatalog } from '../services/book-sync/replay';
import { ImageUploadService } from '../services/image-upload-service';
import { isAllowedProxyHostname } from '../../vite-plugins/dynamic-ai-proxy';
import { useBooksStore } from '../stores/books';
import { paragraphTools } from '../services/ai/tools/paragraph-tools';
import { captureExecutionLanguages } from '../services/ai/tasks/utils/execution-languages';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('P2 安全加固回归测试', () => {
  describe('ReDoS 正则安全检查与段落工具', () => {
    it.each([
      '(a|a)+$',
      '(\\w|\\d)+$',
      '([a-z]?)+$',
      '(a?){25}a{25}',
      '(a+)+$',
      '.*.*.*.*.*!',
      'a'.repeat(301),
    ])('拒绝高回溯风险正则：%s', (pattern) => {
      expect(() => validateSafeRegexPattern(pattern)).toThrow(InvalidSearchPatternError);
    });

    it.each(['^第[0-9]+話', 'アリス|ボブ', '「[^」]+」', 'さん?', '(?:魔導|魔法)師'])(
      '放行安全常规正则：%s',
      (pattern) => {
        expect(() => validateSafeRegexPattern(pattern)).not.toThrow();
      },
    );

    it('search_paragraphs_by_regex 拒绝危险回溯正则，且 find_paragraph_by_keywords 空卷返回 paragraphs/count', async () => {
      const books = useBooksStore();
      await books.loadBooks();
      await books.addBook({
        id: 'empty-vol-book',
        title: '空书',
        createdAt: new Date(0),
        lastEdited: new Date(0),
      });

      const regexTool = paragraphTools.find(
        (t) => t.definition.function.name === 'search_paragraphs_by_regex',
      )!;
      const regexRes = JSON.parse(
        await regexTool.handler(
          { regex_pattern: '(a|a)+$' },
          { bookId: 'empty-vol-book', languages: captureExecutionLanguages('zh-CN') },
        ),
      ) as { success: boolean; error_code?: string };
      expect(regexRes.success).toBe(false);
      expect(regexRes.error_code).toBe('PARAGRAPH_REGEX_INVALID');

      const kwTool = paragraphTools.find(
        (t) => t.definition.function.name === 'find_paragraph_by_keywords',
      )!;
      const kwRes = JSON.parse(
        await kwTool.handler(
          { translation_keywords: ['月'] },
          { bookId: 'empty-vol-book', languages: captureExecutionLanguages('zh-CN') },
        ),
      ) as Record<string, unknown>;
      expect(kwRes.success).toBe(true);
      expect(kwRes.paragraphs).toEqual([]);
      expect(kwRes.count).toBe(0);
      expect(kwRes.replaced_count).toBeUndefined();
    });
  });

  describe('导入校验：原型键、SVG 封面与内网封面', () => {
    it('validateImportToolArguments 拒绝 constructor / toString 等原型链键名', () => {
      const schema = {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      };
      expect(() =>
        validateImportToolArguments(schema, { name: 'ok', constructor: 'evil' }),
      ).toThrow();
      expect(() => validateImportToolArguments(schema, { name: 'ok', toString: 'evil' })).toThrow();
      expect(() => validateImportToolArguments(schema, { name: 'ok' })).not.toThrow();
    });

    it('validateImportMetadata 拒绝 SVG 封面资源和内网封面 URL，放行常见位图', () => {
      const draft = {
        metadata: {},
        novelScope: { candidates: [] },
      } as never;
      const source = { id: 's1', inputResourceId: 'r1' } as never;
      const svgResource = {
        id: 'r1',
        sourceId: 's1',
        kind: 'input',
        blob: new Blob(['<svg onload="alert(1)"/>'], { type: 'image/svg+xml' }),
      } as never;
      expect(() =>
        validateImportMetadata(draft, 'cover', 'cover.svg', 'user', source, svgResource),
      ).toThrow();

      const pngResource = {
        id: 'r1',
        sourceId: 's1',
        kind: 'input',
        blob: new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }),
      } as never;
      expect(
        validateImportMetadata(draft, 'cover', 'cover.png', 'user', source, pngResource).value
          .value,
      ).toBe('resource:r1');

      expect(() =>
        validateImportMetadata(draft, 'cover', 'http://127.0.0.1:8080/cover.png', 'user'),
      ).toThrow();
      expect(
        validateImportMetadata(draft, 'cover', 'https://cdn.example.com/cover.jpg', 'user').value
          .value,
      ).toBe('https://cdn.example.com/cover.jpg');
    });
  });

  describe('爬虫与通用配方同源/公网 URL 过滤', () => {
    it('NcodeSyosetuScraper 过滤跨站、内网与脚本协议章节链接', () => {
      const scraper = new NcodeSyosetuScraper();
      const html = `
        <html><body>
          <div class="l-container"><main><article>
            <h1 class="p-novel__title">测试小说</h1>
            <div class="p-eplist">
              <div class="p-eplist__sublist"><a class="p-eplist__subtitle" href="/n1234ab/1/">正常第一话</a></div>
              <div class="p-eplist__sublist"><a class="p-eplist__subtitle" href="https://evil.example/n1234ab/2/">跨站链接</a></div>
              <div class="p-eplist__sublist"><a class="p-eplist__subtitle" href="http://127.0.0.1/n1234ab/3/">内网链接</a></div>
              <div class="p-eplist__sublist"><a class="p-eplist__subtitle" href="javascript:alert(1)">脚本链接</a></div>
            </div>
          </article></main></div>
        </body></html>`;
      const page = scraper.parseNovelSnapshot(html, 'https://ncode.syosetu.com/n1234ab/');
      expect(page.info.chapters.map((c) => c.url)).toEqual([
        'https://ncode.syosetu.com/n1234ab/1/',
      ]);
    });

    it('SyosetuScraper 过滤跨站与内网章节链接', () => {
      const scraper = new SyosetuScraper();
      const html = `
        <html><body>
          <span itemprop="name">测试书</span>
          <section class="episode-list">
            <ul>
              <li class="episode-list__item"><a class="episode-list__link" href="./1.html">第一话</a></li>
              <li class="episode-list__item"><a class="episode-list__link" href="https://evil.example/2.html">外域</a></li>
              <li class="episode-list__item"><a class="episode-list__link" href="http://127.0.0.1/3.html">内网</a></li>
            </ul>
          </section>
        </body></html>`;
      const page = scraper.parseNovelSnapshot(html, 'https://syosetu.org/novel/12345/');
      expect(page.info.chapters.map((c) => c.url)).toEqual([
        'https://syosetu.org/novel/12345/1.html',
      ]);
    });

    it('KakuyomuScraper 校验数字 ID 并忽略不安全 ogImageUrl', () => {
      const scraper = new KakuyomuScraper();
      const nextData = {
        query: { workId: '117735405488' },
        props: {
          pageProps: {
            __APOLLO_STATE__: {
              'Work:117735405488': {
                title: '测试书',
                ogImageUrl: 'http://127.0.0.1/evil.png',
                tableOfContentsV2: [{ __ref: 'Toc:1' }],
              },
              'Toc:1': {
                episodeUnions: [{ __ref: 'Ep:good' }, { __ref: 'Ep:bad' }],
              },
              'Ep:good': { id: '998877', title: '正常话' },
              'Ep:bad': { id: '../../admin', title: '恶意话' },
            },
          },
        },
      };
      const html = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;
      const page = scraper.parseNovelSnapshot(html, 'https://kakuyomu.jp/works/117735405488');
      expect(page.info.cover).toBeUndefined();
      expect(page.info.chapters.map((c) => c.url)).toEqual([
        'https://kakuyomu.jp/works/117735405488/episodes/998877',
      ]);
    });

    it('BookSyncReplay 非内置配方过滤跨站与内网章节/翻页链接', async () => {
      const html = `
        <html><head><title>示例小说</title></head><body>
          <main>
            <a href="/ch/1">第1话</a>
            <a href="https://evil.example/ch/2">第2话</a>
            <a href="http://127.0.0.1/ch/3">第3话</a>
            <a rel="next" href="https://evil.example/page/2">下一页</a>
          </main>
        </body></html>`;
      const parsed = await parseCatalog(
        html,
        'https://novel.example.com/book/1/',
        {
          version: 1,
          catalogUrls: ['https://novel.example.com/book/1/'],
          engine: {
            kind: 'html',
            followNext: true,
            catalogSelector: 'main',
            content: {},
          },
          verifiedChapterCount: 1,
          recordedAt: 0,
        },
        {} as never,
      );
      expect(parsed.catalog.entries.map((e) => e.url)).toEqual(['https://novel.example.com/ch/1']);
      expect(parsed.nextUrls).toEqual([]);
    });
  });

  describe('ImageUploadService 与 Vite Dev Proxy 目标校验', () => {
    it('ImageUploadService 拒绝不安全返回 URL 与内网 deleteUrl', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: { url: 'javascript:alert(1)', delete_url: 'http://127.0.0.1/del' },
          }),
          { status: 200 },
        ),
      );
      const file = new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' });
      await expect(ImageUploadService.uploadImage(file)).rejects.toThrow();

      const deleteFetch = vi.spyOn(globalThis, 'fetch');
      deleteFetch.mockClear();
      await expect(ImageUploadService.deleteImage('http://127.0.0.1:8080/del')).rejects.toThrow();
      expect(deleteFetch).not.toHaveBeenCalled();
    });

    it('dynamicAIProxy 拒绝本机与私网 hostname', () => {
      expect(isAllowedProxyHostname('api.openai.com')).toBe(true);
      expect(isAllowedProxyHostname('127.0.0.1')).toBe(false);
      expect(isAllowedProxyHostname('localhost')).toBe(false);
      expect(isAllowedProxyHostname('169.254.169.254')).toBe(false);
      expect(isAllowedProxyHostname('10.0.0.1')).toBe(false);
      expect(isAllowedProxyHostname('100.64.0.1')).toBe(false);
    });
  });
});
