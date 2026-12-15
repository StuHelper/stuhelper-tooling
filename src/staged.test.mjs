import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkStaged, withIndex } from './staged.mjs';

function repository(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stuhelper-stage-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'develop'); git('config', 'user.email', 'tests@example.com'); git('config', 'user.name', 'Tests');
  git('config', 'commit.gpgSign', 'false');
  fs.writeFileSync(path.join(root, 'data.json'), '{"initial":true}\n'); git('add', '.'); git('commit', '-m', 'initial');
  return { root, git };
}
test('validation reads the index and preserves partially staged content', async t => {
  const { root, git } = repository(t);
  fs.writeFileSync(path.join(root, 'data.json'), '{"staged":true}\n'); git('add', 'data.json');
  fs.writeFileSync(path.join(root, 'data.json'), '{invalid worktree}\n');
  const before = git('status', '--porcelain');
  await checkStaged(root);
  assert.equal(git('status', '--porcelain'), before);
  assert.equal(fs.readFileSync(path.join(root, 'data.json'), 'utf8'), '{invalid worktree}\n');
});
test('invalid staged content is rejected even when the worktree is repaired', async t => {
  const { root, git } = repository(t);
  fs.writeFileSync(path.join(root, 'data.json'), '{invalid index}\n'); git('add', 'data.json');
  fs.writeFileSync(path.join(root, 'data.json'), '{}\n');
  await assert.rejects(checkStaged(root), /data.json/);
});
test('snapshot cleanup runs after a failed check and force-added files remain visible', async t => {
  const { root, git } = repository(t);
  fs.writeFileSync(path.join(root, '.gitignore'), 'forced.json\n'); git('add', '.gitignore');
  fs.writeFileSync(path.join(root, 'forced.json'), '{}'); git('add', '-f', 'forced.json');
  let snapshot;
  await assert.rejects(withIndex(root, target => { snapshot = target; assert(fs.existsSync(path.join(target, 'forced.json'))); throw new Error('failed'); }), /failed/);
  assert(!fs.existsSync(snapshot));
});
test('linked worktrees inspect their own index', async t => {
  const { root, git } = repository(t);
  const linked = path.join(root, 'linked');
  git('worktree', 'add', '-b', 'feature', linked);
  fs.writeFileSync(path.join(linked, 'data.json'), '{broken}\n');
  execFileSync('git', ['add', 'data.json'], { cwd: linked });
  await assert.rejects(checkStaged(linked), /data.json/);
  await checkStaged(root);
});
test('first commit can validate staged files without HEAD', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stuhelper-first-stage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'develop'], { cwd: root, stdio: 'ignore' });
  fs.writeFileSync(path.join(root, 'data.json'), '{}\n');
  execFileSync('git', ['add', 'data.json'], { cwd: root });
  await checkStaged(root);
});

test('renames and index-only permissions work with literal path names', async t => {
  const { root, git } = repository(t);
  const dest = '新名称 [1]\t.json';
  git('mv', 'data.json', dest);
  fs.writeFileSync(path.join(root, dest), 'invalid worktree');
  await checkStaged(root);
  git('update-index', '--chmod=+x', dest);
  await assert.rejects(checkStaged(root), /ordinary source must not be executable/);
});

test('a stage-like filename reads its own stage zero blob', async t => {
  const { root, git } = repository(t);
  fs.writeFileSync(path.join(root, '0:data.json'), '{invalid}');
  git('add', '0:data.json');
  await assert.rejects(checkStaged(root), /0:data\.json:/);
});

test('a regular file replacing a symlink is checked even if the worktree is repaired', async t => {
  const { root, git } = repository(t);
  const file = path.join(root, 'alias.json');
  fs.symlinkSync('data.json', file);
  git('add', 'alias.json');
  git('commit', '-m', 'symlink fixture');
  fs.unlinkSync(file);
  fs.writeFileSync(file, '{invalid}');
  git('add', 'alias.json');
  fs.writeFileSync(file, '{}');
  assert.equal(git('diff', '--cached', '--name-status').trim(), 'T\talias.json');
  await assert.rejects(checkStaged(root), /alias\.json:/);
});

