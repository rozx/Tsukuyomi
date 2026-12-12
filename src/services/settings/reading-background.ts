import { normalizeReadingBackground, type AppSettings } from 'src/models/settings';
import { toMillis } from 'src/utils/time-utils';

type Input = {
  lastEdited?: unknown;
  readingBackground?: unknown;
  readingBackgroundUpdatedAt?: unknown;
};
type Preference = Pick<AppSettings, 'readingBackground' | 'readingBackgroundUpdatedAt'>;

/** 不为没设置过背景的设备生成记录，否则默认值会覆盖用户在另一端的选择。 */
export function readBackgroundPreference(settings: Input): Preference {
  const value = settings.readingBackground;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const time = settings.readingBackgroundUpdatedAt;
  const legacy = settings.lastEdited;
  const fallback =
    legacy instanceof Date || typeof legacy === 'string' || typeof legacy === 'number'
      ? toMillis(legacy)
      : 0;
  return {
    readingBackground: normalizeReadingBackground(value),
    readingBackgroundUpdatedAt:
      typeof time === 'number' && Number.isSafeInteger(time) && time >= 0
        ? time
        : Math.max(0, fallback),
  };
}

/** 四项作为一组选择。规范化后的键顺序固定，同刻冲突使用稳定顺序（关闭优先）。 */
export function mergeBackgroundPreference(local: Input, remote: Input): Preference {
  const a = readBackgroundPreference(local);
  const b = readBackgroundPreference(remote);
  if (!a.readingBackground) return b;
  if (!b.readingBackground) return a;
  if (a.readingBackgroundUpdatedAt === b.readingBackgroundUpdatedAt) {
    return JSON.stringify(a.readingBackground) <= JSON.stringify(b.readingBackground) ? a : b;
  }
  return (a.readingBackgroundUpdatedAt ?? 0) > (b.readingBackgroundUpdatedAt ?? 0) ? a : b;
}
