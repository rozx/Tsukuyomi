import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { AppSettings } from '../models/settings';
import { ENTRY_KEYS } from '../models/manifest';
import { useSettingsStore } from '../stores/settings';
import { SyncDataService } from '../services/sync-data-service';
import { buildLocalManifest } from '../services/sync-manifest-builder';
import { deserializeEntry, filenamesForEntry } from '../services/gist-sync-incremental';
import { parseAppSettings } from '../services/settings/settings-parsers';
import { stripAppSettingsLocalFields } from '../utils/sync-strip';

const chosen = { enabled: false, style: 'orbit', speed: 1.25, transparency: 45 } as const;
const empty = { novels: [], aiModels: [], coverHistory: [], memories: [] };
afterEach(() => {
  vi.useRealTimers();
});

describe('阅读背景跨设备同步', () => {
  for (const path of ['增量', '完整']) {
    it(path + '同步保留四项偏好，另一端只改过无关设置时也能收到', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(2000);
      setActivePinia(createPinia());
      const a = useSettingsStore();
      await a.setReadingBackground(chosen);
      const appSettings = stripAppSettingsLocalFields(a.getAllSettings());
      const serialized = new Map<string, string>();
      const manifest = await buildLocalManifest(
        { ...empty, appSettings, memoriesByBook: {} },
        { serialized },
      );
      const key = ENTRY_KEYS.SETTINGS;
      const [file] = filenamesForEntry(key);
      const entry = await deserializeEntry(
        key,
        manifest.entries[key]!,
        { [file!]: { content: serialized.get(key)! } },
        vi.fn(),
      );
      if (entry?.kind !== 'settings') throw new Error('未能反序列化同步设置');
      expect(entry.value.readingBackground).toEqual(chosen);
      vi.setSystemTime(3000);
      setActivePinia(createPinia());
      const b = useSettingsStore();
      await b.setLastOpenedSettingsTab(2);
      if (path === '增量') {
        expect(await SyncDataService.applyPartialRemoteData({ [key]: entry })).toEqual([]);
      } else await SyncDataService.applyDownloadedData({ appSettings: entry.value });
      expect(b.readingBackground).toEqual(chosen);
      expect(b.lastOpenedSettingsTab).toBe(2);
      setActivePinia(createPinia());
      const reopened = useSettingsStore();
      await reopened.loadSettings();
      expect(reopened.readingBackground).toEqual(chosen);
      expect(parseAppSettings(reopened.getAllSettings())?.readingBackgroundUpdatedAt).toBe(2000);
    });
  }
  it('上传时按背景修改时间合并，旧设备没有背景时不重置，同刻两侧一致', async () => {
    const merge = async (a: Partial<AppSettings>, b: Partial<AppSettings>) =>
      (
        await SyncDataService.mergeDataForUpload(
          { ...empty, appSettings: a },
          { appSettings: b },
          0,
        )
      ).appSettings.readingBackground;
    const fresh = {
      lastEdited: new Date(2000),
      readingBackground: chosen,
      readingBackgroundUpdatedAt: 2000,
    };
    const old = {
      lastEdited: new Date(3000),
      readingBackground: { ...chosen, enabled: true },
      readingBackgroundUpdatedAt: 1000,
    };
    for (const other of [old, { lastEdited: new Date(3000) }]) {
      expect(await merge(fresh, other)).toEqual(chosen);
      expect(await merge(other, fresh)).toEqual(chosen);
    }
    const tie = { ...old, readingBackgroundUpdatedAt: 2000 };
    expect(await merge(fresh, tie)).toEqual(await merge(tie, fresh));
  });
});
