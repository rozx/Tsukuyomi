import { getDB } from 'src/utils/indexed-db';
import type { Paragraph, Novel } from 'src/models/novel';
import {
  loadChapterContent as loaderLoadChapterContent,
  loadChapterContentsBatch as loaderLoadChapterContentsBatch,
  readChapterContentsUncached,
  getExistingChapterContentIds as loaderGetExistingChapterContentIds,
  peekCacheEntry,
  setCacheEntry,
  deleteCacheEntry,
  clearCache as loaderClearCache,
} from 'src/utils/chapter-content-loader';

import { LibraryPersistence } from './library-persistence';
import { maintainLibraryChanges } from './chapter-content-maintenance';

const BULK_CACHE_FILL_MAX_CHAPTERS = 20;

/**
 * 章节内容服务类
 * 负责章节内容的独立存储和懒加载。
 *
 * 只读 + 缓存逻辑已下沉到叶子模块 `utils/chapter-content-loader`，
 * 本类只保留写路径（save / delete / 批处理）与依赖这些写操作触发的
 * 副作用编排（embedding 防抖、全文索引失效等）。缓存由 loader 模块独占
 * 管理，本类通过 `setCacheEntry` / `deleteCacheEntry` 等 API 保持一致。
 *
 * 叶子化的目的：让只读消费者（chapter-embedding-service / full-text-index-service /
 * novel-utils 等）可以直接 import loader 模块，不再 import 本服务，从而切断
 * 循环依赖。
 */
export class ChapterContentService {
  /**
   * 保存章节内容到独立存储
   * @param chapterId 章节 ID
   * @param content 章节内容（段落数组）
   * @param options 保存选项
   * @param options.bookId 所属书籍 ID（必填，用于让全文索引定向失效；
   *   由调用方显式传入以避免 chapter-content-service 反向 lookup books
   *   形成循环依赖）
   * @param options.skipIfUnchanged 如果内容未修改则跳过保存，默认为 false
   */
  static async saveChapterContent(
    chapterId: string,
    content: Paragraph[],
    options: { bookId: string; skipIfUnchanged?: boolean },
  ): Promise<boolean> {
    const changed = await LibraryPersistence.saveChapter(
      await getDB(),
      options.bookId,
      chapterId,
      content,
    );
    // 只有持久化成功后才更新缓存。实际比较始终以数据库为准。
    setCacheEntry(chapterId, content);
    if (changed) await maintainLibraryChanges(new Map([[options.bookId, [chapterId]]]));
    return changed || options.skipIfUnchanged !== true;
  }

  /**
   * 批量保存同一本书的多个章节正文（单事务写入 + 单次派生维护，避免大书库同步/导出补齐时的事务与索引重建风暴）。
   * 超过 20 章时仅刷新原本已在热缓存中的章节，不冲刷正在阅读的 LRU 缓存。
   */
  static async bulkSaveChapterContent(
    bookId: string,
    chapters: ReadonlyArray<{ chapterId: string; content: Paragraph[] }>,
  ): Promise<string[]> {
    if (chapters.length === 0) return [];
    const changedIds = await LibraryPersistence.saveChaptersBatch(await getDB(), bookId, chapters);
    const fillAll = chapters.length <= BULK_CACHE_FILL_MAX_CHAPTERS;
    for (const { chapterId, content } of chapters) {
      if (fillAll || peekCacheEntry(chapterId) !== undefined) {
        setCacheEntry(chapterId, content);
      }
    }
    if (changedIds.length > 0) {
      await maintainLibraryChanges(new Map([[bookId, changedIds]]));
    }
    return changedIds;
  }

  /**
   * 单事务检查指定（或全部）章节在独立存储中是否存在正文（零 JSON 反序列化、不污染 LRU 缓存）。
   */
  static async getExistingChapterContentIds(chapterIds?: readonly string[]): Promise<Set<string>> {
    return loaderGetExistingChapterContentIds(chapterIds);
  }

  /**
   * 加载章节内容（带缓存）。代理给 loader 叶子模块。
   */
  static async loadChapterContent(chapterId: string): Promise<Paragraph[] | undefined> {
    return loaderLoadChapterContent(chapterId);
  }

