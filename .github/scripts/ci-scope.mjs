import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 只跳过明确的文档。src 中的 Markdown 等资源可能是运行时输入。
const docs =
  /^(?:(?:README(?:\.[\w-]+)?|AGENTS|CLAUDE)\.md|(?:docs|openspec)\/.+\.md|openspec\/changes\/[^/]+\/\.openspec\.yaml)$/u;
// 应用内帮助由 HelpService 在运行时读取，不能按纯文档跳过。
const helpMarkdown = /^public\/help\/.+\.md$/u;
const source = /^(?:src|src-electron)\/.+\.(?:tsx?|vue)$/u;

// 只放行能由 actionlint 和本工作流自测覆盖的 CI 文件。
const ci = /^\.github\/(?:workflows\/[^/]+\.ya?ml|scripts\/ci-scope(?:\.test)?\.mjs)$/u;

// git diff --name-status -z --no-renames 将重命名拆为删除和新增。
export function selectMode(diff, full) {
  if (!diff) return 'full';
  const entries = diff.split('\0');
  let mode = 'docs';
  for (let i = 0; i < entries.length - 1; i += 2) {
    const status = entries[i];
    const path = entries[i + 1];
    if (docs.test(path)) continue;
    if (full || !['A', 'M'].includes(status)) return 'full';
    if (ci.test(path)) {
      if (mode === 'docs') mode = 'ci';
      continue;
    }
    if (
      (!source.test(path) && !helpMarkdown.test(path)) ||
      path.endsWith('.d.ts') ||
      (path.includes('/__tests__/') && !path.endsWith('.test.ts'))
    ) {
      return 'full';
    }
    mode = 'related';
  }
  return mode;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , base, forceFull] = process.argv;
  if (!/^[0-9a-f]{40}$/.test(base)) throw new Error('缺少有效的 PR 基准提交');
  const diff = execFileSync(
    'git',
    ['diff', '--name-status', '-z', '--no-renames', base + '...HEAD', '--'],
    { encoding: 'utf8' },
  );
  console.log(selectMode(diff, forceFull === 'true'));
}
