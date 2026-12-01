import { isEqual } from 'lodash';
import type { Novel } from 'src/models/novel';

/**
 * 编辑书籍时只保留相对打开对话框时快照改动的字段。
 * 对话框持有的是打开时的旧值，未改动字段若一并提交，会覆盖其他标签页或后台任务写入的新值；
 * 未改动的 `volumes` 还会把保存推到整本快照路径。
 * - 表单里被删除的字段（如清除封面）以显式 `undefined` 键表示清除
 * - 快照尚未捕获（`null`）时无法判断，保守返回完整表单数据
 * - 不修改传入的表单数据（对话框仍需用它展示）
 */
export function pickChangedFormFields(
  formData: Partial<Novel>,
  snapshot: Partial<Novel> | null,
): Partial<Novel> {
  if (!snapshot) return formData;
  const keys = new Set([...Object.keys(snapshot), ...Object.keys(formData)]) as Set<keyof Novel>;
  const changed: Record<string, unknown> = {};
  for (const key of keys) {
    if (!isEqual(formData[key], snapshot[key])) changed[key] = formData[key];
  }
  return changed as Partial<Novel>;
}
