import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import YAML from 'yaml';

const workflow = YAML.parse(fs.readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
const action = YAML.parse(fs.readFileSync(new URL('../actions/release-assets/action.yml', import.meta.url), 'utf8'));
const build = action.runs.steps.find(step => step.name === 'Build fixed source');

test('the tooling release tag agrees with the package version', () => {
  const ci = YAML.parse(fs.readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'));
  const verify = ci.jobs.check.steps.find(step => step.name === 'Verify package version matches the release tag');
  assert.deepEqual(ci.on.push.tags, ['v*.*.*']);
  assert.match(verify.if, /refs\/tags\//);
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const [tag, status] of [[`v${version}`, 0], ['v0.0.0', 1]]) {
    assert.equal(spawnSync('bash', ['-c', verify.run], { env: { ...process.env, GITHUB_REF_NAME: tag } }).status, status);
  }
});

test('release passes tag and actual commit to the source builder and refuses failed builds', t => {
  const privateWorkflow = YAML.parse(fs.readFileSync(new URL('../.github/workflows/release-private.yml', import.meta.url), 'utf8'));
  for (const value of [workflow, privateWorkflow]) {
    const { build, publish } = value.jobs;
    assert.equal(value.permissions.contents, 'read');
    assert.equal(build.permissions?.contents ?? value.permissions.contents, 'read');
    assert.match(build.if, /github.event_name != 'pull_request_target'/);
    assert.equal(publish.needs, 'build');
    assert.equal(publish.if, "needs.build.outputs.publish-assets == 'true'");
    assert.equal(build.outputs['publish-assets'], '${{ steps.build.outputs.publish-assets }}');
    assert.equal(value.on.workflow_call.outputs['publish-assets'].value, '${{ jobs.build.outputs.publish-assets }}');
    assert.deepEqual(publish['runs-on'], build['runs-on']);
    assert.equal(publish.environment, 'release');
    assert.equal(publish.permissions.contents, 'write');
    const upload = build.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
    assert.equal(upload.with['retention-days'], 1);
    const receipt = build.steps.find(step => step.name === 'Record release build checksums');
    assert.equal(receipt.env.ARTIFACT_ID, '${{ steps.artifact.outputs.artifact-id }}');
    assert.equal(receipt.env.ARTIFACT_DIGEST, '${{ steps.artifact.outputs.artifact-digest }}');
    assert.match(receipt.run, /release-output\/SHA256SUMS/);
    const download = publish.steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
    assert.equal(download.with['artifact-ids'], '${{ needs.build.outputs.artifact-id }}');
    assert.deepEqual(publish.steps.filter(step => step.uses?.startsWith('actions/checkout@')).map(step => step.with.repository), ['${{ steps.tooling.outputs.repository }}']);
    assert.ok(!build.steps.some(step => step.uses?.includes('/publish-release-assets')));
    assert.ok(publish.steps.some(step => step.uses === './.stuhelper-release-tools/actions/publish-release-assets'));
    const steps = build.steps;
    const checkout = steps.find(step => step.with?.path === '.stuhelper-release-tools');
    assert.equal(checkout.with.ref, '${{ steps.tooling.outputs.sha }}');
    assert.equal(steps[0].with.ref, '${{ inputs.version }}');
    assert.equal(steps.find(step => step.uses === './.stuhelper-release-tools/actions/release-assets').with.application, '${{ inputs.application }}');
  }
  assert.ok(!action.runs.steps.some(step => step.uses?.startsWith('actions/checkout@')));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stuhelper-release-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  fs.mkdirSync(path.join(directory, 'adapters/scripts'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'runtime'));
  fs.mkdirSync(path.join(directory, 'bin'));
  fs.mkdirSync(path.join(directory, '.stuhelper-release-tools'));
  fs.writeFileSync(path.join(directory, '.stuhelper-release-tools/checkout-marker'), 'shared workflow checkout');
  fs.writeFileSync(path.join(directory, 'adapters/scripts/prepare-oracle-driver.py'), 'import os\nfrom pathlib import Path\nPath(os.environ["RUNNER_TEMP"], "prepared").touch()\n');
  fs.writeFileSync(path.join(directory, 'adapters/scripts/build-oracle-sync.sh'), 'set -eu\ntest -f "$RUNNER_TEMP/prepared"\ntest -z "$(git status --porcelain)"\nmkdir -p .tools/driver-cache\ntouch .tools/driver-cache/generated\nchmod a-w .tools/driver-cache\nprintf "%s\\n%s\\n" "$1" "$2" > "$RUNNER_TEMP/build-arguments"\nexit 23\n');
  fs.writeFileSync(path.join(directory, 'bin/gh'), '#!/bin/sh\ntouch "$RUNNER_TEMP/unverified-upload"\n', { mode: 0o755 });
  execFileSync('git', ['init', '-q'], { cwd: directory });
  execFileSync('git', ['add', 'adapters/scripts'], { cwd: directory });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'synthetic source'], { cwd: directory });
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: directory, encoding: 'utf8' }).trim();
  const runtime = path.join(directory, 'runtime');
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', build.run], {
    cwd: directory,
    env: { ...process.env, PATH: `${path.join(directory, 'bin')}:${process.env.PATH}`, APPLICATION: 'verification', VERSION: 'v9.8.7', RUNNER_TEMP: runtime },
    encoding: 'utf8',
  });
  assert.equal(result.status, 23, result.stderr);
  assert.deepEqual(fs.readFileSync(path.join(runtime, 'build-arguments'), 'utf8').trim().split('\n'), [path.join(runtime, 'release-payload/stuhelper-oracle-sync'), `v9.8.7@${revision}`]);
  assert(!fs.existsSync(path.join(runtime, 'unverified-upload')));
  assert.deepEqual(fs.readdirSync(path.join(runtime, 'release-output')), []);
  assert.equal(execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: directory, encoding: 'utf8' }).match(/^worktree /gm)?.length, 1);
});

