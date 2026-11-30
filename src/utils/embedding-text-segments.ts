export const LOCAL_EMBEDDING_SEGMENT_TARGET_CHARS = 1200;
const LOCAL_EMBEDDING_MAX_SEGMENTS = 12;

interface SplitEmbeddingTextOptions {
  targetChars?: number;
  maxSegments?: number;
}

/**
 * 按段落和句末标点把长文本切成适合本地嵌入模型的短段。
 * 超过数量上限时均匀采样，确保文本开头、结尾和中间位置都有代表。
 */
export function splitTextForEmbedding(
  text: string,
  options: SplitEmbeddingTextOptions = {},
): string[] {
  const targetChars = Math.max(1, options.targetChars ?? LOCAL_EMBEDDING_SEGMENT_TARGET_CHARS);
  const maxSegments = Math.max(1, options.maxSegments ?? LOCAL_EMBEDDING_MAX_SEGMENTS);
  const paragraphs = text
    .split(/\r?\n+/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
  const pieces: string[] = [];

  for (const paragraph of paragraphs) {
    let remaining = paragraph;
    while (remaining.length > targetChars) {
      const window = remaining.slice(0, targetChars);
      const punctuationOffsets = ['。', '！', '？', '!', '?', '；', ';'].map(
        (punctuation) => window.lastIndexOf(punctuation) + 1,
      );
      const punctuationBoundary = Math.max(...punctuationOffsets);
      const splitAt = punctuationBoundary >= targetChars / 2 ? punctuationBoundary : targetChars;
      const piece = remaining.slice(0, splitAt).trim();
      if (piece) pieces.push(piece);
      remaining = remaining.slice(splitAt).trim();
    }
    if (remaining) pieces.push(remaining);
  }

  const segments: string[] = [];
  let buffer = '';
  for (const piece of pieces) {
    const candidate = buffer ? `${buffer}\n${piece}` : piece;
    if (candidate.length > targetChars && buffer) {
      segments.push(buffer);
      buffer = piece;
    } else {
      buffer = candidate;
    }
  }
  if (buffer) segments.push(buffer);

  if (segments.length <= maxSegments) return segments;
  if (maxSegments === 1) return [segments[0]!];
  return Array.from({ length: maxSegments }, (_, index) => {
    const sourceIndex = Math.round((index * (segments.length - 1)) / (maxSegments - 1));
    return segments[sourceIndex]!;
  });
}

/**
 * 召回记忆时，正在翻译的原文按这个粒度切开分别编码，再与记忆的各个分段取最大相似度。
 *
 * 一整块原文（上千字）编码成一个向量时，只占其中一两句的内容会被前后无关的剧情稀释；
 * 逐行编码又会让「……」「えっ？」这类短行各自成为查询，凭空多出偶然的高相似度。
 * 评测（scripts/embedding-eval）里 160–400 字一段的召回最高、误带最少。
 */
export const RECALL_QUERY_MIN_CHARS = 160;
export const RECALL_QUERY_MAX_CHARS = 400;
/**
 * 相邻两段的起点相隔这么多字：段与段重叠一半。不重叠时，一个只有一两百字的场景可能
 * 被切在两段的交界处，或与前一个场景并成一段，哪一段都对不上相关的记忆。
 */
export const RECALL_QUERY_STRIDE_CHARS = RECALL_QUERY_MIN_CHARS / 2;
/** 一块原文最多切成这么多段：超过时把长度与间隔成倍放大，而不是丢掉一部分原文 */
export const RECALL_QUERY_MAX_SEGMENTS = 32;

const SENTENCE_END = ['。', '！', '？', '!', '?', '；', ';', '」', '』'];

/** 把超过上限的一行按句末标点拆开；找不到合适的标点时按上限硬切 */
function splitLongLine(line: string, maxChars: number): string[] {
  const pieces: string[] = [];
  let remaining = line;
  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars);
    const boundary = Math.max(...SENTENCE_END.map((mark) => window.lastIndexOf(mark) + 1));
    const splitAt = boundary >= maxChars / 2 ? boundary : maxChars;
    pieces.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt);
  }
  if (remaining) pieces.push(remaining);
  return pieces;
}

/** 从第 start 行起并入后面的行，直到至少 minChars 字；加上下一行会超过 maxChars 时停下 */
function takeWindow(
  lines: readonly string[],
  start: number,
  minChars: number,
  maxChars: number,
): { text: string; end: number } {
  let text = lines[start]!;
  let end = start + 1;
  while (
    text.length < minChars &&
    end < lines.length &&
    text.length + 1 + lines[end]!.length <= maxChars
  ) {
    text = `${text}\n${lines[end]!}`;
    end += 1;
  }
  return { text, end };
}

/** 以最后一行结尾、往前并到至少 minChars 字的一段 */
function takeTailWindow(lines: readonly string[], minChars: number, maxChars: number): string {
  let start = lines.length - 1;
  let text = lines[start]!;
  while (
    text.length < minChars &&
    start > 0 &&
    lines[start - 1]!.length + 1 + text.length <= maxChars
  ) {
    start -= 1;
    text = `${lines[start]!}\n${text}`;
  }
  return text;
}

function slidingWindows(
  lines: readonly string[],
  minChars: number,
  maxChars: number,
  stride: number,
): string[] {
  const windows: string[] = [];
  let sinceLastStart = Number.POSITIVE_INFINITY;
  for (let index = 0; index < lines.length; index++) {
    if (sinceLastStart >= stride) {
      const window = takeWindow(lines, index, minChars, maxChars);
      // 这一段已经到末尾：再往后起头的段都只是它的后半
      if (window.end >= lines.length) {
        // 末尾凑不满一小段时改成往前并，不留一个很短的零头当查询
        const tail =
          window.text.length < minChars ? takeTailWindow(lines, minChars, maxChars) : window.text;
        const previous = windows[windows.length - 1];
        if (previous !== undefined && tail.includes(previous)) windows.pop();
        windows.push(tail);
        break;
      }
      windows.push(window.text);
      sinceLastStart = 0;
    }
    sinceLastStart += lines[index]!.length + 1;
  }
  return windows;
}

/**
 * 把正在翻译的原文切成召回记忆用的小段：每段由相邻的行并成，至少 RECALL_QUERY_MIN_CHARS 字、
 * 不超过 RECALL_QUERY_MAX_CHARS 字，相邻两段重叠一半。全文的每一行都至少落在一段里；
 * 段数超过上限时把长度与间隔成倍放大后重切。
 */
export function splitTextForRecallQuery(text: string): string[] {
  const rawLines = text
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let scale = 1; ; scale *= 2) {
    const maxChars = RECALL_QUERY_MAX_CHARS * scale;
    const lines = rawLines.flatMap((line) => splitLongLine(line, maxChars));
    const windows = slidingWindows(
      lines,
      RECALL_QUERY_MIN_CHARS * scale,
      maxChars,
      RECALL_QUERY_STRIDE_CHARS * scale,
    );
    if (windows.length <= RECALL_QUERY_MAX_SEGMENTS) return windows;
  }
}
