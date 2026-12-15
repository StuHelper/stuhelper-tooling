import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { stringify as stringifyYaml } from 'yaml';
import { check } from './check-i18n.mjs';

test('check() validates both standalone web and monorepo admin directory layouts', t => {
  const webRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stuhelper-i18n-web-'));
  const adminRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stuhelper-i18n-admin-'));
  t.after(() => {
    fs.rmSync(webRoot, { recursive: true, force: true });
    fs.rmSync(adminRoot, { recursive: true, force: true });
  });

  const locales = ['zh-CN', 'en-US', 'fr-FR', 'ru-RU', 'ja-JP', 'ko-KR', 'es-ES', 'ar-EG'];
  const policy = {
    default: 'zh-CN',
    default_time_zone: 'Asia/Shanghai',
    languages: Object.fromEntries(locales.map(id => [id, { direction: id === 'ar-EG' ? 'rtl' : 'ltr' }])),
    same_text_exceptions: { web: { shared: { 'removed.key': { value: 'Obsolete' } } } },
  };

  fs.writeFileSync(path.join(webRoot, 'locale-policy.yaml'), stringifyYaml(policy));
  fs.writeFileSync(path.join(webRoot, 'locale-policy.json'), `${JSON.stringify(policy, null, 2)}\n`);
  fs.mkdirSync(path.join(webRoot, 'src/locales'), { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'src/locales/zh-CN.json'), JSON.stringify({ brand: { name: 'StuHelper' }, course: { title: '课程列表' } }));
  for (const lang of locales.slice(1)) fs.writeFileSync(path.join(webRoot, 'src/locales/' + lang + '.json'), JSON.stringify({ brand: { name: 'StuHelper' }, course: { title: 'Courses' } }));
  fs.writeFileSync(path.join(webRoot, 'src/locales/ar-EG.json'), JSON.stringify({ brand: { name: 'StuHelper' }, course: { title: 'المقررات' } }));
  fs.writeFileSync(path.join(webRoot, 'src/View.vue'), `<template><h1>{{ t('course.title') }}</h1></template>\n`);
  fs.writeFileSync(path.join(webRoot, 'src/View.test.ts'), `t('ignored.in.test');\n`);
  fs.writeFileSync(path.join(webRoot, 'src/api.gen.ts'), `t('ignored.in.generated');\n`);
  check(webRoot);

  fs.writeFileSync(path.join(adminRoot, 'locale-policy.yaml'), stringifyYaml(policy));
  fs.writeFileSync(path.join(adminRoot, 'locale-policy.json'), `${JSON.stringify(policy, null, 2)}\n`);
  for (const locale of locales) {
    const pageTitle = locale === 'zh-CN' ? '审核台' : 'Moderation';
    const sharedDir = path.join(adminRoot, 'packages/locales/src/langs', locale);
    const appDir = path.join(adminRoot, 'apps/web-antd/src/locales/langs', locale);
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(sharedDir, 'common.json'), JSON.stringify({ brand: 'StuHelper' }));
    fs.writeFileSync(path.join(appDir, 'page.json'), JSON.stringify({ moderation: { title: pageTitle } }));
  }
  fs.mkdirSync(path.join(adminRoot, 'apps/web-antd/src/router'), { recursive: true });
  fs.writeFileSync(path.join(adminRoot, 'apps/web-antd/src/router/routes.ts'), `export const route = { meta: { title: 'page.moderation.title' }, label: $t('common.brand') };\n`);
  check(adminRoot);

  fs.writeFileSync(path.join(adminRoot, 'apps/web-antd/src/router/routes.ts'), `export const route = { meta: { title: 'page.moderation.missing' } };\n`);
  assert.throws(() => check(adminRoot), /Unknown message key.*page\.moderation\.missing/);

  for (const [name, source] of [
    ['View.vue', '<template><button>保存</button></template>'],
    ['View.vue', '<template><input placeholder="姓名"/></template>'],
    ['View.ts', "message.error('保存失败')"],
    ['View.ts', "export const title = '课程列表'"],
    ['View.ts', "export const menu = [{label: '课程列表'}]"],
    ['View.ts', "wx.showToast({ title: '保存失败' })"],
    ['View.wxml', '<view>保存</view>'],
    ['View.wxml', '<input placeholder="姓名" />'],
  ]) {
    const file = path.join(webRoot, 'src', name);
    fs.writeFileSync(file, source);
    assert.throws(() => check(webRoot), /User-facing text needs a locale key/, name);
    fs.unlinkSync(file);
  }
  fs.writeFileSync(path.join(webRoot, 'src/View.wxml'), '<!-- 中文注释 --><view>{{ label }}</view>');
  delete policy.same_text_exceptions;
  fs.writeFileSync(path.join(webRoot, 'locale-policy.yaml'), stringifyYaml(policy));
  assert.throws(() => check(webRoot), /locale-policy\.json differs/);
  fs.writeFileSync(path.join(webRoot, 'locale-policy.json'), JSON.stringify(policy));
  check(webRoot);

  const dictionary = path.join(webRoot, 'src/locales/ko-KR.json');
  fs.writeFileSync(dictionary, '{"brand":{"name":"A","n\\u0061me":"B"},"course":{"title":"Courses"}}');
  assert.throws(() => check(webRoot), /Duplicate.*ko-KR/);
  fs.unlinkSync(dictionary);
  assert.throws(() => check(webRoot), /ko-KR/);
  delete policy.languages['ko-KR'];
  fs.writeFileSync(path.join(webRoot, 'locale-policy.yaml'), stringifyYaml(policy));
  fs.writeFileSync(path.join(webRoot, 'locale-policy.json'), JSON.stringify(policy));
  assert.throws(() => check(webRoot), /ko-KR/);

  fs.writeFileSync(path.join(webRoot, 'locale-policy.json'), '{"default":"en-US"}\n');
  assert.throws(() => check(webRoot), /locale-policy\.json differs/);
});
