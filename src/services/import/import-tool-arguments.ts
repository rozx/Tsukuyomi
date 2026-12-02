import { importError } from './import-error';
import type { ImportErrorKey } from './import-error';
import {
  findToolArgumentIssue,
  type ToolArgumentIssue,
} from 'src/services/agent-base/tooling/tool-args';

/**
 * 导入工具参数的校验：规则是基底按参数定义的校验（agent-base/tooling/tool-args），这里只把第一处
 * 不合规写成导入的 INVALID_ARGUMENTS 错误。
 */
const ISSUE_KEYS: Record<ToolArgumentIssue['reason'], ImportErrorKey> = {
  TYPE: 'argumentType',
  ENUM: 'argumentEnum',
  UNKNOWN: 'argumentUnknown',
  MISSING: 'argumentMissing',
  MINIMUM: 'argumentMinimum',
  MAXIMUM: 'argumentMaximum',
  MIN_ITEMS: 'argumentMinItems',
  MAX_ITEMS: 'argumentMaxItems',
};

export function validateImportToolArguments(schema: object, value: unknown, path = ''): void {
  const issue = findToolArgumentIssue(schema, value, path);
  if (!issue) return;
  throw importError('INVALID_ARGUMENTS', ISSUE_KEYS[issue.reason], {
    path: issue.path || 'arguments',
    ...('types' in issue ? { types: issue.types.join(' / ') } : {}),
    ...('limit' in issue ? { count: issue.limit } : {}),
  });
}