test('consolidated verification release builds adapter tools from adapters/ subdirectory', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stuhelper-release-verification-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  fs.mkdirSync(path.join(directory, 'adapters/scripts'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'runtime'));
  fs.mkdirSync(path.join(directory, 'bin'));
  fs.writeFileSync(path.join(directory, 'LICENSE'), 'fixture license');
  fs.writeFileSync(path.join(directory, 'adapters/scripts/prepare-oracle-driver.py'), 'import os\nfrom pathlib import Path\nPath(os.environ["RUNNER_TEMP"], "prepared").touch()\n');
  fs.writeFileSync(path.join(directory, 'adapters/scripts/build-oracle-sync.sh'), `#!/bin/bash
set -eu
test -f "$RUNNER_TEMP/prepared"
cat > "$1" <<EOF
#!/bin/sh
echo '{"source_version":"'"$2"'"}'
EOF
chmod +x "$1"
touch "$(dirname "$1")/school-project"
chmod +x "$(dirname "$1")/school-project"
`);
  execFileSync('git', ['init', '-q'], { cwd: directory });
  execFileSync('git', ['add', 'LICENSE', 'adapters/scripts'], { cwd: directory });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'consolidated verification'], { cwd: directory });
  const runtime = path.join(directory, 'runtime');
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', build.run], {
    cwd: directory,
    env: {
      ...process.env,
      PATH: `${path.join(directory, 'bin')}:${process.env.PATH}`,
      APPLICATION: 'verification',
      VERSION: 'v0.2.0',
      RUNNER_TEMP: runtime,
      GITHUB_REPOSITORY: 'StuHelper/stuhelper-verification',
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert(fs.existsSync(path.join(runtime, 'release-output/stuhelper-verification-v0.2.0-linux-amd64.tar.gz')));
  assert(fs.existsSync(path.join(runtime, 'release-output/SHA256SUMS')));
});

for (const [application, defect] of [
  ['backend', 'missing entry'], ['web', 'empty dist'], ['admin', 'empty dist'],
  ['web', 'directory as entry'], ['verification', 'incorrect version'], ['verification', 'multiple versions'],
]) {
  test(application + ' rejects ' + defect + ' before archiving', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'payload-check-'));
    t.after(() => fs.rmSync(root, { recursive: true }));
    for (const dir of ['bin', 'adapters/scripts', 'dist', 'apps/web-antd/dist']) fs.mkdirSync(path.join(root, dir), { recursive: true });
    for (const name of ['pnpm', 'gh']) fs.writeFileSync(path.join(root, 'bin', name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'adapters/scripts/prepare-oracle-driver.py'), '');
    fs.writeFileSync(path.join(root, 'adapters/scripts/build-oracle-sync.sh'), `printf '%s\\n' '#!/bin/sh' 'echo "{\\"source_version\\":\\"wrong\\"}"' > "$1"\nchmod +x "$1"\n`);
    if (defect === 'directory as entry') fs.mkdirSync(path.join(root, 'dist/index.html'));
    if (defect === 'multiple versions') {
      fs.writeFileSync(path.join(root, 'adapters/scripts/build-oracle-sync.sh'), `#!/bin/bash
cat > "$1" <<EOF
#!/bin/sh
echo '{"source_version":"other"}'
echo '{"source_version":"$2"}'
EOF
chmod +x "$1"`);
    }
    fs.writeFileSync(path.join(root, 'LICENSE'), 'fixture');
    execFileSync('git', ['init', '-q'], { cwd: root });
    if (application === 'verification') execFileSync('git', ['add', 'adapters/scripts'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd: root });
    const result = spawnSync('bash', ['-c', build.run], { cwd: root, encoding: 'utf8',
      env: { PATH: root + '/bin:' + process.env.PATH, APPLICATION: application, VERSION: 'v1.2.3', RUNNER_TEMP: root } });
    assert.notEqual(result.status, 0);
    assert.deepEqual(fs.readdirSync(path.join(root, 'release-output')), []);
  });
}

