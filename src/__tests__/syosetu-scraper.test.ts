import { describe, it, expect, beforeAll } from 'vitest';
import { SyosetuScraper } from '../services/scraper/scrapers/syosetu-scraper';
import { join } from 'path';
import { readFileSync } from 'node:fs';

const examplePagesDir = join(__dirname, 'examplePages');

class TestSyosetuScraper extends SyosetuScraper {
  private indexPageHtml: string = '';
  private chapterPageHtml: string = '';

  initialize() {
    this.indexPageHtml = readFileSync(join(examplePagesDir, 'syosetu-org-375522.html'), 'utf-8');
    this.chapterPageHtml = readFileSync(
      join(examplePagesDir, 'syosetu-org-375522-chapter-1.html'),
      'utf-8',
    );
  }

  protected override fetchPage(url: string): Promise<string> {
    if (url.includes('/1.html') || url.includes('/2.html')) {
      return Promise.resolve(this.chapterPageHtml);
    }
    return Promise.resolve(this.indexPageHtml);
  }
}

describe('SyosetuScraper', () => {
  const scraper = new TestSyosetuScraper();
  const idxUrl = 'https://syosetu.org/novel/375522/';

  beforeAll(() => {
    scraper.initialize();
  });

  it('validates URL patterns', () => {
    expect(scraper.isValidUrl(idxUrl)).toBe(true);
    expect(scraper.isValidUrl('https://syosetu.org/novel/abc/')).toBe(false);
  });

  it('parses volumes and chapters from table in real HTML', async () => {
    const res = await scraper.fetchNovel(idxUrl);
    expect(res.success).toBe(true);
    if (!res.success) return;
    const novel = res.novel;
    expect(novel?.title).toBe('異世界転生周回プレイもの - ハーメルン');
    expect(novel?.volumes?.length).toBe(3);
    const v = novel?.volumes?.[0];
    expect(typeof v?.title === 'string' ? v.title : v?.title.original).toBe('転生前');
    expect(v?.chapters?.length).toBe(1);
  });

  it('fetches chapter content', async () => {
    const chapterUrl = 'https://syosetu.org/novel/375522/1.html';
    const content = await scraper.fetchChapterContent(chapterUrl);
    expect(content.length).toBe(3868);
    expect(
      content.startsWith(
        '　俺はどうやら死んだらしい、らしいというのは自分が未だに死んだ実感を得られていないからだ。\n　そして',
      ),
    ).toBe(true);
  });

  it('extracts novel description from second .ss div', async () => {
    const res = await scraper.fetchNovel(idxUrl);
    expect(res.success).toBe(true);
    if (!res.success) return;
    const novel = res.novel;
    expect(novel?.description).toBeDefined();
    expect(novel?.description).toBeTruthy();
    // 验证描述包含预期内容
    expect(novel?.description).toContain('主人公「なぜ俺が選ばれたんですか？」');
    expect(novel?.description).toContain('女神様「貴方には素養があります');
    expect(novel?.description).toContain('貴方がどんなゲームも100％達成トロコンしないと納得できず');
    expect(novel?.description).toContain('主人公「なるほど！」');
    expect(novel?.description).toContain('▼ファンアート頂きました。');
    expect(novel?.description).toContain('ラノベ扉絵風');
    expect(novel?.description).toContain('流星ちゃんデザイン');
    // 验证描述应该包含换行符（因为原HTML中有<br>标签）
    expect(novel?.description).toContain('\n');
    // 验证描述长度应该足够长（完整描述应该超过100个字符）
    expect(novel?.description?.length).toBeGreaterThan(100);
  });

  it('extracts tags from alert_color links', async () => {
    const res = await scraper.fetchNovel(idxUrl);
    expect(res.success).toBe(true);
    if (!res.success) return;
    const novel = res.novel;
    expect(novel?.tags).toBeDefined();
    expect(novel?.tags?.length).toBeGreaterThan(0);
    // 验证标签列表包含预期的标签
    expect(novel?.tags).toContain('R-15');
    expect(novel?.tags).toContain('神様転生');
    expect(novel?.tags).toContain('残酷な描写');
  });
});

describe('SyosetuScraper 新版目录（section.episode-list）', () => {
  const html = readFileSync(join(examplePagesDir, 'firecrawl/syosetu-org-375522.html'), 'utf-8');
  const idxUrl = 'https://syosetu.org/novel/375522/';

  it('解析全部话与卷标题', () => {
    const scraper = new SyosetuScraper();
    const { info } = scraper.parseNovelSnapshot(html, idxUrl);
    expect(info.chapters).toHaveLength(36);
    expect(info.chapters[0]).toMatchObject({
      title: '転生',
      url: 'https://syosetu.org/novel/375522/1.html',
    });
    expect(info.chapters[35]?.url).toBe('https://syosetu.org/novel/375522/36.html');
    expect(info.volumes?.map((v) => v.title)).toEqual(['転生前', '1周目', '2周目', '3周目']);
    expect(info.volumes?.[0]?.startIndex).toBe(0);
    expect(info.volumes?.[1]?.startIndex).toBe(1);
  });

  it('发布时间作为 date，改稿时间作为 lastUpdated（均可被日期解析）', () => {
    const scraper = new SyosetuScraper();
    const { info } = scraper.parseNovelSnapshot(html, idxUrl);
    expect(info.chapters[0]?.date).toBe('2025年05月16日 08:13');
    expect(info.chapters[0]?.lastUpdated).toBe('2026年08月06日 23:41');
  });

  it('fetchNovel 通过新版目录构建卷与章节', async () => {
    class NewLayoutScraper extends SyosetuScraper {
      protected override fetchPage(): Promise<string> {
        return Promise.resolve(html);
      }
    }
    const res = await new NewLayoutScraper().fetchNovel(idxUrl);
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.novel?.volumes?.length).toBe(4);
    const total = res.novel?.volumes?.reduce((n, v) => n + (v.chapters?.length ?? 0), 0);
    expect(total).toBe(36);
  });

  it('过滤跨站与内网章节链接', () => {
    const scraper = new SyosetuScraper();
    const safeHtml = `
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
    const page = scraper.parseNovelSnapshot(safeHtml, 'https://syosetu.org/novel/12345/');
    expect(page.info.chapters.map((c) => c.url)).toEqual([
      'https://syosetu.org/novel/12345/1.html',
    ]);
  });
});
