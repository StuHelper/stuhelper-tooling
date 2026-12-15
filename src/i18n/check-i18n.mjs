import { extractMessageKeys } from './message-keys.mjs';
import { findRawScriptText } from './raw-script-text.mjs';
export { extractMessageKeys } from './message-keys.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { parse as parseYaml, parseDocument } from 'yaml';
import { fileURLToPath } from 'node:url';

const requiredLocales = ['zh-CN', 'en-US', 'fr-FR', 'ru-RU', 'ja-JP', 'ko-KR', 'es-ES', 'ar-EG'];

export function readCatalogue(file, label = file) {
  const source = fs.readFileSync(file, 'utf8');
  const data = JSON.parse(source);
  // JSON.parse keeps only the last value. Check the original keys before flattening.
  const duplicate = parseDocument(source).errors.find(error => error.code === 'DUPLICATE_KEY');
  if (duplicate) throw new Error('Duplicate message in ' + label + ': ' + duplicate.message);
  return data;
}

export function flatten(value, prefix = '', output = Object.create(null)) {
  assert(value && typeof value === 'object' && !Array.isArray(value), `Invalid catalogue: ${prefix}`);
  assert(Object.keys(value).length, prefix ? `Empty namespace: ${prefix}` : 'Missing or extra message: Empty catalogue');
  for (const [key, item] of Object.entries(value)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (typeof item === 'object' && item !== null && !Array.isArray(item)) flatten(item, name, output);
    else { assert(typeof item === 'string' && item.trim(), `Empty or non-text message: ${name}`); assert(!Object.hasOwn(output, name), `Duplicate message: ${name}`); output[name] = item; }
  }
  return output;
}
const pluralOrder = ['zero', 'one', 'two', 'few', 'many', 'other'];
const pluralForms = value => value.replace(/\{\s*(['"])\|\1\s*\}/g, '\0').split('|').map(form => form.replaceAll('\0', "{'|'}"));
const placeholders = value => [...value.matchAll(/\{\s*(\w+)\s*\}/g)].map(match => match[1]).sort();
export function validateCatalogues(catalogues, languages) {
  assert.deepEqual(Object.keys(catalogues).sort(), [...languages].sort(), 'Locale catalogues must cover every configured language');
  const flat = Object.fromEntries(languages.map(language => [language, flatten(catalogues[language])]));
  const pluralKeys = new Set(Object.values(flat).flatMap(entries =>
    Object.keys(entries).filter(key => pluralForms(entries[key]).length > 1)));
  const baseline = flat['zh-CN'];
  for (const [language, entries] of Object.entries(flat)) {
    const missing = Object.keys(baseline).filter(key => !Object.hasOwn(entries, key)).sort();
    const extra = Object.keys(entries).filter(key => !Object.hasOwn(baseline, key)).sort();
    if (missing.length || extra.length) {
      const details = [missing.length ? `missing keys: [${missing.join(', ')}]` : '', extra.length ? `extra keys: [${extra.join(', ')}]` : ''].filter(Boolean).join('; ');
      throw new Error(`Missing or extra message in ${language} (${details})`);
    }
    const supported = new Intl.PluralRules(language).resolvedOptions().pluralCategories;
    const categories = pluralOrder.filter(category => supported.includes(category));
    for (const [key, value] of Object.entries(entries)) {
      if (!pluralKeys.has(key)) {
        assert.deepEqual(placeholders(value), placeholders(baseline[key]), `Interpolation mismatch: ${language}/${key}`);
      } else {
        const baseVars = placeholders(baseline[key]);
        const baseSet = new Set(baseVars);
        const forms = pluralForms(value);
        assert.equal(forms.length, categories.length, `Plural categories incomplete: ${language}/${key}`);
        for (const [index, form] of forms.entries()) {
          assert(form.trim(), `Empty plural branch: ${language}/${key}`);
          const formVars = placeholders(form);
          for (const variable of formVars) assert(baseSet.has(variable), `Interpolation mismatch: ${language}/${key}`);
          if (categories[index] === 'many' || categories[index] === 'other') {
            assert.deepEqual(formVars, baseVars, `Missing plural interpolation: ${language}/${key}`);
          }
        }
      }
    }
  }
  return Object.keys(baseline).length;
}
function files(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory() && !['node_modules', 'dist', 'coverage', '.turbo', '__tests__'].includes(entry.name)) return files(target);
    return entry.isFile() ? [target] : [];
  });
}
function mergeNamespace(target, messages, prefix) {
  for (const [key, value] of Object.entries(messages)) {
    const name = `${prefix}.${key}`;
    if (!Object.hasOwn(target, key)) Object.defineProperty(target, key, { value, enumerable: true });
    else {
      assert(value && typeof value === 'object' && typeof target[key] === 'object', `Duplicate message: ${name}`);
      mergeNamespace(target[key], value, name);
    }
  }
}

export function rawTextErrors(file, text) {
  const raw = findRawScriptText(text, { isVue: file.endsWith('.vue'), isWxml: file.endsWith('.wxml') });
  return raw.map(({ line }) => file + ':' + line + ': User-facing text needs a locale key');
}

export function check(directory) {
  const policy = parseYaml(fs.readFileSync(path.join(directory, 'locale-policy.yaml'), 'utf8'));
  const snapshot = JSON.parse(fs.readFileSync(path.join(directory, 'locale-policy.json'), 'utf8'));
  assert.deepEqual(snapshot, policy, 'Generated locale-policy.json differs from locale-policy.yaml; regenerate it with stuhelper-check locale-policy --write');
  const languages = Object.keys(policy.languages);
  for (const locale of requiredLocales) assert(languages.includes(locale), 'Missing required locale: ' + locale);
  assert.equal(policy.default, 'zh-CN');
  assert(typeof policy.default_time_zone === 'string' && policy.default_time_zone.trim(), 'Missing default time zone');
  new Intl.DateTimeFormat('en', { timeZone: policy.default_time_zone });
  for (const [language, config] of Object.entries(policy.languages)) {
    assert(['ltr', 'rtl'].includes(config.direction) && (language !== 'ar-EG' || config.direction === 'rtl'), `Invalid direction: ${language}`);
  }
  let appMessages = 0;
  const legacyAdminWorkspace = fs.existsSync(path.join(directory, 'apps/web-antd'));
  const manifestPath = path.join(directory, 'module.json');
  const moduleId = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')).id : undefined;
  const isAdmin = legacyAdminWorkspace || moduleId === 'admin';
  const catalogues = Object.fromEntries(languages.map(language => [language, Object.create(null)]));
  for (const language of languages) {
    if (legacyAdminWorkspace) {
      for (const location of ['packages/locales/src/langs', 'apps/web-antd/src/locales/langs']) {
        const folder = path.join(directory, location, language);
        for (const file of files(folder).filter(file => file.endsWith('.json'))) {
          const namespace = path.basename(file, '.json');
          const messages = readCatalogue(file);
          const entries = flatten(messages, namespace);
          if (language === policy.default && location.startsWith('apps/')) appMessages += Object.keys(entries).length;
          catalogues[language][namespace] ??= Object.create(null);
          mergeNamespace(catalogues[language][namespace], messages, namespace);
        }
      }
    } else catalogues[language] = readCatalogue(path.join(directory, 'src/locales', language + '.json'));
  }
  const count = validateCatalogues(catalogues, languages);
  const known = flatten(catalogues[policy.default]);
  const namespaces = new Set(Object.keys(catalogues[policy.default]));
  const roots = legacyAdminWorkspace ? ['apps/web-antd/src', 'packages'] : ['src'];
  for (const file of roots.flatMap(root => files(path.join(directory, root)))) {
    if (!/\.(vue|ts|wxml)$/.test(file) || /\.(test|spec|d|gen)\.ts$/.test(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const sharedPackage = legacyAdminWorkspace && path.relative(directory, file).startsWith('packages' + path.sep);
    if (sharedPackage
        && !/\bfrom\s*['"](?:@vben\/locales|vue-i18n)['"]/.test(text)) continue;
    const isWxml = file.endsWith('.wxml');
    const keys = isWxml ? [] : extractMessageKeys(text, { isVue: file.endsWith('.vue'), admin: isAdmin && !sharedPackage, namespaces });
    for (const key of keys) assert(Object.hasOwn(known, key), `${path.relative(directory, file)}: Unknown message key: ${key}`);
    const violations = rawTextErrors(path.relative(directory, file), text);
    assert(!violations.length, violations.join('\n'));
  }
  for (const locale of languages) {
    assert(Intl.NumberFormat.supportedLocalesOf([locale]).length, `Number locale unavailable: ${locale}`);
    assert(Intl.DateTimeFormat.supportedLocalesOf([locale]).length, `Date locale unavailable: ${locale}`);
    assert(Intl.PluralRules.supportedLocalesOf([locale]).length, `Plural locale unavailable: ${locale}`);
  }
  const applicationCount = legacyAdminWorkspace ? appMessages : count;
  console.log(`PASS: ${languages.length} locales; application ${applicationCount} messages, shared components ${count - applicationCount}; keys, interpolation and plural forms`);
  if (process.env.GITHUB_STEP_SUMMARY && path.resolve(directory) === process.cwd()) {
    const rows = languages.map(language => `| ${language} | ${applicationCount} | ${count - applicationCount} | 100% |`);
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
      '', `### ${isAdmin ? 'Admin' : 'Web'} i18n catalogue coverage`, '',
      '| Locale | Application keys | Shared keys | Structural coverage |',
      '| --- | ---: | ---: | ---: |', ...rows, '',
    ].join('\n'));
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { check(process.cwd()); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