test('rebuilding one source emits identical release files across runs', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'valid-payload-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  for (const dir of ['dist', 'bin', 'first', 'second']) fs.mkdirSync(path.join(root, dir));
  fs.writeFileSync(path.join(root, 'dist/index.html'), '<main>fixture</main>');
  fs.writeFileSync(path.join(root, 'LICENSE'), 'fixture license');
  fs.writeFileSync(path.join(root, 'bin/pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'bin/gh'), '#!/bin/sh\nexit 17\n', { mode: 0o755 });
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd: root });
  const rebuild = (directory, run) => {
    const result = spawnSync('bash', ['-c', build.run], { cwd: root, encoding: 'utf8', env: {
      PATH: root + '/bin:' + process.env.PATH, APPLICATION: 'web', VERSION: 'v1.2.3', RUNNER_TEMP: path.join(root, directory),
      GITHUB_REPOSITORY: 'fixture/web', GITHUB_SERVER_URL: 'https://example.invalid', GITHUB_RUN_ID: run,
    } });
    assert.equal(result.status, 0, result.stderr);
    return path.join(root, directory, 'release-output');
  };
  const first = rebuild('first', '1');
  fs.utimesSync(path.join(root, 'dist/index.html'), 3400, 3400);
  fs.chmodSync(path.join(root, 'dist/index.html'), 0o600);
  const second = rebuild('second', '2');
  for (const name of fs.readdirSync(first)) {
    assert.deepEqual(fs.readFileSync(path.join(first, name)), fs.readFileSync(path.join(second, name)), name);
  }
  const archive = path.join(second, 'stuhelper-web-v1.2.3.tar.gz');
  assert.equal(execFileSync('tar', ['-xOzf', archive, './index.html'], { encoding: 'utf8' }), '<main>fixture</main>');
});

test('release verifies annotated tag ancestry before packaging', t => {
  const verifyTag = action.runs.steps.find(step => step.name === 'Verify source tag');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stuhelper-release-full-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgSign', 'false');
  git('config', 'tag.gpgSign', 'false');
  fs.mkdirSync(path.join(directory, 'cmd/backend'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'cmd/backend/main.go'), 'package main\nfunc main() {}\n');
  fs.writeFileSync(path.join(directory, 'LICENSE'), 'AGPL-3.0-only\n');
  git('add', '.');
  git('commit', '-qm', 'release source');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('tag', '-a', 'v1.2.0', '-m', 'annotated release');
  git('update-ref', 'refs/tags/v1.2.1', 'HEAD');

  assert.equal(spawnSync('bash', ['-c', verifyTag.run], { cwd: directory, env: { ...process.env, APPLICATION: 'backend', VERSION: 'v1.2.0' }, encoding: 'utf8' }).status, 0);
  assert.notEqual(spawnSync('bash', ['-c', verifyTag.run], { cwd: directory, env: { ...process.env, APPLICATION: 'backend', VERSION: 'v1.2.1' }, encoding: 'utf8' }).status, 0);

});

test('only the exact annotated delivery marker suppresses GitHub Release publication', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'release-delivery-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: directory, stdio: 'ignore' });
  git('init', '-q');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture');
  const delivery = action.runs.steps.find(step => step.id === 'delivery');
  for (const [message, enabled] of [['standard', true], ['Release-Assets: actions-only extra', true], ['Release-Assets: actions-only', false]]) {
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'tag', '-fa', 'v1.2.3', '-m', 'fixture', '-m', message);
    const output = path.join(directory, 'output');
    fs.writeFileSync(output, '');
    const result = spawnSync('bash', ['-c', delivery.run], {
      cwd: directory, encoding: 'utf8', env: { ...process.env, VERSION: 'v1.2.3', GITHUB_OUTPUT: output },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(output, 'utf8'), `publish-assets=${enabled}\n`);
  }
});

