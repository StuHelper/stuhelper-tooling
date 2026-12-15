import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkDocs, siteSlug } from './check-docs.mjs';
import { lintMarkdown } from './lint-markdown.mjs';

function fixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stuhelper-docs-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  files['.markdownlint-cli2.yaml'] = "globs: ['**/*.md']\nignores: ['**/node_modules/**']\n";
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}
const doc = (body, type = 'spec', date = '2026-10-23', status = 'InReview') =>
  `---\ntype: ${type}\nstatus: ${status}\nupdated: ${date}\n---\n\n${body}\n`;

test('valid reference links, Chinese headings and duplicate anchors resolve', (t) => {
  const root = fixture(t, {
    'docs/spec/README.md': doc('# 索引\n\n[主题][topic]\n\n[topic]: behavior.md#行为_1'),
    'docs/spec/behavior.md': doc('# 行为\n\n## 行为'),
  });
  assert.deepEqual(checkDocs(root).errors, []);
});

test('wrong location type, invalid date and status fail', (t) => {
  const root = fixture(t, { 'docs/spec/a.md': doc('# 内容', 'design', '2026-02-30', 'Done') });
  const errors = checkDocs(root).errors.join('\n');
  assert.match(errors, /type does not match/);
  assert.match(errors, /invalid updated date/);
  assert.match(errors, /invalid document status/);
});

test('a moved document or missing anchor is not accepted', (t) => {
  const root = fixture(t, {
    'docs/spec/a.md': doc('# 内容\n\n[旧文档](old.md) [锚点](b.md#不存在)'),
    'docs/spec/b.md': doc('# 存在'),
  });
  const errors = checkDocs(root).errors.join('\n');
  assert.match(errors, /missing or external local target/);
  assert.match(errors, /missing heading anchor/);
});

test('templates and code examples allow placeholders, ordinary prose does not', (t) => {
  const root = fixture(t, {
    'docs/spec/TEMPLATE.md': doc('# 模板\n\nTODO: 填写', 'spec', 'YYYY-MM-DD', 'Draft'),
    'docs/spec/a.md': doc('# 示例\n\n`TODO: literal`\n\n```text\nYYYY-MM-DD\n```'),
    'docs/spec/b.md': doc('# 未完成\n\nTODO: 填写'),
  });
  assert.deepEqual(checkDocs(root).errors, ['docs/spec/b.md:9: unfilled prose placeholder']);
});

test('broken links, placeholders and alias violations report exact 1-based line numbers across softbreaks', (t) => {
  const root = fixture(t, {
    'docs/spec/a.md': doc('# 规格\n\n第一行正文\n第二行含 [断链](absent.md)\n第三行含旧词有效学生资格\n第四行含 TODO: 补全'),
  });
  fs.writeFileSync(path.join(root, 'glossary.md'), '| 术语 | 定义 | 字段 | 范围 | 替代表述 |\n| 有效校园资格 | definition | field | scope | 有效学生资格 |\n');
  const errors = checkDocs(root, { glossary: 'glossary.md' }).errors;
  assert.deepEqual(errors, [
    'docs/spec/a.md:12: unfilled prose placeholder',
    'docs/spec/a.md:11: use standard term "有效校园资格" instead of "有效学生资格"',
    'docs/spec/a.md:10: missing or external local target: absent.md',
  ]);
});

test('ignored dependencies are not parsed and links cannot escape repository', (t) => {
  const root = fixture(t, {
    'node_modules/docs/broken.md': '[missing](absent.md)',
    'docs/spec/a.md': doc('# 内容\n\n[越界](../../../outside.md)'),
  });
  const result = checkDocs(root);
  assert.equal(result.count, 1);
  assert.match(result.errors[0], /missing or external local target/);
});

test('frontmatter is optional but invalid, duplicate and unclosed YAML fail anywhere', t => {
  const root = fixture(t, {
    'docs/spec/a.md': '# 无元信息',
    'docs/spec/b.md': '---\ntype: spec\ntype: design\n---\n\n# 内容',
    'README.md': '---\ntitle: [invalid\n---\n# 内容',
    'other.md': '---\nupdated: 2000-01-01\n# 没有结束标记',
  });
  assert.deepEqual(checkDocs(root).errors, [
    'README.md: invalid YAML metadata',
    'docs/spec/b.md: invalid YAML metadata',
    'other.md: invalid YAML metadata',
  ]);
});

test('format checks enforce rules while respecting the PR template exception', async (t) => {
  const root = fixture(t, {
    '.github/pull_request_template.md': '## Changes\n\nDescribe the changes.\n',
    'docs/spec/a.md': doc('# 标题\n\n$C_L$\n\n- item\n'),
    'README.md': '# Title\n\n##Missing space\n',
  });
  fs.appendFileSync(path.join(root, '.markdownlint-cli2.yaml'),
    "overrides:\n  - filter: ['.github/pull_request_template.md']\n    config: {MD041: false}\n    combine: merge\n");
  const errors = (await lintMarkdown(root)).join('\n');
  assert.match(errors, /MD018/);
  assert.doesNotMatch(errors, /MD041/);
});


