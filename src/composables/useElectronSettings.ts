import { v4 } from 'uuid';
import { onMounted, onUnmounted } from 'vue';
import { useAIModelsStore } from 'src/stores/ai-models';
import { useBooksStore } from 'src/stores/books';
import { useCoverHistoryStore } from 'src/stores/cover-history';
import { useSettingsStore } from 'src/stores/settings';
import { CloudIncompleteDataError } from 'src/models/cloud-sync';
import { confirmIncompleteLocalFallback } from 'src/composables/useCloudIncompletePrompt';
import { loadHydratedNovelsForSnapshot } from 'src/composables/useCloudSnapshotHydration';
import { SettingsService } from 'src/services/settings-service';
import { MemoryService } from 'src/services/memory-service';
import { SyncDataService } from 'src/services/sync-data-service';
import { isElectron } from 'src/utils/platform';
import { stripDeviceLocalAppSettings } from 'src/utils/sync-strip';
import type { Memory } from 'src/models/memory';
import type { Novel } from 'src/models/novel';
import type { EnsureCloudExportOptions } from 'src/stores/cloud-sync';

/**
 * 汇总导出所需的所有书籍数据：带章节内容的 novels + 扁平 memories。
 * 被 SPA 端（ImportExportTab.vue）与 Electron 端（useElectronSettings）共用，避免重复样板。
 * 若已启用 Tsukuyomi Cloud，会先补齐尚未缓存或已失效的云端章节正文与历史记忆并重新从存储读取最新正文；无法补齐时明确中止。
 */
export async function loadBooksWithContentAndMemories(
  books: Novel[],
  options?: EnsureCloudExportOptions,
): Promise<{ novelsWithContent: Novel[]; memories: Memory[] }> {
  const novelsWithContent = await loadHydratedNovelsForSnapshot(books, options);

  // 使用批量加载方法加载所有 Memory 数据
  const bookIds = books.map((book) => book.id);
  const memories = await MemoryService.getAllMemoriesForBooksFlat(bookIds);

  return { novelsWithContent, memories };
}

/**
 * Electron 环境下的设置导入/导出处理
 */
export function useElectronSettings() {
  const aiModelsStore = useAIModelsStore();
  const booksStore = useBooksStore();
  const coverHistoryStore = useCoverHistoryStore();
  const settingsStore = useSettingsStore();

  // 处理导出设置请求
  const handleExportRequest = async (filePath: string) => {
    try {
      let loaded: { novelsWithContent: Novel[]; memories: Memory[] };
      try {
        loaded = await loadBooksWithContentAndMemories(booksStore.books);
      } catch (error) {
        if (!(error instanceof CloudIncompleteDataError)) {
          throw error;
        }
        const decision = await confirmIncompleteLocalFallback(error, 'export');
        if (!decision.proceed) {
          return;
        }
        loaded = await loadBooksWithContentAndMemories(booksStore.books, {
          allowLocalOnly: true,
          clearIncompleteMarkers: decision.clearMarkers,
        });
      }
      const { novelsWithContent, memories } = loaded;

      // 获取当前设置（剥离本机 MCP 与同步方式等设备本地配置，避免随备份文件外泄）
      const exportableAppSettings = stripDeviceLocalAppSettings(settingsStore.settings);
      const settings = {
        aiModels: aiModelsStore.models,
        novels: novelsWithContent,
        coverHistory: coverHistoryStore.covers,
        memories,
        sync: settingsStore.syncs,
        appSettings: exportableAppSettings,
      };

      // 转换为 JSON 字符串
      const jsonString = JSON.stringify(settings, null, 2);

      // 通过 IPC 发送给主进程保存
      if (window.electronAPI?.settings) {
        window.electronAPI.settings.saveExport(filePath, jsonString);
      }
    } catch (error) {
      console.error('Export settings error:', error);
    }
  };

  // 处理导入设置数据
  const handleImportData = async (content: string) => {
    try {
      const settings = JSON.parse(content);
      const result = SettingsService.validateAndParseSettings(settings);
      if (!result.success || !result.data) {
        console.error('Import validation failed:', result.error);
        return;
      }
      await SyncDataService.importSettingsSnapshot(result.data, v4());
    } catch (error) {
      console.error('Import settings error:', error);
    }
  };

  // 存储清理函数
  let cleanupExport: (() => void) | null = null;
  let cleanupImport: (() => void) | null = null;

  onMounted(() => {
    if (!isElectron()) return;
    const api = window.electronAPI;
    if (!api?.settings) return;
    try {
      cleanupExport = api.settings.onExportRequest(handleExportRequest);
      cleanupImport = api.settings.onImportData(handleImportData);
    } catch (error) {
      console.error('Failed to setup Electron IPC:', error);
    }
  });

  onUnmounted(() => {
    // 清理监听器
    if (cleanupExport) {
      cleanupExport();
      cleanupExport = null;
    }
    if (cleanupImport) {
      cleanupImport();
      cleanupImport = null;
    }
  });
}
