import { computed, createApp, ref } from 'vue';
import ToastService from 'primevue/toastservice';
import { useChapterTranslation } from '../composables/book-details/useChapterTranslation';
import { resetTaskQueueConfig, useTaskQueueStore } from '../stores/task-queue';
import type { Chapter } from '../models/novel';
import { bookFixture, translationChapter } from './book-fixture';

export { translationChapter };

/** 使用真实书库与页面状态，仅在任务服务/模型边界替换外部响应。 */
export async function chapterTranslationFixture(chapters: Chapter[]) {
  const { pinia, books } = await bookFixture(chapters);
  const apps: ReturnType<typeof createApp>[] = [];
  const mount = (chapter: Chapter) => {
    const selected = ref<Chapter | null>(chapter);
    const loaded = ref<Chapter | null>(chapter);
    let service!: ReturnType<typeof useChapterTranslation>;
    const app = createApp({
      setup() {
        service = useChapterTranslation(
          computed(() => books.getBookById('fixture-book')),
          selected,
          loaded,
          computed(() => loaded.value?.content ?? []),
          (volumes) => {
            const fresh = volumes
              ?.flatMap((volume) => volume.chapters ?? [])
              .find((value) => value.id === selected.value?.id);
            if (fresh?.contentLoaded) loaded.value = fresh;
          },
          () => {},
          () => ({ terms: 0, characters: 0 }),
          () => {},
        );
        return () => null;
      },
    });
    app.use(pinia).use(ToastService).mount(document.createElement('div'));
    apps.push(app);
    const unmount = () => {
      apps.splice(apps.indexOf(app), 1);
      app.unmount();
    };
    return { service, selected, loaded, unmount };
  };
  return {
    pinia,
    books,
    mount,
    finished: waitForQueueItem,
    dispose: () => {
      apps.forEach((app) => app.unmount());
      useTaskQueueStore().dispose();
      resetTaskQueueConfig();
    },
  };
}

/**
 * 整章任务改为经任务队列执行：入口只负责入队并返回队列项 ID。
 * 测试用它等到该队列项结束（完成、失败、取消或被移出）。
 */
export async function waitForQueueItem(enqueued: Promise<string | undefined>) {
  const id = await enqueued;
  return id ? useTaskQueueStore().waitForItem(id) : undefined;
}