test('site slugs match Unicode punctuation, empty and numbered duplicate headings', () => {
  const anchors = new Set();
  const headings = ['行为', '行为', '行为_1', '!!!', '!!!', 'A & B', 'Café', 'ＡＢＣ'];
  const actual = headings.map(text => { const id = siteSlug(text, anchors); anchors.add(id); return id; });
  assert.deepEqual(actual, ['行为', '行为_1', '行为_2', '_1', '_2', 'a-b', 'café', 'ａｂｃ']);
});

test('site duplicate anchors reject GitHub-only suffixes', (t) => {
  const root = fixture(t, {
    'docs/spec/a.md': doc('# 行为\n\n## 行为\n\n[错误](#行为-1)'),
  });
  assert.match(checkDocs(root).errors.join('\n'), /missing heading anchor/);
});

test('only the five categories are valid, including nested topics', (t) => {
  const root = fixture(t, {
    'docs/random/a.md': doc('# 内容', 'random'),
    'docs/spec/topic/a.md': doc('# 内容', 'topic'),
    'docs/spec/topic/b.md': doc('# 内容', 'spec'),
  });
  const errors = checkDocs(root).errors;
  assert.equal(errors.length, 2);
  assert(errors.every(error => error.includes('type does not match')));
});

test('only the first matching Markdown override is applied', async (t) => {
  const root = fixture(t, { 'README.md': '## Content\n' });
  fs.appendFileSync(path.join(root, '.markdownlint-cli2.yaml'),
    "overrides:\n  - filter: ['README.md']\n    config: {MD041: false}\n    combine: merge\n  - filter: ['**/*.md']\n    config: {MD041: true}\n    combine: merge\n");
  assert.doesNotMatch((await lintMarkdown(root)).join('\n'), /MD041/);
});


test('standard terminology rejects old aliases but accepts code identifiers', (t) => {
  const root = fixture(t, { 'docs/spec/a.md': doc('# 资格\n\n有效学生资格与 `学生认证通过`') });
  fs.writeFileSync(path.join(root, 'glossary.md'), '| 术语 | 定义 | 字段 | 范围 | 替代表述 |\n| 有效校园资格 | definition | field | scope | 有效学生资格 |\n');
  const errors = checkDocs(root, { glossary: 'glossary.md' }).errors;
  assert.equal(errors.length, 1);
  assert.match(errors[0], /use standard term/);
});

test('standalone repositories enforce built-in standard terms and reject mutable archived repo links', (t) => {
  const root = fixture(t, {
    'README.md': [
      '# 子仓说明',
      '',
      '需要有效学生资格并绑定网盘。',
      '',
      '[旧分支](https://github.com/StuHelper/stuhelper-media/blob/develop/docs/spec/media.md)',
      '[历史提交](https://github.com/StuHelper/stuhelper-storage-bhpan/blob/0a4ab1d46e38d793d82d917be8f4b266d20f89c9/docs/development/bhpan.md)',
    ].join('\n'),
  });
  const errors = checkDocs(root).errors;
  assert.deepEqual(errors, [
    'README.md:3: use standard term "有效校园资格" instead of "有效学生资格"',
    'README.md:3: use standard term "云盘" instead of "网盘"',
    'README.md:5: archived repository branch link: https://github.com/StuHelper/stuhelper-media/blob/develop/docs/spec/media.md',
  ]);
});

test('repository GitHub links validate files and GitHub anchors locally', (t) => {
  const root = fixture(t, {
    'mkdocs.yml': 'repo_url: https://github.com/StuHelper/example\nnav:\n  - Topic: spec/a.md\n',
    'docs/spec/a.md': doc('# 行为\n\n## 行为\n\n[有效](https://github.com/StuHelper/example/blob/develop/docs/spec/a.md#行为-1) [错误](https://github.com/StuHelper/example/blob/develop/gone.md)'),
  });
  const errors = checkDocs(root).errors;
  assert.equal(errors.length, 1);
  assert.match(errors[0], /missing or external local target/);
});

test('new topics must appear in both category index and site navigation', (t) => {
  const root = fixture(t, {
    'mkdocs.yml': 'nav:\n  - Index: spec/README.md\n',
    'docs/spec/README.md': doc('# 索引'),
    'docs/spec/a.md': doc('# 新主题'),
  });
  const errors = checkDocs(root).errors.join('\n');
  assert.match(errors, /missing topic a.md/);
  assert.match(errors, /missing navigation spec\/a.md/);
});