test('only staged files are materialized and no clone or full checkout runs', async t => {
  const { root, git } = repository(t);
  fs.writeFileSync(path.join(root, 'staged file.json'), '{}\n');
  git('add', 'staged file.json');
  const trace = path.join(root, 'trace');
  const cli = fileURLToPath(new URL('../bin/stuhelper-check.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'staged'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, GIT_TRACE: trace },
  });
  assert.equal(result.status, 0, result.stderr);
  const commands = fs.readFileSync(trace, 'utf8');
  assert.doesNotMatch(commands, /git (clone|checkout-index|archive|add)\b/);
  assert.match(commands, /diff --cached --name-only --diff-filter=ACMRT\b/);
  assert.match(commands, /show .*:0:staged file\.json/);
  await withIndex(root, target => assert.deepEqual(fs.readdirSync(target), ['staged file.json']));
});

test('staged Markdown uses indexed settings, checks changed links and leaves site-wide checks to CI', async t => {
  const { root, git } = repository(t);
  const lintConfig = path.join(root, '.markdownlint-cli2.yaml');
  fs.writeFileSync(lintConfig, "globs: ['**/*.md']\nignores: []\n");
  fs.writeFileSync(path.join(root, 'existing.md'), '# Existing\n\n[stale](missing.md)\n');
  fs.writeFileSync(path.join(root, 'mkdocs.yml'), 'nav:\n  - Existing: existing.md\n');
  git('add', '.'); git('commit', '-m', 'site');
  fs.unlinkSync(path.join(root, 'existing.md'));
  fs.writeFileSync(lintConfig, 'invalid: [\n');
  const staged = async body => {
    fs.writeFileSync(path.join(root, 'topic.md'), body);
    git('add', 'topic.md');
    fs.writeFileSync(path.join(root, 'topic.md'), '# Worktree\n');
    await checkStaged(root);
  };
  await staged('---\nupdated: 2000-01-01\n---\n\n# Topic\n\n[Topic details](existing.md#existing)\n');
  await assert.rejects(staged('# Topic\n\n##Broken\n'), /MD018/);
  await assert.rejects(staged('---\nupdated: 2026-02-31\n---\n\n# Topic\n'), /invalid updated date/);
  await assert.rejects(staged('# Topic\n\n[Topic details](absent.md)\n'), /missing or external local target/);
  await assert.rejects(staged('# Topic\n\n[Topic details](#missing)\n'), /missing heading anchor/);
});

test('staged ESLint reads the index for both source and config', async t => {
  const { root, git } = repository(t);
  const config = path.join(root, 'eslint.config.mjs');
  fs.writeFileSync(config, "export default [{ rules: { 'no-debugger': 'error' } }];\n");
  fs.writeFileSync(path.join(root, 'other.js'), 'debugger;\n');
  git('add', '.'); git('commit', '-m', 'eslint');
  fs.symlinkSync(path.resolve('node_modules'), path.join(root, 'node_modules'), 'dir');
  fs.writeFileSync(config, 'throw new Error("dirty config");\n');
  const file = path.join(root, 'script.js');
  fs.writeFileSync(file, 'export const ok = true;\n');
  git('add', 'script.js');
  fs.writeFileSync(file, 'debugger;\n');
  await checkStaged(root, { eslint: true });
  git('add', 'script.js');
  fs.writeFileSync(file, 'export const ok = false;\n');
  await assert.rejects(checkStaged(root, { eslint: true }), error => {
    assert.match(error.message, /ESLint[\s\S]*script\.js[\s\S]*no-debugger/);
    assert.doesNotMatch(error.message, /stuhelper-index-/);
    return true;
  });
});

