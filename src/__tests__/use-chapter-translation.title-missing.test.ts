import { afterEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { TranslationService } from '../services/ai';
import { useBooksStore } from '../stores/books';
import { LocalizedError } from '../utils/localized-error';
import { chapterTranslationFixture, translationChapter } from './chapter-translation-fixture';

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
});

describe('useChapterTranslation - 回写标题译文时章节已经不在', () => {
  it('抛出带业务代码的本地化错误，提示里不出现裸的错误代码', async () => {
    const chapter = translationChapter('chapter-a', '11111111');
    const fixture = await chapterTranslationFixture([chapter]);
    dispose = fixture.dispose;
    const { service } = fixture.mount(chapter);

    let failure: unknown;
    vi.spyOn(TranslationService, 'translate').mockImplementation(
      async (_paragraphs, _model, options) => {
        // 翻译进行中，这一章被删掉了
        await useBooksStore().updateBook('fixture-book', {
          volumes: [{ id: 'fixture-volume', title: '', chapters: [] }],
        });
        try {
          await options?.onTitleTranslation?.('Title');
        } catch (error) {
          failure = error;
        }
        return { text: '', actions: [] };
      },
    );
    await service.retranslateParagraph('11111111');

    expect(failure).toBeInstanceOf(LocalizedError);
    expect((failure as LocalizedError).code).toBe('CHAPTER_MISSING');
    expect((failure as LocalizedError).messageFor('zh-CN')).toBe('这一章已经不存在');
  });
});
