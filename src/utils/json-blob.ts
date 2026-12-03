/**
 * 把大对象分块写成 JSON：拼起来与 `JSON.stringify(data, null, 2)` 逐字相同，但从不把整个对象
 * 序列化成一个字符串。
 *
 * 整份备份里几乎全部体积都在顶层的几个数组（书籍、记忆……）里。一次 stringify 要在主线程上
 * 一口气跑完，并且在内存里留下一个与整库等长的字符串（过大时还会直接超出引擎的字符串长度
 * 上限）；按记录分块后，每次只序列化一本书或一条记忆。
 */
import { yieldToEventLoop } from './yield';

// 把值套在固定外壳里序列化，再切掉外壳，就得到引擎自己按所在层级缩进好的文本：
// 不用再对整段文本做一遍重新缩进。
const VALUE_PREFIX = '{\n  "k": ';
const VALUE_SUFFIX = '\n}';
const ELEMENT_PREFIX = '{\n  "k": [\n';
const ELEMENT_SUFFIX = '\n  ]\n}';

function isPlainRecord(data: unknown): data is Record<string, unknown> {
  return (
    typeof data === 'object' &&
    data !== null &&
    !Array.isArray(data) &&
    typeof (data as { toJSON?: unknown }).toJSON !== 'function'
  );
}

/** 顶层数组里的一个元素，已按它在整份输出里的层级缩进 */
function elementText(element: unknown): string {
  return JSON.stringify({ k: [element] }, null, 2).slice(
    ELEMENT_PREFIX.length,
    -ELEMENT_SUFFIX.length,
  );
}

/**
 * 依次给出各段文本，拼起来与 `JSON.stringify(data, null, 2)` 相同。
 * 顶层对象的每个非空数组字段按元素分块；其余字段各占一块。
 */
export function* prettyJsonParts(data: unknown): Generator<string> {
  if (!isPlainRecord(data)) {
    const text = JSON.stringify(data, null, 2) as string | undefined;
    if (text !== undefined) yield text;
    return;
  }
  let opened = false;
  for (const key of Object.keys(data)) {
    const value = data[key];
    const label = `${opened ? ',' : '{'}\n  ${JSON.stringify(key)}: `;
    if (Array.isArray(value) && value.length > 0) {
      yield `${label}[\n`;
      for (let index = 0; index < value.length; index++) {
        if (index > 0) yield ',\n';
        yield elementText(value[index]);
      }
      yield '\n  ]';
    } else {
      const wrapped = JSON.stringify({ k: value }, null, 2);
      // undefined、函数这类值不写进 JSON，整个字段省略
      if (wrapped === '{}') continue;
      yield label;
      yield wrapped.slice(VALUE_PREFIX.length, -VALUE_SUFFIX.length);
    }
    opened = true;
  }
  yield opened ? '\n}' : '{}';
}

const DEFAULT_CHUNK_CHARS = 4 * 1024 * 1024;

/**
 * 生成内容与 `JSON.stringify(data, null, 2)` 相同的 Blob。
 * 每攒够一段就封存成 Blob（这段的字符串随即可以回收）并让出主线程，导出大书库时界面不会
 * 从头卡到尾。
 */
export async function prettyJsonBlob(
  data: unknown,
  options: { chunkChars?: number } = {},
): Promise<Blob> {
  const chunkChars = options.chunkChars ?? DEFAULT_CHUNK_CHARS;
  const sealed: Blob[] = [];
  let pending: string[] = [];
  let pendingChars = 0;
  for (const part of prettyJsonParts(data)) {
    pending.push(part);
    pendingChars += part.length;
    if (pendingChars >= chunkChars) {
      sealed.push(new Blob(pending));
      pending = [];
      pendingChars = 0;
      await yieldToEventLoop();
    }
  }
  if (pending.length > 0) sealed.push(new Blob(pending));
  return new Blob(sealed, { type: 'application/json' });
}