test('long paragraphs and technical terms do not block documentation', t => {
  const root = fixture(t, {
    'README.md': '# 基线\n\n' + '传感器与控制器构成闭环。'.repeat(60) + '\n\n| 名称 |\n| --- |\n| 底座 |\n',
  });
  assert.deepEqual(checkDocs(root).errors, []);
});

test('ADR numbers, scenario IDs and index descriptions reject copy errors', t => {
  const root = fixture(t, {
    'docs/adr/README.md': doc('# 索引\n\n| 主题 | 内容 |\n| --- | --- |\n| [0001：A](0001-a.md) | 0001：A |\n| [0001：B](0001-b.md) | Different |', 'adr'),
    'docs/adr/0001-a.md': doc('# 0002：A', 'adr'),
    'docs/adr/0001-b.md': doc('# 0001：B', 'adr'),
    'docs/spec/a.md': doc('# A\n\n| 场景 | 结果 |\n| --- | --- |\n| AE-01 | A |'),
    'docs/spec/b.md': doc('# B\n\n| 场景 | 结果 |\n| --- | --- |\n| AE-01 | B |'),
  });
  const errors = checkDocs(root).errors.join('\n');
  assert.match(errors, /四位编号一致/);
  assert.match(errors, /ADR 编号 0001.*重复/);
  assert.match(errors, /场景编号 AE-01.*重复/);
  assert.match(errors, /不能重复标题/);
});

test('topic descriptions reject empty and whitespace-only cells', t => {
  const root = fixture(t, {
    'docs/spec/README.md': doc('# 索引\n\n| 主题 | 内容 |\n| --- | --- |\n| [A](a.md) | |\n| [B](b.md) |    |'),
    'docs/spec/a.md': doc('# A'),
    'docs/spec/b.md': doc('# B'),
  });
  assert.equal(checkDocs(root).errors.filter(error => error.includes('主题描述不能为空')).length, 2);
  fs.writeFileSync(path.join(root, 'docs/spec/README.md'), doc('# 索引\n\n| 主题 | 内容 |\n| --- | --- |\n| [A](a.md) | A 的接口规则 |\n| [B](b.md) | B 的验证步骤 |'));
  assert.deepEqual(checkDocs(root).errors, []);
});

test('updated is optional and checks the calendar date independently of Git history', t => {
  const root = fixture(t, {
    'docs/spec/a.md': '---\ntitle: Topic\n---\n# A',
    'docs/spec/b.md': '---\nupdated: 2000-02-29\n---\n# B',
    'README.md': '---\nupdated: 2099-01-01\n---\n# Future',
  });
  assert.deepEqual(checkDocs(root, { base: 'unknown-revision' }).errors, []);
  for (const date of ['2001-02-29', '2026-13-01', '2026-1-01', 'null', 'YYYY-MM-DD']) {
    fs.writeFileSync(path.join(root, 'README.md'), '---\nupdated: ' + date + '\n---\n# A');
    assert.deepEqual(checkDocs(root).errors, ['README.md: invalid updated date']);
  }
});

test('explicit glossary must exist and empty aliases, placeholders and separators are ignored', t => {
  const root = fixture(t, { 'README.md': '# 文档\n\n- 正文\n', 'terms.md': '| 术语 | Term | ID | 定义 | 替代表述 |\n| :--- | --- | --- | --- | ---- |\n| 甲 | A | a | 一 |   |\n| 乙 | B | b | 二 | -、—、无、  |\n' });
  assert.throws(() => checkDocs(root, { glossary: 'absent.md' }), /absent.md/);
  fs.symlinkSync('terms.md', path.join(root, 'selected.md'));
  assert.deepEqual(checkDocs(root, { glossary: 'selected.md' }).errors, []);
});
test('real YAML navigation accepts nested and quoted paths, and reports stale entries', t => {
  const root = fixture(t, { 'docs/spec/a.md': doc('# A\n\n[Missing](https://github.com/StuHelper/example/blob/develop/missing.md)'),
    'mkdocs.yml': "repo_url: 'https://github.com/StuHelper/example/'\nnav:\n  - Group:\n      - 'spec/a.md' # title optional\n      - Old: missing.md\n" });
  const errors = checkDocs(root).errors;
  assert.equal(errors.length, 2);
  assert.ok(errors.some(e => e.includes('missing or external local target')));
  assert.ok(errors.some(e => e.includes('missing.md') && e.startsWith('mkdocs.yml:')));
});

test('each table cell diagnostic uses its own source row', t => {
  const root = fixture(t, {
    'docs/spec/a.md': doc('# 规格\n\n| 名称 | 详情 |\n| --- | --- |\n| 第一项 | [失效](absent.md) |\n| 第二项 | TODO: 填写 |'),
  });
  assert.deepEqual(checkDocs(root).errors.sort(), [
    'docs/spec/a.md:11: missing or external local target: absent.md',
    'docs/spec/a.md:12: unfilled prose placeholder',
  ]);
});
