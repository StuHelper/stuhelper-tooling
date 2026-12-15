import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import MarkdownIt from 'markdown-it';
import GithubSlugger from 'github-slugger';
import picomatch from 'picomatch';
import { parse as parseYaml } from 'yaml';

const markdown = new MarkdownIt();
const categories = new Set(['design', 'spec', 'development', 'guide', 'adr']);
const statuses = new Set(['Draft', 'InReview', 'Accepted', 'Rejected', 'Deprecated', 'Superseded', 'Archived']);
const placeholder = /YYYY-MM-DD|\{\{[^{}\n]+\}\}|<待填写>|\bTODO\s*[:：]/u;
const archivedRepos = new Set([
  'stuhelper-campus-adapters', 'stuhelper-favorites', 'stuhelper-information-query',
  'stuhelper-media', 'stuhelper-moderation', 'stuhelper-notifications',
  'stuhelper-qq-binding', 'stuhelper-search', 'stuhelper-storage-bhpan',
  'stuhelper-storage-contribution',
]);
const defaultAliases = [
  ['有效学生资格', '有效校园资格'],
  ['学生认证通过', '有效校园资格'],
  ['已认证学生', '有效校园资格'],
  ['网盘', '云盘'],
];
const posix = (value) => value.split(path.sep).join('/');

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function filesIn(root, candidates) {
  const config = parseYaml(fs.readFileSync(path.join(root, '.markdownlint-cli2.yaml'), 'utf8'));
  for (const key of ['globs', 'ignores']) {
    if (!Array.isArray(config[key]) || config[key].some((item) => typeof item !== 'string' || !item)) {
      throw new Error(`${key} must contain path patterns`);
    }
  }
  const includes = picomatch(config.globs.filter((item) => !item.startsWith('!')), { dot: true });
  const excludes = picomatch([...config.ignores, ...config.globs.filter((item) => item.startsWith('!')).map((item) => item.slice(1))], { dot: true });
  if (candidates) return candidates.filter(file => includes(file) && !excludes(file)).map(file => path.join(root, file)).sort();
  const walk = (directory) => fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name);
    const relative = posix(path.relative(root, target));
    if (entry.isSymbolicLink() || excludes(relative) || excludes(relative + '/')) return [];
    if (entry.isDirectory()) return walk(target);
    return entry.isFile() && includes(relative) ? [target] : [];
  });
  return walk(root).sort();
}

// Match Python-Markdown toc.slugify_unicode and its unique-ID suffixes.
export function siteSlug(text, anchors) {
  let value = text.replace(/[^\p{L}\p{N}_\s-]/gu, '').trim().toLowerCase().replace(/[-\s]+/gu, '-');
  while (!value || anchors.has(value)) {
    const suffix = value.match(/^(.*)_([0-9]+)$/u);
    value = suffix ? `${suffix[1]}_${Number(suffix[2]) + 1}` : `${value}_1`;
  }
  return value;
}

