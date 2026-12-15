import assert from 'node:assert/strict';
import test from 'node:test';

import { findRawScriptText } from './raw-script-text.mjs';
import { validateCatalogues } from './check-i18n.mjs';

test('reports user-visible TypeScript literals at the presentation call', () => {
  const text = [
    "window.confirm(t('leave.dirty'))",
    "const request = { method: 'POST', message: 'debug hint' }",
    "Modal.confirm({ title: 'Delete this record?', content: t('confirm.help') })",
    "message.error(failure ? '保存失败' : t('operation.error'))",
    "h(Button, { 'aria-label': 'Retry' }, t('actions.retry'))",
    "throw new Error('internal diagnostic')",
  ].join('\n');
  assert.deepEqual(findRawScriptText(text), [
    { line: 3, value: 'Delete this record?' },
    { line: 4, value: '保存失败' },
    { line: 5, value: 'Retry' },
  ]);
});

test('checks Vue script blocks using their location in the full component', () => {
  const source = '<template><div /></template>\n<script setup lang="ts">\nalert("Reload the page");\n</script>';
  assert.deepEqual(findRawScriptText(source, { isVue: true }), [{ line: 3, value: 'Reload the page' }]);
});

test('Vue expressions ignore Chinese comments and report only literal text', () => {
  const source = `<template>
  <span :aria-label="/* 标签 */ t('label')">{{ /* 标题 */ t('title') }}</span>
  <p>{{ '硬编码' }}</p>
  <button :title="ok ? t('title') : '重试'">{{ \`你好\${name}\` }}</button>
</template>`;
  assert.deepEqual(findRawScriptText(source, { isVue: true }), [
    { line: 3, value: '硬编码' },
    { line: 4, value: '重试' },
    { line: 4, value: '你好' },
  ]);
});

test('static Vue text, attributes and WXML keep their direct Chinese checks', () => {
  const view = '<view title="标题">正文</view>';
  const expected = [{ line: 1, value: '标题' }, { line: 1, value: '正文' }];
  assert.deepEqual(findRawScriptText('<template>' + view + '</template>', { isVue: true }), expected);
  assert.deepEqual(findRawScriptText(view, { isWxml: true }), expected);
});

test('recognizes direct presentation text across supported writing systems', () => {
  const text = [
    "message.info('Повторить')",
    "Modal.confirm({ title: 'إعادة المحاولة' })",
    "notification.open({ content: '다시 시도' })",
    "window.alert('やり直す')",
    "message.info('…')",
    "message.info('123')",
  ].join('\n');
  assert.deepEqual(findRawScriptText(text), [
    { line: 1, value: 'Повторить' },
    { line: 2, value: 'إعادة المحاولة' },
    { line: 3, value: '다시 시도' },
    { line: 4, value: 'やり直す' },
  ]);
});

test('identical Chinese and Japanese labels need no registry', () => {
  const catalogues = {
    'zh-CN': { action: '保存' },
    'en-US': { action: 'Save' },
    'ja-JP': { action: '保存' },
  };
  const languages = Object.keys(catalogues);
  assert.equal(validateCatalogues(catalogues, languages), 1);
});
