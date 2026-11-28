import { beforeEach, describe, expect, it } from 'bun:test';
import './setup';
import type { Novel } from '../models/novel';
import { CoverService } from '../services/cover-service';
import { useSettingsStore } from '../stores/settings';

const book: Novel = {
  id: 'cover-test',
  title: '封面测试',
  author: '作者',
  createdAt: new Date('2026-01-01'),
  lastEdited: new Date('2026-01-01'),
};

describe('CoverService.getCoverUrl', () => {
  beforeEach(() => {
    const settings = useSettingsStore();
    settings.settings.proxyEnabled = true;
    settings.settings.proxyUrl = 'https://cors.rozx.moe/?{url}';
  });

  it('Web 全局代理开启时，HTTP(S) 封面仍使用原始 URL', () => {
    for (const url of [
      'https://images.example.com/cover.jpg?width=200&height=300',
      'http://images.example.com/cover.jpg',
    ]) {
      expect(CoverService.getCoverUrl({ ...book, cover: { url } })).toBe(url);
    }
  });

  it('本地数据封面保持原样', () => {
    const url = 'data:image/png;base64,iVBORw0KGgo=';
    expect(CoverService.getCoverUrl({ ...book, cover: { url } })).toBe(url);
  });

  it('没有封面或 URL 为空时，仍按界面语言生成默认封面', () => {
    for (const cover of [undefined, { url: '' }]) {
      const url = CoverService.getCoverUrl({ ...book, title: '', cover }, 'en-US');
      expect(url).toMatch(/^data:image\/svg\+xml;base64,/);
      expect(atob(url.split(',')[1]!)).toContain('Untitled');
    }
  });

  it('generateDefaultCover 先分行再转义，不截断 &amp; 且不拆断换行边界的 emoji 代理对', () => {
    const entityTitle = '一二三四五六七八九十甲&乙丙丁';
    const entityUrl = CoverService.generateDefaultCover(entityTitle, 'A & B <C>');
    const entitySvg = decodeURIComponent(escape(atob(entityUrl.split(',')[1]!)));
    expect(entitySvg).not.toMatch(/&(?!amp;|lt;|gt;|quot;|#039;)/);
    expect(entitySvg).toContain('&amp;');

    const emojiUrl = CoverService.generateDefaultCover('A&B Story😀');
    expect(emojiUrl).toMatch(/^data:image\/svg\+xml;base64,/);
    const emojiSvg = decodeURIComponent(escape(atob(emojiUrl.split(',')[1]!)));
    expect(emojiSvg).toContain('😀');
    expect(emojiSvg).toContain('&amp;');
  });

  it('getCoverUrl 拒绝危险协议、根目录逃逸、反斜杠 UNC 与路径穿越，放行应用内资源路径', () => {
    for (const badUrl of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      '/etc/passwd',
      '/\\evil\\share\\cover.png',
      './../../secret.png',
      '/icons/../../etc/passwd',
      '/C:/Users/secret.png',
      '/%2e%2e/secret.png',
    ]) {
      const resolved = CoverService.getCoverUrl({ ...book, cover: { url: badUrl } });
      expect(resolved, `should block ${badUrl}`).toMatch(/^data:image\/svg\+xml;base64,/);
      expect(resolved).not.toBe(badUrl);
    }

    expect(CoverService.getCoverUrl({ ...book, cover: { url: './icons/cover.png' } })).toBe(
      './icons/cover.png',
    );
    expect(
      CoverService.getCoverUrl({ ...book, cover: { url: '/assets/default-cover.webp' } }),
    ).toBe('/assets/default-cover.webp');
  });
});