function parsedFile(file, siteDocument) {
  const source = fs.readFileSync(file, 'utf8');
  const frontmatter = source.match(/^---\r?\n([\s\S]*?)(?<=\n)---(?:\r?\n|$)/);
  const body = frontmatter ? source.slice(frontmatter[0].length) : source;
  const tokens = markdown.parse(body, {});
  const slugger = new GithubSlugger();
  const anchors = new Set();
  const githubAnchors = new Set();
  const links = [];
  const prose = [];
  const headings = [];
  const scenarios = [];
  const tableRows = [];
  const offset = frontmatter ? frontmatter[0].split('\n').length - 1 : 0;
  let row = null;
  let column = 0;
  tokens.forEach((token, index) => {
    const visible = children => (children ?? []).filter(child => ['text', 'code_inline', 'image', 'softbreak'].includes(child.type)).map(child => child.type === 'softbreak' ? ' ' : child.content).join('');
    if (token.type === 'tr_open') { row = { line: (token.map?.[0] ?? 0) + offset + 1, cells: [] }; column = 0; }
    if (token.type === 'td_open' || token.type === 'th_open') column++;
    if (token.type === 'tr_close' && row) { tableRows.push(row); row = null; }
    if (token.type === 'inline' && row) {
      const text = visible(token.children);
      row.cells.push({ text, link: token.children?.some(child => child.type === 'link_open') });
      const id = column === 1 && text.match(/^([A-Z][A-Z0-9]*(?:-[A-Z]+)*-\d+)(?:[：:]|\s|$)/)?.[1];
      if (id) scenarios.push({ id, line: row.line });
    }
    if (token.type === 'heading_open') {
      const text = (tokens[index + 1]?.children ?? [])
        .filter((child) => ['text', 'code_inline', 'image'].includes(child.type))
        .map((child) => child.content).join('');
      headings.push({ text, line: (token.map?.[0] ?? 0) + offset + 1, level: token.tag });
      const githubAnchor = slugger.slug(text);
      githubAnchors.add(githubAnchor);
      anchors.add(siteDocument ? siteSlug(text, anchors) : githubAnchor);
    }
    let currentLine = row?.line ?? ((token.map?.[0] ?? 0) + offset + 1);
    for (const child of token.children ?? []) {
      if (child.type === 'softbreak' || child.type === 'hardbreak') currentLine += 1;
      if (child.type === 'link_open') links.push({ href: child.attrGet('href'), line: currentLine });
      if (child.type === 'image') links.push({ href: child.attrGet('src'), line: currentLine });
      if (child.type === 'text') prose.push({ text: child.content, line: currentLine });
    }
  });
  return { source, frontmatter, anchors, githubAnchors, links, prose, headings, scenarios, tableRows };
}

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function checkDocs(directory, { glossary: suppliedGlossary, staged, inIndex } = {}) {
  const root = fs.realpathSync(directory);
  const errors = [];
  const cache = new Map();
  const read = (file) => {
    if (!cache.has(file)) cache.set(file, parsedFile(file, posix(path.relative(root, file)).startsWith('docs/')));
    return cache.get(file);
  };
  const files = filesIn(root, staged);
  const ownGlossary = path.join(root, 'docs/spec/terminology.md');
  const requested = suppliedGlossary === undefined ? ownGlossary : path.resolve(root, suppliedGlossary);
  const glossary = suppliedGlossary !== undefined || fs.existsSync(requested) ? fs.realpathSync(requested) : null;
  const scenarioOwners = new Map();
  const adrOwners = new Map();
  const aliases = glossary ? fs.readFileSync(glossary, 'utf8').split('\n').filter(line => line.startsWith('|')).flatMap(line => {
    const cells = line.split('|').map(cell => cell.trim());
    if (cells.length !== 7 || cells[5] === '替代表述' || /^:?-{3,}:?$/.test(cells[5])) return [];
    return cells[5].split('、').map(alias => alias.trim()).filter(alias => alias && !['-', '—', '无'].includes(alias)).map(alias => [alias, cells[1]]);
  }) : defaultAliases;
  const siteFile = path.join(root, 'mkdocs.yml');
  const siteConfig = fs.existsSync(siteFile) ? parseYaml(fs.readFileSync(siteFile, 'utf8'), { logLevel: 'silent' }) : null;
  const repository = siteConfig?.repo_url?.replace(/\/+$/, '');

  for (const file of files) {
    const relative = posix(path.relative(root, file));
    const report = (message) => errors.push(`${relative}: ${message}`);
    const reportAt = (line, message) => errors.push(`${relative}:${line}: ${message}`);
    const parsed = read(file);
    const template = path.basename(file) === 'TEMPLATE.md';
    if (parsed.frontmatter) {
      try {
        const data = parseYaml(parsed.frontmatter[1]);
        if (data?.updated !== undefined && !validDate(data.updated) && !(template && data.updated === 'YYYY-MM-DD')) report('invalid updated date');
        if (relative.startsWith('docs/')) {
          const parts = relative.split('/');
          const expected = parts.length === 2 ? 'index' : categories.has(parts[1]) ? parts[1] : undefined;
          if (data?.type !== undefined && data.type !== expected) report('type does not match document location');
          if (data?.status !== undefined && !statuses.has(data.status)) report('invalid document status');
        }
      } catch {
        report('invalid YAML metadata');
      }
    } else if (/^---\r?\n/.test(parsed.source)) {
      report('invalid YAML metadata');
    }
    if (!template && relative.startsWith('docs/')) {
      const unfilled = parsed.prose.find(item => placeholder.test(item.text));
      if (unfilled) reportAt(unfilled.line, 'unfilled prose placeholder');
    }
    for (const { id, line } of relative.startsWith('docs/spec/') ? parsed.scenarios : []) {
      if (scenarioOwners.has(id)) reportAt(line, `第 ${line} 行场景编号 ${id} 与 ${scenarioOwners.get(id)} 重复。`);
      else scenarioOwners.set(id, `${relative}:${line}`);
    }
    if (/^docs\/adr\/\d/.test(relative)) {
      const number = path.basename(file).match(/^(\d{4})-/)?.[1];
      if (!number || !parsed.headings.some(heading => heading.level === 'h1' && heading.text.startsWith(`${number}：`))) report('ADR 文件编号必须与一级标题中的四位编号一致。');
      if (number && adrOwners.has(number)) report(`ADR 编号 ${number} 与 ${adrOwners.get(number)} 重复。`);
      if (number) adrOwners.set(number, relative);
    }
    if (file !== glossary) for (const [alias, canonical] of aliases) {
      const hit = parsed.prose.find(item => item.text.includes(alias));
      if (hit) reportAt(hit.line, `use standard term "${canonical}" instead of "${alias}"`);
    }
    for (let { href, line } of parsed.links) {
      const archivedMatch = href?.match(/^https:\/\/github\.com\/StuHelper\/([^/]+)\/(?:blob|tree)\/(develop|main)(?:[/?#]|$)/);
      if (archivedMatch && archivedRepos.has(archivedMatch[1])) {
        reportAt(line, `archived repository branch link: ${href}`);
        continue;
      }
      let github = false;
      if (repository && href?.startsWith(`${repository}/blob/develop/`)) {
        const url = new URL(href);
        const relativeTarget = url.pathname.split('/blob/develop/')[1];
        href = posix(path.relative(path.dirname(file), path.join(root, relativeTarget))) + url.search + url.hash;
        github = true;
      }
      if (!href || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) continue;
      try {
        const hash = href.indexOf('#');
        const fragment = hash < 0 ? '' : decodeURIComponent(href.slice(hash + 1));
        const pathname = decodeURIComponent((hash < 0 ? href : href.slice(0, hash)).split('?')[0]);
        const target = pathname ? path.resolve(path.dirname(file), pathname) : file;
        // Only changed documents are present during pre-commit. CI checks all target anchors.
        if (inIndex && inside(root, target) && !fs.existsSync(target) && inIndex(posix(path.relative(root, target)))) continue;
        if (!inside(root, target) || !fs.existsSync(target) || !inside(root, fs.realpathSync(target))) {
          reportAt(line, `missing or external local target: ${href}`);
        } else if (fragment && /\.(?:md|markdown)$/i.test(target) && fs.statSync(target).isFile() && !(github ? read(target).githubAnchors : read(target).anchors).has(fragment)) {
          reportAt(line, `missing heading anchor: ${href}`);
        }
      } catch {
        reportAt(line, `invalid local link: ${href}`);
      }
    }
  }
  if (staged) return { count: files.length, errors };
  for (const category of categories) {
    const index = path.join(root, 'docs', category, 'README.md');
    if (!fs.existsSync(index)) continue;
    for (const row of read(index).tableRows) if (row.cells[0]?.link) {
      const description = row.cells[1]?.text.trim();
      if (!description) errors.push(`${posix(path.relative(root, index))}:${row.line}: 主题描述不能为空。`);
      else if (row.cells[0].text === description) errors.push(`${posix(path.relative(root, index))}:${row.line}: 主题描述需要说明内容，不能重复标题。`);
    }
    const listed = new Set(read(index).links.filter(item => item.href).map(item => path.resolve(path.dirname(index), item.href.split('#')[0])));
    for (const file of files.filter(file => path.dirname(file) === path.dirname(index) && !['README.md', 'TEMPLATE.md'].includes(path.basename(file)))) {
      if (!listed.has(file)) errors.push(`${posix(path.relative(root, index))}: missing topic ${path.basename(file)}`);
    }
  }
  if (siteConfig?.nav) {
    const navigation = new Set();
    function visit(item) {
      if (typeof item === 'string') {
        if (/^[a-z][\w+.-]*:|^\/\//i.test(item)) return;
        const target = item.split(/[?#]/)[0];
        if (/\.md$/i.test(target)) navigation.add(path.posix.normalize(target));
      } else if (item && typeof item === 'object') Object.values(item).forEach(visit);
    }
    visit(siteConfig.nav);
    for (const target of navigation) {
      if (!fs.existsSync(path.join(root, 'docs', target))) errors.push(`mkdocs.yml: missing navigation target ${target}`);
    }
    for (const file of files.filter(file => posix(path.relative(root, file)).startsWith('docs/'))) {
      const target = posix(path.relative(path.join(root, 'docs'), file));
      if (!navigation.has(target)) errors.push(`mkdocs.yml: missing navigation ${target}`);
    }
  }
  return { count: files.length, errors };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = checkDocs(process.cwd());
    if (result.errors.length) {
      console.error(result.errors.join('\n'));
      process.exitCode = 1;
    } else {
      console.log(`PASS: documentation metadata and local links (${result.count} Markdown files)`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
