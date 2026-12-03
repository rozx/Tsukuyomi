import type { Settings, ExportResult, ImportResult } from 'src/models/settings';
import type { Novel } from 'src/models/novel';
import type { Memory } from 'src/models/memory';
import {
  parseAiModels,
  parseAppSettings,
  parseCoverHistory,
  parseMemories,
  parseNovels,
  parseSyncConfigs,
  validateSettingsShape,
} from './settings/settings-parsers';
import type { AppLocale } from 'src/models/locale';
import { translateText } from 'src/i18n/translate';
import { LocalizedError, localizedErrorMessage } from 'src/utils/localized-error';
import { prettyJsonBlob } from 'src/utils/json-blob';

/**
 * 设置服务
 * 处理设置的导入和导出
 */
export interface BookImportData {
  novels: Novel[];
  memoriesByBookId: Map<string, Memory[]>;
}

interface ImportCounts {
  models: number;
  novels: number;
  coverHistory: number;
  memories: number;
  sync: number;
  appSettings: boolean;
}

interface BookImportShape {
  novels: unknown[];
  rawMemories: unknown[];
  memoriesAnchorBookId: string | undefined;
}

function extractBookImportShape(data: Record<string, unknown>): BookImportShape {
  if (Array.isArray(data)) {
    return { novels: data, rawMemories: [], memoriesAnchorBookId: undefined };
  }
  if (data.novels && Array.isArray(data.novels)) {
    const rawMemories =
      data.memories && Array.isArray(data.memories) ? (data.memories as unknown[]) : [];
    return { novels: data.novels, rawMemories, memoriesAnchorBookId: undefined };
  }
  if (data.novel && typeof data.novel === 'object') {
    const rawMemories =
      data.memories && Array.isArray(data.memories) ? (data.memories as unknown[]) : [];
    const memoriesAnchorBookId = (data.novel as Record<string, unknown>).id as string | undefined;
    return { novels: [data.novel], rawMemories, memoriesAnchorBookId };
  }
  if (data.title) {
    return { novels: [data], rawMemories: [], memoriesAnchorBookId: undefined };
  }
  throw new LocalizedError('BOOK_IMPORT_UNRECOGNIZED', 'settingsUi.backup.unrecognizedBook');
}

function groupMemoriesByBookId(
  rawMemories: unknown[],
  anchorBookId: string | undefined,
): Map<string, Memory[]> {
  const map = new Map<string, Memory[]>();
  if (rawMemories.length === 0) return map;
  if (anchorBookId) {
    map.set(anchorBookId, rawMemories as Memory[]);
    return map;
  }
  for (const mem of rawMemories) {
    const bookId = (mem as Record<string, unknown>).bookId as string | undefined;
    if (!bookId) continue;
    let list = map.get(bookId);
    if (!list) {
      list = [];
      map.set(bookId, list);
    }
    list.push(mem as Memory);
  }
  return map;
}

function buildImportMessage(counts: ImportCounts, locale: AppLocale): string {
  const { appSettings, ...numbers } = counts;
  const parts = (Object.keys(numbers) as Array<keyof typeof numbers>)
    .filter((key) => numbers[key] > 0)
    .map((key) => translateText(locale, `settingsUi.backup.count.${key}`, { count: numbers[key] }));
  if (appSettings) parts.push(translateText(locale, 'settingsUi.backup.count.appSettings'));
  return translateText(locale, 'settingsUi.backup.importedSummary', {
    items: parts.join(translateText(locale, 'settingsUi.backup.separator')),
  });
}

/**
 * validateAndParseSettings 各分区的解析结果集合。
 * 数组分区保留「字段是否存在」（aiModels 由结构校验保证存在，全部无效时同样视为缺失）：文件缺少该字段为 undefined（导入时保持本机数据不变），
 * 字段存在但为空数组为 []（导入时整体替换为空，即清空本机数据）。
 */
interface ParsedImportSections {
  models: ReturnType<typeof parseAiModels> | undefined;
  novels: ReturnType<typeof parseNovels> | undefined;
  coverHistory: ReturnType<typeof parseCoverHistory> | undefined;
  memories: ReturnType<typeof parseMemories> | undefined;
  sync: ReturnType<typeof parseSyncConfigs> | undefined;
  appSettings: ReturnType<typeof parseAppSettings>;
}

/**
 * 字段存在时才解析，缺失时返回 undefined 以保留「字段是否存在」。
 * 非空数组里没有任何有效条目（旧版或损坏的备份）也按缺失处理，避免误把本机数据清空。
 */
function parseIfPresent<T>(
  raw: unknown[] | undefined,
  parser: (value: unknown[]) => T[],
): T[] | undefined {
  if (raw === undefined) return undefined;
  const parsed = parser(raw);
  return raw.length > 0 && parsed.length === 0 ? undefined : parsed;
}

/**
 * 解析设置数据的全部分区，集中调用 6 个 parser 子函数。
 */
