import type { Chapter, Novel, Volume } from 'src/models/novel';

/** 一章在书里的位置 */
export interface ChapterPosition {
  chapter: Chapter;
  /** 章节所在的卷 */
  volume: Volume;
  /** 卷在 volumes 数组里的下标（数组里的空项也占位置） */
  volumeIndex: number;
  /** 章节在所在卷的 chapters 数组里的下标（数组里的空项也占位置） */
  chapterIndex: number;
}

/** 有卷章结构的对象：一本书，或只带着卷数组 */
export interface BookVolumes {
  readonly volumes?: readonly Volume[] | undefined;
}

/**
 * 按卷章顺序走一遍书里的章节。「遍历各卷、再遍历卷里的章节」只写在这里，其余的查找、列表与
 * 索引都由它得出。没有书、没有卷、卷里没有章节数组时什么都不产出；旧数据里空的卷、空的章节项跳过。
 */
export function* walkBookChapters(
  book: BookVolumes | null | undefined,
): Generator<ChapterPosition, void, undefined> {
  const volumes = book?.volumes ?? [];
  for (let volumeIndex = 0; volumeIndex < volumes.length; volumeIndex++) {
    const volume = volumes[volumeIndex];
    if (!volume) continue;
    const chapters = volume.chapters ?? [];
    for (let chapterIndex = 0; chapterIndex < chapters.length; chapterIndex++) {
      const chapter = chapters[chapterIndex];
      if (chapter) yield { chapter, volume, volumeIndex, chapterIndex };
    }
  }
}

/** 按卷章顺序列出书里的全部章节 */
export function listBookChapters(book: BookVolumes | null | undefined): Chapter[] {
  return Array.from(walkBookChapters(book), (position) => position.chapter);
}

/**
 * 通过章节 ID 查找章节及其在书里的位置；ID 重复时取按卷章顺序的第一个，找不到或 ID 为空时为 null。
 * 纯函数，不做任何 IO（ChapterService.findChapterById 就是它）。
 */
export function findChapterById(
  book: BookVolumes | null | undefined,
  chapterId: string,
): ChapterPosition | null {
  if (!chapterId) return null;
  for (const position of walkBookChapters(book)) {
    if (position.chapter.id === chapterId) return position;
  }
  return null;
}

/** 所有章节的稳定 ID 索引，兼容未分卷或无章节的书籍；ID 重复时留下后面的那个。 */
export function indexBookChapters(book: Novel | undefined): Map<string, Chapter> {
  return new Map(listBookChapters(book).map((chapter) => [chapter.id, chapter] as const));
}

/** 正文已在内存里的章节（空正文也算已载入），按 ID 索引。 */
export function indexLoadedChapters(book: Novel | undefined): Map<string, Chapter> {
  return new Map(
    [...indexBookChapters(book)].filter(([, chapter]) => chapter.content !== undefined),
  );
}
