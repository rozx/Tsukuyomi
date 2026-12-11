import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectMode } from './ci-scope.mjs';

test('文档白名单覆盖整个 PR，路径按 NUL 分隔，混合变更保留代码检查', () => {
  const docs = 'M\0README.md\0A\0docs/a b.md\0D\0openspec/changes/a/tasks.md\0';
  assert.equal(selectMode(docs, false), 'docs');
  assert.equal(selectMode(docs, true), 'docs');
  assert.equal(selectMode(docs + 'M\0src/App.vue\0', false), 'related');
  assert.equal(selectMode('A\0src/__tests__/a.test.ts\0', false), 'related');
  assert.equal(selectMode('M\0src/a.ts\0', true), 'full');
});

test('仅改工作流或范围选择脚本时执行 CI 自测和工作流检查', () => {
  for (const path of [
    '.github/workflows/ci.yml',
    '.github/workflows/other.yaml',
    '.github/scripts/ci-scope.mjs',
    '.github/scripts/ci-scope.test.mjs',
  ]) {
    for (const status of ['A', 'M']) {
      const diff = status + '\0' + path + '\0M\0README.md\0';
      assert.equal(selectMode(diff, false), 'ci', path);
      assert.equal(selectMode(diff, true), 'full', path);
    }
    assert.equal(selectMode('D\0' + path + '\0', false), 'full', path);
  }
});

test('CI 混合变更始终保留应用检查，未知脚本和测试配置走全量', () => {
  const ci = 'M\0.github/workflows/ci.yml\0';
  for (const [path, mode] of [
    ['src/App.vue', 'related'],
    ['public/help/en-US/guide.md', 'related'],
    ['bun.lock', 'full'],
    ['vitest.config.ts', 'full'],
    ['.github/scripts/untracked.mjs', 'full'],
    ['.github/workflows/helpers/tool.js', 'full'],
  ]) {
    const diff = 'M\0' + path + '\0';
    assert.equal(selectMode(ci + diff, false), mode, path);
    assert.equal(selectMode(diff + ci, false), mode, path);
  }
});

test('应用内帮助和 Electron 主进程都需要执行文件读取测试', () => {
  const help = 'public/help/en-US/ai-models-guide.md';
  for (const path of [help, 'src-electron/electron-main.ts']) {
    for (const status of ['A', 'M']) {
      const diff = status + '\0' + path + '\0';
      assert.equal(selectMode(diff, false), 'related', path);
      assert.equal(selectMode(diff, true), 'full', path);
    }
  }
  assert.equal(selectMode('D\0' + help + '\0', false), 'full');
  assert.equal(selectMode('M\0public/help/en-US/index.json\0', false), 'full');
});

test('依赖、删除、测试基础设施和未知输入保守回退', () => {
  for (const path of [
    'bun.lock',
    'vitest.config.ts',
    'src/__tests__/vitest-setup.ts',
    'src/types.d.ts',
    'src/__tests__/__snapshots__/a.snap',
    'scripts/build.ts',
    'src/a.md',
  ]) {
    assert.equal(selectMode('M\0' + path + '\0', false), 'full', path);
  }
  assert.equal(selectMode('D\0src/old.ts\0A\0src/new.ts\0', false), 'full');
  assert.equal(selectMode('', false), 'full');
});

test('按 PR 基准比较，后续只改文档不能漏掉此前的源码改动', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-scope-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=CI', '-c', 'user.email=ci@example.invalid', 'commit', '-qm', 'fixture');
  };
  writeFileSync(join(cwd, 'README.md'), 'start');
  commit();
  const base = git('rev-parse', 'HEAD');
  const run = (ref, full = false) =>
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL('ci-scope.mjs', import.meta.url)), ref, String(full)],
      { cwd, encoding: 'utf8', stdio: 'pipe' },
    ).trim();
  mkdirSync(join(cwd, 'src'));
  writeFileSync(join(cwd, 'src/example.ts'), 'export {}');
  commit();
  writeFileSync(join(cwd, 'README.md'), 'updated');
  commit();
  assert.equal(run(base), 'related');
  assert.equal(run(base, true), 'full');
  assert.throws(() => run('0'.repeat(40)));
});