function parseImportedSections(settings: Settings): ParsedImportSections {
  return {
    models: parseIfPresent(settings.aiModels, parseAiModels),
    novels: parseIfPresent(settings.novels, parseNovels),
    coverHistory: parseIfPresent(settings.coverHistory, parseCoverHistory),
    memories: parseIfPresent(settings.memories, parseMemories),
    sync: parseIfPresent(settings.sync, parseSyncConfigs),
    appSettings: parseAppSettings(settings.appSettings),
  };
}

/**
 * 判断解析结果是否包含任何可导入的内容（任一分区非空即返回 true）。
 * 只有空数组的文件视为没有内容，避免误用空白文件清空本机全部数据。
 */
function hasImportedContent(sections: ParsedImportSections): boolean {
  return (
    (sections.models?.length ?? 0) > 0 ||
    (sections.novels?.length ?? 0) > 0 ||
    (sections.coverHistory?.length ?? 0) > 0 ||
    (sections.memories?.length ?? 0) > 0 ||
    (sections.sync?.length ?? 0) > 0 ||
    Boolean(sections.appSettings)
  );
}

export class SettingsService {
  static downloadJson(data: unknown, filename: string): void {
    const jsonString = JSON.stringify(data, null, 2);
    this.downloadBlob(new Blob([jsonString], { type: 'application/json' }), filename);
  }

  private static downloadBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  static async readJsonFile(file: File): Promise<unknown> {
    const isValidFile =
      file.type.includes('json') || file.name.endsWith('.json') || file.name.endsWith('.txt');
    if (!isValidFile) {
      throw new LocalizedError('SETTINGS_FILE_TYPE', 'settingsUi.backup.fileType');
    }
    const content = await file.text();
    return JSON.parse(content);
  }

  /**
   * 导出整份备份。文件内容与 downloadJson 的格式相同，但按记录分块生成：
   * 整个书库不会被序列化成一个字符串，段与段之间让出主线程。
   */
  static async exportSettings(
    settings: Settings,
    locale: AppLocale = 'zh-CN',
  ): Promise<ExportResult> {
    try {
      const filename = `tsukuyomi-settings-${new Date().toISOString().split('T')[0]}.json`;
      this.downloadBlob(await prettyJsonBlob(settings), filename);
      return {
        success: true,
        message: translateText(locale, 'settingsUi.backup.exported'),
      };
    } catch (error) {
      return {
        success: false,
        error: localizedErrorMessage(error, locale, 'settingsUi.backup.exportUnknown'),
      };
    }
  }

  /**
   * 从文件读取设置
   * @param file 文件对象
   * @returns Promise<ImportResult> 导入结果
   */
  static async importSettingsFromFile(
    file: File,
    locale: AppLocale = 'zh-CN',
  ): Promise<ImportResult> {
    try {
      const settings = (await this.readJsonFile(file)) as Settings;
      return this.validateAndParseSettings(settings, locale);
    } catch (error) {
      return {
        success: false,
        error: localizedErrorMessage(error, locale, 'settingsUi.backup.parseUnknown'),
      };
    }
  }

  /**
   * 验证并解析设置数据
   * @param settings 原始设置数据
   * @returns ImportResult 验证和解析结果
   */
  static validateAndParseSettings(settings: Settings, locale: AppLocale = 'zh-CN'): ImportResult {
    const shapeError = validateSettingsShape(settings, locale);
    if (shapeError) {
      return { success: false, error: shapeError };
    }

    const sections = parseImportedSections(settings);

    if (!hasImportedContent(sections)) {
      return {
        success: false,
        error: translateText(locale, 'settingsUi.backup.noContent'),
      };
    }

    return {
      success: true,
      message: buildImportMessage(
        {
          models: sections.models?.length ?? 0,
          novels: sections.novels?.length ?? 0,
          coverHistory: sections.coverHistory?.length ?? 0,
          memories: sections.memories?.length ?? 0,
          sync: sections.sync?.length ?? 0,
          appSettings: Boolean(sections.appSettings),
        },
        locale,
      ),
      data: {
        ...(sections.models ? { models: sections.models } : {}),
        ...(sections.novels ? { novels: sections.novels } : {}),
        ...(sections.coverHistory ? { coverHistory: sections.coverHistory } : {}),
        ...(sections.memories ? { memories: sections.memories } : {}),
        ...(sections.sync ? { sync: sections.sync } : {}),
        ...(sections.appSettings ? { appSettings: sections.appSettings } : {}),
      },
    };
  }

  static parseBookImportData(raw: unknown): BookImportData {
    if (!raw || typeof raw !== 'object') {
      throw new LocalizedError('BOOK_IMPORT_UNRECOGNIZED', 'settingsUi.backup.unrecognizedBook');
    }

    const { novels, rawMemories, memoriesAnchorBookId } = extractBookImportShape(
      raw as Record<string, unknown>,
    );

    if (novels.length === 0) {
      throw new LocalizedError('BOOK_IMPORT_EMPTY', 'settingsUi.backup.noBooks');
    }

    return {
      novels: novels as Novel[],
      memoriesByBookId: groupMemoriesByBookId(rawMemories, memoriesAnchorBookId),
    };
  }
}
