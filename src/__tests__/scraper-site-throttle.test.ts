import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { fetchScraperPage } from 'src/services/scraper/core/page-transport';
import { useSettingsStore } from 'src/stores/settings';

const page = (n: number) => `https://kakuyomu.jp/works/1/episodes/${n}`;

function axiosStatusError(status: number) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status, statusText: '', headers: {}, data: '' },
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const settings = useSettingsStore();
  settings.settings.proxyEnabled = true;
  settings.settings.proxyUrl = 'https://cors.rozx.moe/?{url}';
  settings.settings.proxySiteMapping = {};
  settings.settings.firecrawlFallbackEnabled = false;
  settings.isLoaded = true;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('网页抓取经站点请求队列', () => {
  it('同一站点：上一个请求未结束时不发下一个', async () => {
    const pending: Array<() => void> = [];
    const get = vi.spyOn(axios, 'get').mockImplementation(
      () =>
        new Promise((resolve) => {
          pending.push(() =>
            resolve({ status: 200, data: '<html>ok</html>', headers: {}, request: {} }),
          );
        }),
    );
    const first = fetchScraperPage(page(1));
    const second = fetchScraperPage(page(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(get).toHaveBeenCalledTimes(1);

    pending.shift()!();
    await first;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(get).toHaveBeenCalledTimes(2);
    pending.shift()!();
    await second;
  });

  it('连续 3 次 403：第 3 次即报站点限流，第 4 次不发请求', async () => {
    const get = vi.spyOn(axios, 'get').mockRejectedValue(axiosStatusError(403));
    for (let i = 0; i < 2; i++) {
      const attempt = expect(fetchScraperPage(page(i))).rejects.toMatchObject({
        code: 'FETCH_SITE_REFUSED',
      });
      await vi.advanceTimersByTimeAsync(2_000);
      await attempt;
    }
    const third = expect(fetchScraperPage(page(2))).rejects.toMatchObject({
      code: 'FETCH_SITE_RATE_LIMITED',
      values: { host: 'kakuyomu.jp' },
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await third;
    expect(get).toHaveBeenCalledTimes(3);

    await expect(fetchScraperPage(page(9))).rejects.toMatchObject({
      code: 'FETCH_SITE_RATE_LIMITED',
    });
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('一章 429 重试两次只计一次拒绝', async () => {
    const get = vi
      .spyOn(axios, 'get')
      .mockRejectedValueOnce(axiosStatusError(429))
      .mockRejectedValueOnce(axiosStatusError(429))
      .mockRejectedValue(axiosStatusError(403));
    const first = expect(fetchScraperPage(page(1))).rejects.toMatchObject({
      code: 'FETCH_SITE_REFUSED',
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await first;
    expect(get).toHaveBeenCalledTimes(2);
    const second = expect(fetchScraperPage(page(2))).rejects.toMatchObject({
      code: 'FETCH_SITE_REFUSED',
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await second;
  });
});