test('production Admin build uses the application env file and checks generated asset paths', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-release-base-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const app = path.join(directory, 'apps/web-antd');
  for (const entry of ['apps/web-antd/dist', 'bin', 'runtime', 'bad-runtime']) fs.mkdirSync(path.join(directory, entry), { recursive: true });
  fs.writeFileSync(path.join(directory, 'LICENSE'), 'fixture license');
  fs.writeFileSync(path.join(directory, 'bin/pnpm'), `#!/bin/sh
set -eu
if [ "$*" = 'run build' ]; then
  grep -Fxq VITE_BASE=/admin/ apps/web-antd/.env.production.local
  printf '<script src="/admin/_app.config.js"></script><script type="module" crossorigin src="%s/jse/example.js"></script><link rel="stylesheet" href="/admin/css/example.css">' "$ASSET_PREFIX" > apps/web-antd/dist/index.html
fi
`, { mode: 0o755 });
  execFileSync('git', ['init', '-q'], { cwd: directory });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd: directory });
  const run = (runtime, prefix) => spawnSync('bash', ['-c', build.run], {
    cwd: directory, encoding: 'utf8', env: { ...process.env, PATH: `${directory}/bin:${process.env.PATH}`,
      APPLICATION: 'admin', VERSION: 'v1.2.3', GITHUB_REPOSITORY: 'fixture/admin',
      PUBLISH_RELEASE_ASSETS: 'false', ASSET_PREFIX: prefix,
      RUNNER_TEMP: path.join(directory, runtime) },
  });
  const valid = run('runtime', '/admin');
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(fs.readFileSync(path.join(directory, 'runtime/release-output/BUILD-INFO.txt'), 'utf8'), /VITE_BASE: \/admin\//);
  fs.unlinkSync(path.join(app, '.env.production.local'));
  const invalid = run('bad-runtime', '');
  assert.notEqual(invalid.status, 0);
  assert.deepEqual(fs.readdirSync(path.join(directory, 'bad-runtime/release-output')), []);
});

test('single-package root Admin build writes root env file and verifies /admin/ asset paths', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-single-pkg-base-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const entry of ['dist', 'bin', 'runtime', 'bad-runtime', 'empty-runtime']) fs.mkdirSync(path.join(directory, entry), { recursive: true });
  fs.writeFileSync(path.join(directory, 'LICENSE'), 'fixture license');
  fs.writeFileSync(path.join(directory, 'bin/pnpm'), `#!/bin/sh
set -eu
if [ "$*" = 'run setup' ]; then
  echo 'single-package admin must not require a setup script' >&2
  exit 1
fi
if [ "$*" = 'run build' ]; then
  if [ "$ASSET_PREFIX" = 'empty' ]; then
    rm -f dist/index.html
    exit 0
  fi
  grep -Fxq VITE_BASE=/admin/ .env.production.local
  printf '<script type="module" crossorigin src="%s/assets/index.js"></script><link rel="stylesheet" href="/admin/assets/index.css">' "$ASSET_PREFIX" > dist/index.html
fi
`, { mode: 0o755 });
  execFileSync('git', ['init', '-q'], { cwd: directory });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd: directory });
  const run = (runtime, prefix) => spawnSync('bash', ['-c', build.run], {
    cwd: directory, encoding: 'utf8', env: {
      ...process.env, PATH: `${directory}/bin:${process.env.PATH}`,
      APPLICATION: 'admin', VERSION: 'v1.2.3', GITHUB_REPOSITORY: 'fixture/admin',
      PUBLISH_RELEASE_ASSETS: 'false', ASSET_PREFIX: prefix,
      RUNNER_TEMP: path.join(directory, runtime),
    },
  });
  const valid = run('runtime', '/admin');
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(fs.readFileSync(path.join(directory, 'runtime/release-output/BUILD-INFO.txt'), 'utf8'), /VITE_BASE: \/admin\//);
  const archive = path.join(directory, 'runtime/release-output/stuhelper-admin-v1.2.3.tar.gz');
  assert.match(execFileSync('tar', ['-xOzf', archive, './index.html'], { encoding: 'utf8' }), /\/admin\/assets\/index\.js/);
  fs.unlinkSync(path.join(directory, '.env.production.local'));
  const invalid = run('bad-runtime', '');
  assert.notEqual(invalid.status, 0);
  assert.deepEqual(fs.readdirSync(path.join(directory, 'bad-runtime/release-output')), []);
  fs.unlinkSync(path.join(directory, '.env.production.local'));
  const empty = run('empty-runtime', 'empty');
  assert.notEqual(empty.status, 0);
  assert.deepEqual(fs.readdirSync(path.join(directory, 'empty-runtime/release-output')), []);
});
