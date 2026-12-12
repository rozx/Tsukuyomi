import type { InjectionKey, ShallowRef } from 'vue';

/** 章节可提供更窄的绘制区域；销毁时由 Vue 重置模板 ref，背景回到主布局。 */
export const readingSkyHost: InjectionKey<ShallowRef<HTMLElement | null>> =
  Symbol('reading-sky-host');
