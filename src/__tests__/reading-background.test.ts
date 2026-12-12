import './setup';
import { describe, expect, it } from 'vitest';
import { createPinia } from 'pinia';
import { useSettingsStore } from '../stores/settings';
import { parseAppSettings } from '../services/settings/settings-parsers';

describe('阅读背景偏好', () => {
  it('旧数据读取默认偏好，缺字段的备份不覆盖已保存偏好', () => {
    expect(useSettingsStore(createPinia()).readingBackground).toEqual({
      enabled: true,
      style: 'moonlit',
      speed: 0.75,
      transparency: 72,
    });
    expect(parseAppSettings({})?.readingBackground).toBeUndefined();
    expect(parseAppSettings({ readingBackground: null })?.readingBackground).toBeUndefined();
  });

  it('导入时按字段处理无效数据和合法边界', () => {
    expect(
      parseAppSettings({
        readingBackground: {
          enabled: false,
          style: 'removed',
          speed: 99,
          transparency: -3,
        },
      })?.readingBackground,
    ).toEqual({
      enabled: false,
      style: 'moonlit',
      speed: 1.5,
      transparency: 0,
    });
    expect(
      parseAppSettings({
        readingBackground: {
          enabled: 'false',
          style: 'orbit',
          speed: NaN,
          transparency: 100,
        },
      })?.readingBackground,
    ).toEqual({
      enabled: true,
      style: 'orbit',
      speed: 0.75,
      transparency: 100,
    });
  });

  it('连续修改和重新打开时保留其他设置，刷新后仍可读取', async () => {
    const settings = useSettingsStore(createPinia());
    await Promise.all([
      settings.setReadingBackground({ style: 'orbit' }),
      settings.setReadingBackground({ speed: 0.25 }),
      settings.setReadingBackground({ transparency: 40 }),
      settings.setReadingBackground({ enabled: false }),
    ]);
    const restored = useSettingsStore(createPinia());
    await restored.loadSettings();
    expect(restored.readingBackground.enabled).toBe(false);
    await restored.setReadingBackground({ enabled: true });
    expect(restored.readingBackground).toEqual({
      enabled: true,
      style: 'orbit',
      speed: 0.25,
      transparency: 40,
    });
    expect(parseAppSettings(restored.getAllSettings())?.readingBackground).toEqual(
      restored.readingBackground,
    );
  });
});
