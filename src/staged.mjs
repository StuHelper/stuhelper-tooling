import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { gitMaxBuffer } from './git-options.mjs';
import { checkFile, privateMaterialErrors } from './repository.mjs';
import { checkGeneratedEdits, checkGeneratedHeader } from './contracts.mjs';
import { checkDocs } from './docs/check-docs.mjs';
import { lintMarkdown } from './docs/lint-markdown.mjs';
import { flatten, rawTextErrors, readCatalogue } from './i18n/check-i18n.mjs';

const git = (root, args) => execFileSync('git', args, {
  cwd: root, encoding: 'utf8', maxBuffer: gitMaxBuffer, stdio: ['ignore', 'pipe', 'pipe'],
});
const markdown = /\.(?:md|markdown)$/i;
const script = /\.(?:[cm]?js|ts|tsx|vue)$/;
const generated = /\.gen\.(?:[cm]?[jt]s|go)$/;
const lintConfig = '.markdownlint-cli2.yaml';

function writeIndexedFile(root, target, file) {
  const location = path.join(target, file);
  fs.mkdirSync(path.dirname(location), { recursive: true });
  const fd = fs.openSync(location, 'w');
  try {
    execFileSync('git', ['show', ':0:' + file, '--'], { cwd: root, stdio: ['ignore', fd, 'pipe'] });
  } finally {
    fs.closeSync(fd);
  }
}

function linkDependencies(root, target, files) {
  const directories = new Set();
  for (const file of files) {
    let dir = path.dirname(file);
    while (!directories.has(dir)) {
      directories.add(dir);
      dir = path.dirname(dir);
    }
  }
  for (const dir of directories) {
    const source = path.resolve(root, dir, 'node_modules');
    const link = path.join(target, dir, 'node_modules');
    if (!fs.existsSync(link) && fs.statSync(source, { throwIfNoEntry: false })?.isDirectory()) {
      fs.symlinkSync(source, link, 'dir');
    }
  }
}

export async function withIndex(root, action, { eslint, glossary } = {}) {
  const files = git(root, ['diff', '--cached', '--name-only', '--diff-filter=ACMRT', '-z']).split('\0').filter(Boolean);
  if (!files.length) return;

  const inputs = new Set(files);
  if (files.some(file => markdown.test(file))) {
    inputs.add(lintConfig);
    const terms = path.relative(root, path.resolve(root, glossary ?? 'docs/spec/terminology.md'));
    if (terms !== '..' && !terms.startsWith('../')) {
      inputs.add(terms);
      if (glossary) glossary = terms;
    } else if (glossary) glossary = path.resolve(root, glossary);
  }
  if (eslint && files.some(file => script.test(file))) {
    inputs.add('package.json');
    for (const ext of ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts']) inputs.add('eslint.config.' + ext);
  }
  const records = git(root, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', ...inputs, 'locale-policy.yaml']);
  const modes = new Map(records.split('\0').filter(Boolean).map(record => [record.slice(record.indexOf('\t') + 1), record.slice(0, 6)]));
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'stuhelper-index-'));
  const cleanup = () => fs.rmSync(target, { recursive: true, force: true });
  const onInterrupt = () => { cleanup(); process.exit(130); };
  const onTerminate = () => { cleanup(); process.exit(143); };
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onTerminate);
  try {
    const isRegular = file => modes.get(file)?.startsWith('100');
    for (const file of inputs) {
      if (isRegular(file)) writeIndexedFile(root, target, file);
    }
    const regular = files.filter(isRegular);
    const scripts = eslint ? regular.filter(file => script.test(file)) : [];
    if (scripts.length) linkDependencies(root, target, scripts);
    const errors = files.filter(file => !isRegular(file)).flatMap(privateMaterialErrors);
    return await action(target, { regular, modes, scripts, glossary, errors });
  } finally {
    process.removeListener('SIGINT', onInterrupt);
    process.removeListener('SIGTERM', onTerminate);
    cleanup();
  }
}

export async function checkStaged(root, options = {}) {
  await withIndex(root, async (target, { regular, modes, scripts, glossary, errors }) => {
    const relativePaths = text => text.replaceAll(target + path.sep, '');
    const staged = [];
    let docsEnabled = fs.existsSync(path.join(target, lintConfig));
    for (const file of regular) {
      const location = path.join(target, file);
      const violations = checkFile(file, location, modes.get(file) === '100755');
      errors.push(...violations);
      if (violations.length) {
        if (file === lintConfig || file === 'mkdocs.yml') docsEnabled = false;
        continue;
      }
      if (markdown.test(file)) staged.push(file);
      if (file.endsWith('.go')) {
        const source = fs.readFileSync(location, 'utf8');
        const formatted = spawnSync('gofmt', [], { input: source, encoding: 'utf8' });
        if (formatted.error) throw formatted.error;
        if (formatted.status !== 0) errors.push(`${file}: ${formatted.stderr.trim()}`);
        else if (formatted.stdout !== source) errors.push(`${file}: run gofmt before staging`);
      }
      if (file.endsWith('.mjs')) {
        const parsed = spawnSync(process.execPath, ['--check', location], { encoding: 'utf8' });
        if (parsed.status !== 0) errors.push(`${file}: JavaScript syntax check failed\n${relativePaths(parsed.stderr)}`);
      }
      if (generated.test(file)) errors.push(...checkGeneratedHeader(file, fs.readFileSync(location, 'utf8').slice(0, 1024)));
      if (modes.has('locale-policy.yaml')) {
        if (/(?:^|\/)locales\/.*\.json$/.test(file)) {
          try { flatten(readCatalogue(location, file)); }
          catch (error) { errors.push(error.message.includes(file) ? error.message : `${file}: ${error.message}`); }
        }
        if (/^src\/.*\.(?:vue|ts|wxml)$/.test(file) && !/\.(?:test|spec|d|gen)\.ts$/.test(file) && !/(?:^|\/)__tests__\//.test(file)) {
          try { errors.push(...rawTextErrors(file, fs.readFileSync(location, 'utf8'))); }
          catch (error) { errors.push(`${file}: ${error.message}`); }
        }
      }
    }
    if (regular.some(file => generated.test(file))) errors.push(...checkGeneratedEdits(regular));
    if (docsEnabled && staged.length) {
      const inIndex = file => Boolean(git(root, ['--literal-pathspecs', 'ls-files', '-z', '--', file]));
      errors.push(...await lintMarkdown(target, staged), ...checkDocs(target, { staged, inIndex, glossary }).errors);
    }
    if (errors.length) throw new AggregateError(errors, errors.join('\n'));
    if (scripts.length) {
      const checked = spawnSync(path.resolve(root, 'node_modules/.bin/eslint'),
        ['--max-warnings=0', '--no-warn-ignored', '--', ...scripts], { cwd: target, encoding: 'utf8' });
      if (checked.error) throw checked.error;
      if (checked.status !== 0) throw new Error(`Staged ESLint checks failed\n${relativePaths(checked.stdout + checked.stderr)}`);
    }
  }, options);
}
