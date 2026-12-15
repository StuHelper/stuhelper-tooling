import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ALL_GATES, checkStandards } from './standards.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stuhelper-standards-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'));
  return root;
}

test('retired gates accept existing options without analyzing Go, SQL or Vue sources', t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, 'service.go'), 'not a Go package');
  fs.writeFileSync(path.join(root, 'src/App.vue'), '<template>');
  assert.deepEqual(checkStandards(root, {
    gates: ALL_GATES, requireL3Cache: true, requireOutbox: true, requireOutboxRelay: true,
  }), []);
  assert.throws(() => checkStandards(root), /Specify one or more --gates/);
  assert.throws(() => checkStandards(root, { gates: ['go-sql'] }), /Unknown standard gate/);
});

test('only SDK consumers reject a local contracts directory', t => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, 'contracts'));
  assert.match(checkStandards(root, { gates: ['sdk-domains'] }).join(''), /GATE-SDK-DOMAINS.*contracts/);
  assert.deepEqual(checkStandards(root, { gates: ['sdk-internal'] }), []);
});

test('SDK core delegates host-global checks to ESLint, respecting local bindings and transports', t => {
  const root = fixture(t);
  fs.symlinkSync(path.resolve('node_modules'), path.join(root, 'node_modules'), 'dir');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"@stuhelper/sdk"}');
  fs.writeFileSync(path.join(root, 'eslint.config.mjs'), "console.warn('config warning'); export default [{ files: ['src/**/*.ts'] }]");
  fs.mkdirSync(path.join(root, 'src/transport'));
  fs.writeFileSync(path.join(root, 'src/transport/browser.ts'), 'document.cookie');
  const file = path.join(root, 'src/client.ts');
  fs.writeFileSync(file, "export const send = wx => wx.request('document.cookie')");
  const check = () => checkStandards(root, { gates: ['sdk-internal'] });
  assert.deepEqual(check(), []);
  fs.writeFileSync(file, 'document.title = window.name; wx.request()');
  const errors = check().join('\n');
  assert.match(errors, /config warning/);
  for (const name of ['document', 'window', 'wx']) assert.match(errors, new RegExp(name));
});