  /**
   * 批量加载章节内容（优化性能，使用单个事务）。代理给 loader 叶子模块。
   */
  static async loadChapterContentsBatch(
    chapterIds: string[],
  ): Promise<Map<string, Paragraph[] | undefined>> {
    return loaderLoadChapterContentsBatch(chapterIds);
  }

  /**
   * 清除指定章节的缓存
   * @param chapterId 章节 ID
   */
  static clearCache(chapterId: string): void {
    deleteCacheEntry(chapterId);
  }

  /**
   * 清除所有缓存
   */
  static clearAllCache(): void {
    loaderClearCache();
  }

  /**
   * 删除章节内容
   * @param chapterId 章节 ID
   * @param options.bookId 所属书籍 ID（必填，用于全文索引失效；由调用
   *   方显式传入以避免循环依赖）
   */
  static async deleteChapterContent(chapterId: string, options: { bookId: string }): Promise<void> {
    await this.bulkDeleteChapterContent([chapterId], options);
  }

  /**
   * 批量删除章节内容
   * @param chapterIds 章节 ID 数组
   * @param options.bookId 所属书籍 ID（必填，用于全文索引失效）
   */
  static async bulkDeleteChapterContent(
    chapterIds: string[],
    options: { bookId: string },
  ): Promise<void> {
    await LibraryPersistence.deleteChapters(await getDB(), options.bookId, chapterIds);
    await maintainLibraryChanges(new Map([[options.bookId, chapterIds]]));
  }

  /**
   * 清空所有章节内容
   */
  static async clearAllChapterContent(): Promise<void> {
    const changes = await LibraryPersistence.clear(await getDB(), false);
    loaderClearCache();
    await maintainLibraryChanges(changes);
  }

  /**
   * 检查章节内容是否已在独立存储中
   * @param chapterId 章节 ID
   * @returns 是否存在
   */
  static async hasChapterContent(chapterId: string): Promise<boolean> {
    try {
      const content = await ChapterContentService.loadChapterContent(chapterId);
      return content !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * 为小说加载所有章节内容（用于同步等场景）
   * @param novel 小说对象
   * @returns 包含所有章节内容的小说对象
   */
  static async loadAllChapterContentsForNovel(novel: Novel): Promise<Novel> {
    return (await ChapterContentService.loadAllChapterContentsForNovels([novel]))[0]!;
  }

  /**
   * 为多个小说加载所有章节内容（用于同步等场景）
   * @param novels 小说数组
   * @returns 包含所有章节内容的小说数组
   */
  static async loadAllChapterContentsForNovels(novels: Novel[]): Promise<Novel[]> {
    const missingIds = new Set<string>();
    for (const novel of novels) {
      for (const volume of novel.volumes ?? []) {
        for (const chapter of volume.chapters ?? []) {
          if (chapter.content === undefined) missingIds.add(chapter.id);
        }
      }
    }
    // 单事务读出且不写入章节缓存：整本内容用完即弃，不该挤掉正在阅读的章节。
    // 已内联的正文保持原样。
    const contents = await readChapterContentsUncached([...missingIds]);
    return novels.map((novel) => {
      if (!novel.volumes) return novel;
      return {
        ...novel,
        volumes: novel.volumes.map((volume) => {
          if (!volume.chapters) return volume;
          return {
            ...volume,
            chapters: volume.chapters.map((chapter) =>
              chapter.content !== undefined
                ? chapter
                : { ...chapter, content: contents.get(chapter.id) ?? [], contentLoaded: true },
            ),
          };
        }),
      };
    });
  }

  /**
   * 加载书籍的所有章节内容（如果需要）
   * 直接修改传入的 novel 对象，将未加载的章节内容从 IndexedDB 加载到内存中
   * @param novel 小说对象（会被直接修改）
   */
  static async loadAllChapterContents(novel: Novel): Promise<void> {
    if (!novel.volumes) {
      return;
    }

    for (const volume of novel.volumes) {
      if (volume.chapters) {
        for (let i = 0; i < volume.chapters.length; i++) {
          const chapter = volume.chapters[i];
          if (chapter && chapter.content === undefined) {
            const content = await ChapterContentService.loadChapterContent(chapter.id);
            volume.chapters[i] = {
              ...chapter,
              content: content || [],
              contentLoaded: true,
            };
          }
        }
      }
    }
  }
}