test('staging a single locale does not require a complete app snapshot', async t => {
  const { root, git } = repository(t);
  fs.writeFileSync(path.join(root, 'locale-policy.yaml'), 'default: zh-CN\n');
  fs.mkdirSync(path.join(root, 'src/locales'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/locales/fr-FR.json'), '{"label":"Mode"}\n');
  git('add', '.');
  await checkStaged(root);
  fs.writeFileSync(path.join(root, 'src/App.vue'), '<template>你好</template>');
  git('add', 'src/App.vue');
  await assert.rejects(checkStaged(root), /User-facing text needs a locale key/);
});

test('staged i18n errors keep relative paths and do not hide other diagnostics', async t => {
  const { root, git } = repository(t);
  fs.mkdirSync(path.join(root, 'src/locales'), { recursive: true });
  fs.writeFileSync(path.join(root, 'locale-policy.yaml'), 'default: zh-CN\n');
  fs.writeFileSync(path.join(root, '.markdownlint-cli2.yaml'), "globs: ['**/*.md']\nignores: []\n");
  fs.writeFileSync(path.join(root, 'src/locales/en-US.json'), '{"title":"A","title":"B"}');
  fs.writeFileSync(path.join(root, 'src/locales/fr-FR.json'), '{"empty":""}');
  fs.writeFileSync(path.join(root, 'src/view.ts'), 'const title = ;');
  fs.writeFileSync(path.join(root, 'src/view.mjs'), 'export const broken = ;');
  fs.writeFileSync(path.join(root, 'z-fixture'), '-----BEGIN ' + 'PRIVATE KEY-----\n');
  fs.writeFileSync(path.join(root, 'z.gen.ts'), 'export const x = 1;');
  fs.writeFileSync(path.join(root, 'z.md'), '# Topic\n\n[Topic details](absent.md)\n');
  git('add', '.');
  await assert.rejects(checkStaged(root), error => {
    assert.ok(error instanceof AggregateError);
    assert.doesNotMatch(error.message, /stuhelper-index-/);
    assert.match(error.message, /Duplicate message in src\/locales\/en-US\.json/);
    assert.match(error.message, /src\/locales\/fr-FR\.json: Empty or non-text message/);
    assert.match(error.message, /src\/view\.ts: .*Unexpected token/);
    assert.match(error.message, /src\/view\.mjs: JavaScript syntax check failed/);
    assert.match(error.message, /z-fixture: private key material/);
    assert.match(error.message, /z\.gen\.ts: generated SDK file/);
    assert.match(error.message, /z\.md:3: missing or external local target/);
    return true;
  });
});

test('staged i18n skips __tests__ just like the full scan', async t => {
  const { root, git } = repository(t);
  fs.writeFileSync(path.join(root, 'locale-policy.yaml'), 'default: zh-CN\n');
  fs.mkdirSync(path.join(root, 'src/__tests__'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/__tests__/fixture.ts'), "message.error('保存失败')");
  git('add', '.');
  await checkStaged(root);
});

test('withIndex maps monorepo subpackage node_modules symlinks and tolerates force-staged node_modules files', async t => {
  const { root, git } = repository(t);
  fs.mkdirSync(path.join(root, 'node_modules/root-pkg'), { recursive: true });
  fs.mkdirSync(path.join(root, 'apps/web-antd/src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'apps/web-antd/node_modules/sub-pkg'), { recursive: true });
  fs.mkdirSync(path.join(root, 'packages/locales/src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'packages/locales/node_modules/loc-pkg'), { recursive: true });
  fs.writeFileSync(path.join(root, 'apps/web-antd/src/index.ts'), 'export const ok = 1;\n');
  fs.writeFileSync(path.join(root, 'packages/locales/src/index.ts'), 'export const locale = "zh-CN";\n');
  git('add', 'apps/web-antd/src/index.ts', 'packages/locales/src/index.ts');

  await withIndex(root, target => {
    assert.ok(fs.lstatSync(path.join(target, 'node_modules')).isSymbolicLink());
    assert.ok(fs.lstatSync(path.join(target, 'apps/web-antd/node_modules')).isSymbolicLink());
    assert.ok(fs.lstatSync(path.join(target, 'packages/locales/node_modules')).isSymbolicLink());
  }, { eslint: true });

  // Force-staging a file inside node_modules must not crash symlinkSync with EEXIST.
  fs.writeFileSync(path.join(root, 'apps/web-antd/node_modules/forced.json'), '{"ok":true}\n');
  git('add', '-f', 'apps/web-antd/node_modules/forced.json');
  await withIndex(root, target => {
    assert.ok(fs.existsSync(path.join(target, 'apps/web-antd/node_modules/forced.json')));
  }, { eslint: true });
});

test('staged command forwards --glossary and blocks isolated manual edits to generated SDKs', async t => {
  const { root, git } = repository(t);
  fs.writeFileSync(path.join(root, '.markdownlint-cli2.yaml'), "globs: ['**/*.md']\nignores: ['**/node_modules/**']\n");
  fs.mkdirSync(path.join(root, 'docs/spec'), { recursive: true });
  const today = '2000-01-01';
  fs.writeFileSync(path.join(root, 'docs/spec/a.md'), `---\ntype: spec\nstatus: InReview\nupdated: ${today}\n---\n\n# 资格\n\n使用旧词学员资格。\n`);
  const glossary = path.join(root, 'external-glossary.md');
  fs.writeFileSync(glossary, '| 术语 | 定义 | 字段 | 范围 | 替代表述 |\n| 有效校园资格 | definition | field | scope | 学员资格 |\n');
  git('add', '.markdownlint-cli2.yaml', 'external-glossary.md');
  git('commit', '-m', 'settings');
  git('add', 'docs/spec/a.md');
  fs.writeFileSync(glossary, '');

  const cli = fileURLToPath(new URL('../bin/stuhelper-check.mjs', import.meta.url));
  const termFail = spawnSync(process.execPath, [cli, 'staged', '--glossary', glossary], { cwd: root, encoding: 'utf8' });
  assert.equal(termFail.status, 1);
  assert.match(termFail.stderr, /use standard term "有效校园资格"/);

  // Clean docs, commit generated SDK, then stage a manual edit to *.gen.go alone.
  fs.writeFileSync(path.join(root, 'docs/spec/a.md'), `---\ntype: spec\nstatus: InReview\nupdated: ${today}\n---\n\n# 资格\n\n使用有效校园资格。\n`);
  fs.mkdirSync(path.join(root, 'sdk'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sdk/api.gen.go'), '// Code generated by oapi-codegen DO NOT EDIT.\npackage sdk\n');
  git('add', '.markdownlint-cli2.yaml', 'docs/spec/a.md', 'sdk/api.gen.go');
  git('commit', '-m', 'docs and sdk');

  fs.writeFileSync(path.join(root, 'sdk/api.gen.go'), '// Code generated by oapi-codegen DO NOT EDIT.\npackage sdk\n\nvar Bad = 1\n');
  git('add', 'sdk/api.gen.go');
  await assert.rejects(checkStaged(root), /generated file modified without corresponding contract or generator update/);
});

test('a deletion-only index has no files to check', async t => {
  const { root, git } = repository(t);
  git('rm', 'data.json');
  await checkStaged(root);
  assert.equal(git('status', '--porcelain').trimEnd(), 'D  data.json');
});

test('private names on dangling links fail before their targets are inspected', async t => {
  const { root, git } = repository(t);
  fs.symlinkSync('missing-fixture', path.join(root, '.env'));
  git('add', '-f', '.env');
  const { checkRepository } = await import('./repository.mjs');
  assert.throws(() => checkRepository(root), /\.env: runtime/);
  await assert.rejects(checkStaged(root), /\.env: runtime/);
  assert.equal(fs.readlinkSync(path.join(root, '.env')), 'missing-fixture');
});
test('staged executable binary and renamed armored private material are distinguished', async t => {
  const { root, git } = repository(t);
  fs.writeFileSync(path.join(root, 'module.wasm'), Buffer.from([0, 97, 115, 109]), { mode: 0o755 });
  git('add', 'module.wasm');
  await checkStaged(root);
  const header = '-----BEGIN PGP ' + 'PRIVATE KEY BLOCK-----';
  const content = 'x'.repeat(65525) + '\n' + header + '\n';
  fs.writeFileSync(path.join(root, 'fixture-data'), content);
  git('add', 'fixture-data');
  await assert.rejects(checkStaged(root), /fixture-data: private key material/);
});

test('staged snapshots map linked node_modules and skip unrelated directory links', async t => {
  const { root, git } = repository(t);
  const modules = fs.mkdtempSync(path.join(os.tmpdir(), 'stuhelper-dependencies-'));
  t.after(() => fs.rmSync(modules, { recursive: true, force: true }));
  fs.writeFileSync(path.join(modules, 'installed'), 'ok');
  fs.symlinkSync(modules, path.join(root, 'node_modules'), 'dir');
  fs.symlinkSync(root, path.join(root, 'loop'), 'dir');
  fs.writeFileSync(path.join(root, 'file.js'), 'export const tracked = true;');
  git('add', 'file.js');
  await withIndex(root, target => assert.deepEqual(fs.readdirSync(target), ['file.js']));
  await withIndex(root, target => {
    assert.equal(fs.readFileSync(path.join(target, 'node_modules/installed'), 'utf8'), 'ok');
    assert.equal(fs.existsSync(path.join(target, 'loop')), false);
  }, { eslint: true });
});
