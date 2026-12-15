import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Existing Makefiles still select the Go and frontend gates. Their analysis
// belongs to the Go toolchain, integration tests and frontend ESLint configs.
export const ALL_GATES = [
  'go-pgxpool', 'go-sqlc', 'go-outbox', 'go-etag',
  'fe-query', 'sdk-domains', 'sdk-internal',
];

function checkSdkCore(root) {
  const manifest = path.join(root, 'package.json');
  if (!fs.existsSync(manifest) || JSON.parse(fs.readFileSync(manifest, 'utf8')).name !== '@stuhelper/sdk') return [];

  // Platform transports adapt the browser and WeChat hosts for the shared core.
  const rule = ['error', { globals: ['document', 'window', 'wx'], checkGlobalObject: true }];
  const result = spawnSync(path.join(root, 'node_modules/.bin/eslint'), [
    'src/**/*.ts', '--ignore-pattern', 'src/transport/**', '--ignore-pattern', '**/*.test.ts',
    '--ignore-pattern', '**/*.d.ts', '--no-error-on-unmatched-pattern',
    '--rule', JSON.stringify({ 'no-restricted-globals': rule }),
  ], { cwd: root, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status === 0) return [];
  const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
  return [`GATE-SDK-INTERNAL: ${output}`];
}

export function checkStandards(directory, options = {}) {
  const gates = options.gates ?? [];
  if (!Array.isArray(gates) || !gates.length) {
    throw new Error(`Specify one or more --gates from: ${ALL_GATES.join(', ')}`);
  }
  for (const gate of gates) {
    if (!ALL_GATES.includes(gate)) {
      throw new Error(`Unknown standard gate "${gate}"; expected one of: ${ALL_GATES.join(', ')}`);
    }
  }

  const root = path.resolve(directory);
  const errors = [];
  if (gates.includes('sdk-domains') && fs.existsSync(path.join(root, 'contracts'))) {
    errors.push('GATE-SDK-DOMAINS: local contracts/ directory is forbidden; consume OpenAPI contracts via @stuhelper/sdk');
  }
  if (gates.includes('sdk-internal')) errors.push(...checkSdkCore(root));
  return errors;
}
