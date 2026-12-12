import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkStandards } from './standards.mjs';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stuhelper-standards-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

const VALID_SQLC_YAML = `version: "2"
sql:
  - engine: "postgresql"
    queries: "queries"
    schema: "migrations"
    gen:
      go:
        package: "db"
        out: "internal/db"
        sql_package: "pgx/v5"
`;

test('GATE-GO-PGXPOOL uses official Go AST to catch quoted/raw imports, relative roots, and quoted platform module', (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'go.mod', 'module github.com/StuHelper/stuhelper-catalog\n\ngo 1.27.4\n');
  writeFile(dir, 'postgres/raw_imp.go', 'package postgres\nimport (\n\t`database/sql`\n)\nvar _ *sql.DB\n');
  writeFile(dir, 'postgres/doc_only.go', 'package postgres\nconst doc = `import "database/sql"`\n');
  writeFile(dir, 'postgres/repo_test.go', 'package postgres\nimport "database/sql"\nvar _ *sql.DB\n');

  // Absolute path AND relative path both report the forbidden import.
  const errs = checkStandards(dir, { gates: ['go-pgxpool'] });
  assert.equal(errs.length, 1);
  assert.match(errs[0], /GATE-GO-PGXPOOL postgres\/raw_imp\.go/);
  const relErrs = checkStandards(path.relative(process.cwd(), dir), { gates: ['go-pgxpool'] });
  assert.equal(relErrs.length, 1);
  assert.match(relErrs[0], /GATE-GO-PGXPOOL postgres\/raw_imp\.go/);

  // Symlinked root directory resolves cleanly and catches forbidden imports.
  const linkParent = makeTempDir(t);
  const symRoot = path.join(linkParent, 'repo-link');
  fs.symlinkSync(dir, symRoot);
  const symErrs = checkStandards(symRoot, { gates: ['go-pgxpool'] });
  assert.equal(symErrs.length, 1);
  assert.match(symErrs[0], /GATE-GO-PGXPOOL postgres\/raw_imp\.go/);

  // Platform migrate/ adapter is exempted even when go.mod quotes the module path.
  const plat = makeTempDir(t);
  writeFile(plat, 'go.mod', 'module "github.com/StuHelper/stuhelper-platform"\n\ngo 1.27.4\n');
  writeFile(plat, 'migrate/migrate.go', 'package migrate\nimport "github.com/jackc/pgx/v5/stdlib"\nvar _ = stdlib.OpenDBFromPool\n');
  assert.deepEqual(checkStandards(plat, { gates: ['go-pgxpool'] }), []);

  // Verification Oracle adapter paths may use database/sql (for go-ora), never pgx/v5/stdlib.
  const ver = makeTempDir(t);
  writeFile(ver, 'go.mod', 'module github.com/StuHelper/stuhelper-verification\n\ngo 1.27.4\n');
  writeFile(ver, 'adapters/oracledata/repository/source.go', 'package repository\nimport "database/sql"\nvar _ *sql.DB\n');
  writeFile(ver, 'adapters/tools/oracle-sync/connector.go', 'package main\nimport "database/sql"\nvar _ *sql.DB\n');
  assert.deepEqual(checkStandards(ver, { gates: ['go-pgxpool'] }), []);
  writeFile(ver, 'adapters/oracledata/repository/bad.go', 'package repository\nimport _ "github.com/jackc/pgx/v5/stdlib"\n');
  writeFile(ver, 'postgres/bad.go', 'package postgres\nimport "database/sql"\nvar _ *sql.DB\n');
  const verErrs = checkStandards(ver, { gates: ['go-pgxpool'] });
  assert.equal(verErrs.length, 2);
});

test('GATE-GO-SQLC validates goose directives, sqlc.yaml schema, scoped constants, SELECT 1, and natural prose', (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'go.mod', 'module github.com/StuHelper/stuhelper-catalog\n\ngo 1.27.4\n');
  writeFile(dir, 'postgres/migrations/00001_initial_schema.sql', '-- Comment mentioning /* safely\n-- +goose Up\nCREATE TABLE IF NOT EXISTS catalog.schools (id text PRIMARY KEY);\n');
  writeFile(dir, 'postgres/migrations/00002_platform_outbox.sql', '-- +goose Up\nCREATE TABLE IF NOT EXISTS catalog.outbox_events (id uuid PRIMARY KEY);\n');
  writeFile(dir, 'postgres/sqlc.yaml', VALID_SQLC_YAML);
  writeFile(dir, 'postgres/internal/db/queries.sql.go', 'package db\nconst q = "SELECT id FROM catalog.schools"\n');
  // Comments and English prose must NOT false-positive.
  writeFile(dir, 'postgres/repo.go', 'package postgres\n// SELECT id FROM catalog.schools\nconst help = "Select a value from the drop-down list"\nfunc ok() string { return help }\n');
  assert.deepEqual(checkStandards(dir, { gates: ['go-sqlc'] }), []);

  // Directive inside block comment, duplicate Up, and invalid sqlc.yaml types/version all fail.
  const badMeta = makeTempDir(t);
  writeFile(badMeta, 'go.mod', 'module github.com/StuHelper/stuhelper-catalog\n\ngo 1.27.4\n');
  writeFile(badMeta, 'postgres/migrations/00001_initial_schema.sql', '/*\n-- +goose Up\n*/\nCREATE TABLE catalog.schools (id text);\n');
  writeFile(badMeta, 'postgres/migrations/00002_dup.sql', '-- +goose Up\nSELECT 1;\n-- +goose Up\nSELECT 2;\n');
  writeFile(badMeta, 'postgres/sqlc.yaml', 'version: banana\nsql:\n  - engine: postgresql\n    queries: true\n    schema: { invalid: true }\n    gen:\n      go:\n        sql_package: pgx/v5\n');
  const metaErrs = checkStandards(badMeta, { gates: ['go-sqlc'] });
  assert(metaErrs.some(e => /00001_initial_schema\.sql: missing "-- \+goose Up"/.test(e)));
  assert(metaErrs.some(e => /00002_dup\.sql: duplicate "-- \+goose Up"/.test(e)));
  assert(metaErrs.some(e => /version: "2"/.test(e)));

  // Local constant in one function must NOT shadow package-level SQL template in another function.
  writeFile(dir, 'postgres/scoped_fmt.go', 'package postgres\nimport f "fmt"\nconst tpl = "ORDER BY %s DESC"\nfunc unrelated() { const tpl = "Hello %s"; _ = tpl }\nfunc bad(col string) string { return f.Sprintf(tpl, col) }\n');
  let errs = checkStandards(dir, { gates: ['go-sqlc'] });
  assert(errs.some(e => /forbidden fmt\.Sprintf SQL/.test(e)));
  fs.rmSync(path.join(dir, 'postgres/scoped_fmt.go'));

  // SELECT 1, SELECT now(), quoted table "the", and concatenated SQL all fail; parameter shadowing package const passes.
  writeFile(dir, 'postgres/select_one.go', 'package postgres\nconst q1 = "SELECT 1"\nconst q2 = "SELECT now()"\nconst q3 = `SELECT id FROM "the"`\n');
  errs = checkStandards(dir, { gates: ['go-sqlc'] });
  assert.equal(errs.filter(e => /forbidden inline SQL literal/.test(e)).length, 3);
  fs.rmSync(path.join(dir, 'postgres/select_one.go'));

  writeFile(dir, 'postgres/param_shadow.go', 'package postgres\nimport "fmt"\nconst tpl = "ORDER BY %s DESC"\nfunc ok(tpl string) string { return fmt.Sprintf(tpl, "ready") }\n');
  assert.deepEqual(checkStandards(dir, { gates: ['go-sqlc'] }), []);
  fs.rmSync(path.join(dir, 'postgres/param_shadow.go'));

  writeFile(dir, 'postgres/concat.go', 'package postgres\nfunc bad(col string) string { return "SELECT " + col + " FROM catalog.schools" }\n');
  errs = checkStandards(dir, { gates: ['go-sqlc'] });
  assert(errs.some(e => /forbidden inline SQL expression/.test(e)));
});

test('GATE-GO-OUTBOX handles SQL comments/strings, exact schema/Up-section migration replacement, and real Go import', (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'go.mod', 'module github.com/StuHelper/stuhelper-reviews\n\ngo 1.27.4\n');
  writeFile(dir, 'postgres/migrations/00001_initial_schema.sql', '-- +goose Up\n-- CREATE TABLE reviews.outbox (id text);\nCREATE TABLE IF NOT EXISTS "reviews"."outbox" (id text PRIMARY KEY);\n');
  writeFile(dir, 'service.go', 'package reviews\nconst fake = `import "github.com/StuHelper/stuhelper-platform/outbox"`\ntype DiagnosticHook func()\n');
  let errs = checkStandards(dir, { gates: ['go-outbox'], requireOutbox: true });
  assert(errs.some(e => /DiagnosticHook/.test(e)));
  assert(errs.some(e => /migrates rows in one INSERT\.\.\.SELECT statement/.test(e)));
  assert(errs.some(e => /does not import github\.com\/StuHelper\/stuhelper-platform\/outbox/.test(e)));

  // Block-comment token boundary `CREATE/* c */TABLE` is caught; string literal `'CREATE TABLE ...'` is ignored.
  writeFile(dir, 'postgres/migrations/00002_bad.sql', '-- +goose Up\nSELECT \'CREATE TABLE reviews.outbox (id text)\';\nCREATE/* note */TABLE reviews.outbox (id text);\n');
  errs = checkStandards(dir, { gates: ['go-outbox'] });
  assert(errs.some(e => /00002_bad\.sql: forbidden private outbox table "reviews\.outbox"/.test(e)));
  fs.rmSync(path.join(dir, 'postgres/migrations/00002_bad.sql'));

  // Cross-statement fake copy + WHERE EXISTS subquery fake copy + DROP before INSERT must all fail.
  writeFile(dir, 'service.go', 'package reviews\nimport _ "github.com/StuHelper/stuhelper-platform/outbox"\n');
  writeFile(dir, 'postgres/migrations/00002_platform_outbox.sql', '-- +goose Up\nCREATE TABLE IF NOT EXISTS reviews.outbox_events (id uuid PRIMARY KEY);\nINSERT INTO reviews.outbox_events SELECT \'00000000-0000-0000-0000-000000000001\' WHERE EXISTS (SELECT 1 FROM reviews.outbox);\nDROP TABLE IF EXISTS reviews.outbox;\n');
  errs = checkStandards(dir, { gates: ['go-outbox'], requireOutbox: true });
  assert(errs.some(e => /migrates rows in one INSERT\.\.\.SELECT statement/.test(e)));

  // Derived table using legacy table only in WHERE EXISTS must still fail.
  writeFile(dir, 'postgres/migrations/00002_platform_outbox.sql', '-- +goose Up\nCREATE TABLE IF NOT EXISTS reviews.outbox_events (id uuid PRIMARY KEY);\nINSERT INTO reviews.outbox_events (id) SELECT sub.id FROM (SELECT \'00000000-0000-0000-0000-000000000001\'::uuid AS id WHERE EXISTS (SELECT 1 FROM reviews.outbox)) AS sub;\nDROP TABLE IF EXISTS reviews.outbox;\n');
  errs = checkStandards(dir, { gates: ['go-outbox'], requireOutbox: true });
  assert(errs.some(e => /migrates rows in one INSERT\.\.\.SELECT statement/.test(e)));

  // Single later migration Up section with E'...' escape string, derived-table INSERT...SELECT copy, prune function, and multi-table DROP passes.
  writeFile(dir, 'postgres/migrations/00002_platform_outbox.sql', [
    '-- +goose Up',
    "SELECT E'it\\'s safe: CREATE TABLE reviews.outbox (id text)';",
    'CREATE TABLE IF NOT EXISTS reviews.outbox_events (id uuid PRIMARY KEY);',
    'CREATE OR REPLACE FUNCTION reviews.prune_delivered_outbox(p_before timestamptz, p_limit integer) RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$ SELECT 0::bigint; $$;',
    'REVOKE ALL ON FUNCTION reviews.prune_delivered_outbox(timestamptz, integer) FROM PUBLIC;',
    'INSERT INTO reviews.outbox_events (id) SELECT o.id FROM reviews.types t JOIN "reviews"."outbox" o ON t.id = o.id;',
    'DROP TABLE IF EXISTS reviews.old_receipts, "reviews"."outbox";',
  ].join('\n') + '\n');
  assert.deepEqual(checkStandards(dir, { gates: ['go-outbox'], requireOutbox: true }), []);
});

test('GATE-GO-ETAG tracks var/short-decl double serialization with block scope isolation and requires runtime platform cache call', (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'go.mod', 'module github.com/StuHelper/stuhelper-catalog\n\ngo 1.27.4\n');
  writeFile(dir, 'httpapi/bad.go', `package httpapi
import (
	"crypto/sha256"
	"encoding/hex"
	J "encoding/json"
	"net/http"
	"github.com/StuHelper/stuhelper-platform/transport"
)
func handle(w http.ResponseWriter, r *http.Request, v any) {
	b, _ := J.Marshal(v)
	var sum = sha256.Sum256(b)
	var rev = hex.EncodeToString(sum[:])
	var opts transport.ConditionalOptions
	opts.ETagRevision = rev
	opts.ComputeBody = func() (any, error) { return v, nil }
	transport.RespondConditionalJSON(w, r, opts)
}
`);
  // Type-only alias of platform cache must NOT satisfy --require-l3-cache.
  writeFile(dir, 'service.go', 'package catalog\nimport "github.com/StuHelper/stuhelper-platform/cache"\ntype CacheAlias = cache.ReadThroughCache[string, []byte]\n');
  const errs = checkStandards(dir, { gates: ['go-etag'], requireL3Cache: true });
  assert(errs.some(e => /double serialization/.test(e)));
  assert(errs.some(e => /github\.com\/StuHelper\/stuhelper-platform\/cache/.test(e)));

  // Conditional branch overwrite and parallel assignment must still detect double serialization.
  writeFile(dir, 'httpapi/cond.go', `package httpapi
import (
	"encoding/json"
	"net/http"
	"github.com/StuHelper/stuhelper-platform/transport"
)
func cond(w http.ResponseWriter, r *http.Request, v any, useRev bool) {
	b, _ := json.Marshal(v)
	rev := string(b)
	if useRev { rev = "7" }
	transport.RespondConditionalJSON(w, r, transport.ConditionalOptions{ETagRevision: rev, ComputeBody: func() (any, error) { return v, nil }})
}
func swap(w http.ResponseWriter, r *http.Request, v any) {
	b, _ := json.Marshal(v)
	rev := string(b)
	use := ""
	rev, use = "7", rev
	transport.RespondConditionalJSON(w, r, transport.ConditionalOptions{ETagRevision: use, ComputeBody: func() (any, error) { return v, nil }})
}
func switchCase(w http.ResponseWriter, r *http.Request, v any, mode int) {
	var rev string
	switch mode {
	case 1:
		b, _ := json.Marshal(v)
		rev = string(b)
	default:
		rev = "7"
	}
	transport.RespondConditionalJSON(w, r, transport.ConditionalOptions{ETagRevision: rev, ComputeBody: func() (any, error) { return v, nil }})
}
`);
  const regErrs = checkStandards(dir, { gates: ['go-etag'] });
  assert.equal(regErrs.filter(e => /httpapi\/cond\.go.*double serialization/.test(e)).length, 3);
  fs.rmSync(path.join(dir, 'httpapi/cond.go'));

  // Shadowed block-local `body := audit`, overwritten `rev`, and runtime cache.New pass cleanly.
  writeFile(dir, 'httpapi/bad.go', `package httpapi
import (
	"encoding/json"
	"net/http"
	"github.com/StuHelper/stuhelper-platform/transport"
)
func handle(w http.ResponseWriter, r *http.Request, auditEvent any, body any) {
	{
		body := auditEvent
		b, _ := json.Marshal(body)
		_ = b
	}
	b2, _ := json.Marshal(auditEvent)
	rev := string(b2)
	select {
	case v := <-make(chan string):
		rev = v
	default:
		rev = "7"
	}
	if auditEvent != nil {
		b, _ := json.Marshal(body)
		_ = b
		return
	}
	transport.RespondConditionalJSON(w, r, transport.ConditionalOptions{ETagRevision: rev, ComputeBody: func() (any, error) { return loadBody(body) }})
}
func loadBody(v any) (any, error) { return v, nil }
`);
  writeFile(dir, 'service.go', `package catalog
import pcache "github.com/StuHelper/stuhelper-platform/cache"
func initCache() any { return pcache.New[string, []byte](64, 0) }
`);
  assert.deepEqual(checkStandards(dir, { gates: ['go-etag'], requireL3Cache: true }), []);

  // Per-request EncodeJSONPayload / json.Marshal flowing into RespondConditionalBytes and shell loadBody closures must fail.
  const badEtag = makeTempDir(t);
  writeFile(badEtag, 'go.mod', 'module github.com/StuHelper/stuhelper-catalog\n\ngo 1.27.4\n');
  writeFile(badEtag, 'httpapi/handler.go', `package httpapi
import (
	"net/http"
	"github.com/StuHelper/stuhelper-platform/transport"
)
func badBytes(w http.ResponseWriter, r *http.Request, out any) {
	payload, _ := transport.EncodeJSONPayload("1", out)
	transport.RespondConditionalBytes(w, r, "scope", payload)
}
func badShell(w http.ResponseWriter, r *http.Request, out any) {
	transport.RespondConditionalRevision(w, r, "scope", "1", false, func() (any, error) { return out, nil })
}
func okCached(w http.ResponseWriter, r *http.Request, get func(func() (transport.EncodedPayload, error)) transport.EncodedPayload, out any) {
	payload := get(func() (transport.EncodedPayload, error) { return transport.EncodeJSONPayload("1", out) })
	transport.RespondConditionalBytes(w, r, "scope", payload)
}
`);
  const badEtagErrs = checkStandards(badEtag, { gates: ['go-etag'] });
  assert.equal(badEtagErrs.filter(e => /RespondConditionalBytes requires an L3 ReadThroughCache-backed EncodedPayload/.test(e)).length, 1);
  assert.equal(badEtagErrs.filter(e => /loadBody\/ComputeBody closure returns pre-loaded data/.test(e)).length, 1);
});

test('GATE-GO-PGXPOOL enforces otelpgx tracing when pgxpool.New/NewWithConfig is called in prod code', (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'go.mod', 'module github.com/StuHelper/stuhelper-catalog\n\ngo 1.27.4\n');
  writeFile(dir, 'cmd/tool/main.go', 'package main\nimport ("context"; "github.com/jackc/pgx/v5/pgxpool")\nfunc open(ctx context.Context, dsn string) { _, _ = pgxpool.New(ctx, dsn) }\n');
  const errs = checkStandards(dir, { gates: ['go-pgxpool'] });
  assert(errs.some(e => /pgxpool opened without otelpgx tracing instrumentation/.test(e)));

  writeFile(dir, 'cmd/tool/main.go', 'package main\nimport ("context"; "github.com/exaring/otelpgx"; "github.com/jackc/pgx/v5/pgxpool")\nfunc open(ctx context.Context, cfg *pgxpool.Config) { cfg.ConnConfig.Tracer = otelpgx.NewTracer(); _, _ = pgxpool.NewWithConfig(ctx, cfg) }\n');
  assert.deepEqual(checkStandards(dir, { gates: ['go-pgxpool'] }), []);
});

test('GATE-GO-OUTBOX forbids legacy polling ports, private pg_notify *_outbox channels, and enforces --require-outbox-relay', (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'go.mod', 'module github.com/StuHelper/stuhelper-backend\n\ngo 1.27.4\n');
  writeFile(dir, 'outbox.go', 'package backend\nimport _ "github.com/StuHelper/stuhelper-platform/outbox"\ntype OutboxReader interface{ PendingOutbox() }\nconst sqlNotify = "SELECT pg_notify(\'catalog_outbox\', \'1\')"\n');
  writeFile(dir, 'postgres/queries/outbox.sql', '-- name: ListPendingOutbox :many\nSELECT 1;\nSELECT pg_notify(\'reviews_outbox\', \'1\');\n');
  const errs = checkStandards(dir, { gates: ['go-outbox'], requireOutboxRelay: true });
  assert(errs.some(e => /legacy PendingOutbox\/ConfirmOutbox polling port is forbidden/.test(e)));
  assert(errs.some(e => /duplicate private pg_notify \*_outbox channel is forbidden/.test(e)));
  assert(errs.some(e => /does not call stuhelper-platform\/outbox Queue\.RelayBatch/.test(e)));

  const clean = makeTempDir(t);
  writeFile(clean, 'go.mod', 'module github.com/StuHelper/stuhelper-backend\n\ngo 1.27.4\n');
  writeFile(clean, 'relay.go', 'package backend\nimport ("context"; "github.com/StuHelper/stuhelper-platform/outbox")\nfunc pump(ctx context.Context, q *outbox.Queue) { _, _ = q.RelayBatch(ctx, nil, 10, nil) }\n');
  assert.deepEqual(checkStandards(clean, { gates: ['go-outbox'], requireOutboxRelay: true }), []);
});

test('GATE-FE-QUERY blocks manual onMounted data fetches and requires URL query bindings on non-PII admin views', (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'package.json', JSON.stringify({ name: '@stuhelper/admin' }));
  writeFile(dir, 'src/features/billing/ConfigView.vue', '<script setup lang="ts">\nimport { onMounted } from "vue";\nimport { fetchRules } from "./api";\nasync function load() { await fetchRules(); }\nonMounted(() => { void load(); });\n</script>\n');
  writeFile(dir, 'src/features/academic/ImportView.vue', '<script setup lang="ts">\nimport { useScopedQuery } from "../../shared/composables/async";\nuseScopedQuery();\n</script>\n<template><div /></template>\n');
  const errs = checkStandards(dir, { gates: ['fe-query'] });
  assert(errs.some(e => /ConfigView\.vue: manual onMounted data fetching without TanStack Vue Query is forbidden/.test(e)));
  assert(errs.some(e => /ImportView\.vue: required non-PII view must bind filter\/tab state via URL \?query/.test(e)));

  // Unused URL query binding must fail; reading it in template or script passes.
  writeFile(dir, 'src/features/academic/ImportView.vue', '<script setup lang="ts">\nimport { useOptionalRouteQuery } from "../../shared/route-query";\nconst stateFilter = useOptionalRouteQuery("state");\n</script>\n<template><div /></template>\n');
  const unusedErrs = checkStandards(dir, { gates: ['fe-query'] });
  assert(unusedErrs.some(e => /ImportView\.vue: URL \?query binding \(stateFilter\) is declared but never read/.test(e)));

  writeFile(dir, 'src/features/academic/ImportView.vue', '<script setup lang="ts">\nimport { useOptionalRouteQuery } from "../../shared/route-query";\nconst stateFilter = useOptionalRouteQuery("state");\n</script>\n<template><div>{{ stateFilter }}</div></template>\n');
  fs.rmSync(path.join(dir, 'src/features/billing/ConfigView.vue'));
  assert.deepEqual(checkStandards(dir, { gates: ['fe-query'] }), []);
});

test('GATE-SDK-INTERNAL and miniprogram GATE-SDK-DOMAINS forbid hardcoded /api/v1/ paths', (t) => {
  const sdk = makeTempDir(t);
  writeFile(sdk, 'src/academic.ts', 'export function bad(http: any) { return http.request("/api/v1/catalog/courses"); }\n');
  writeFile(sdk, 'src/domains/catalog.ts', 'export const ok = "/api/v1/catalog/courses";\n');
  const sdkErrs = checkStandards(sdk, { gates: ['sdk-internal'] });
  assert.equal(sdkErrs.length, 1);
  assert.match(sdkErrs[0], /GATE-SDK-INTERNAL src\/academic\.ts/);

  const mp = makeTempDir(t);
  writeFile(mp, 'package.json', JSON.stringify({ name: '@stuhelper/miniprogram' }));
  writeFile(mp, 'src/services/guard.ts', 'import { createGuardDomain } from "@stuhelper/sdk/domains/guard";\nimport { createCatalogObjectBatcher } from "@stuhelper/sdk/batch";\ncreateGuardDomain({ transport: null as never });\ncreateCatalogObjectBatcher(async () => []);\nexport function bad(http: any) { return http.request("/api/v1/guard/pass"); }\n');
  const mpErrs = checkStandards(mp, { gates: ['sdk-domains'] });
  assert.equal(mpErrs.length, 1);
  assert.match(mpErrs[0], /GATE-SDK-DOMAINS src\/services\/guard\.ts: hardcoded \/api\/v1\/ path/);
});

test('GATE-FE-QUERY uses Vue compiler & Babel scope for async.ts exports, computed history writes, LegalView hash-only exemption, and commented scripts', (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'src/api/custody.ts', 'export const x = 1;\n');
  writeFile(dir, 'src/shared/composables/async.ts', 'const helpers = { a: () => {} };\nexport const { a: useAsync } = helpers;\nexport * from "./other";\n');
  writeFile(dir, 'src/features/academic/MyReviewsView.vue', '<script setup lang="ts">\nimport * as asyncMod from "../../shared/composables/async";\nasyncMod.usePaged();\n</script>\n');
  writeFile(dir, 'src/features/fake/BackLink.vue', '<script setup lang="ts">\nwindow.history["replaceState"]?.({ evil: 1 }, "");\n</script>\n');
  writeFile(dir, 'src/features/legal/LegalView.vue', '<script setup lang="ts">\nwindow.history.replaceState(window.history.state.draft, "", "#s1");\n</script>\n');
  const errs = checkStandards(dir, { gates: ['fe-query'] });
  assert(errs.some(e => /src\/api\/ directory is forbidden/.test(e)));
  assert(errs.some(e => /forbidden export useAsync/.test(e)));
  assert(errs.some(e => /forbidden wildcard re-export/.test(e)));
  assert(errs.some(e => /forbidden usePaged reference/.test(e)));
  assert(errs.some(e => /src\/features\/fake\/BackLink\.vue: forbidden history\.replaceState/.test(e)));
  assert(errs.some(e => /src\/features\/legal\/LegalView\.vue: forbidden history\.replaceState/.test(e)));

  // Clean workspace: local history param, unrelated paginator.usePaged(), commented <script>, read-only history.state, and hash-only LegalView.vue replaceState.
  const clean = makeTempDir(t);
  writeFile(clean, 'src/shared/composables/async.ts', 'export function useScopedQuery() {}\n');
  writeFile(clean, 'src/demo.ts', 'import { history } from "./history";\nconst paginator = { usePaged() { return true; } };\nexport const ok = paginator.usePaged();\nexport function localHistory() { history.pushState(); }\n');
  writeFile(clean, 'src/generic.vue', '<script setup lang="ts">\nconst value = ref<string>("");\nexport { value };\n</script>\n<template>\n  <img src="/brand.png" alt="">\n  <input type="text">\n  <br>\n</template>\n');
  writeFile(clean, 'src/commented.vue', '<template><div /></template>\n<!-- <script setup lang="ts">history.replaceState({}, "");</script> -->\n');
  writeFile(clean, 'src/components/BackLink.vue', '<script setup lang="ts">\n// history.replaceState({}, "")\nconst hasBack = window.history.state !== null && Boolean(window.history.state?.back);\n</script>\n');
  writeFile(clean, 'src/features/legal/LegalView.vue', '<script setup lang="ts">\nwindow.history.replaceState(window.history.state, "", "#s1");\n</script>\n');
  assert.deepEqual(checkStandards(clean, { gates: ['fe-query'] }), []);
});

test('GATE-SDK-DOMAINS requires unshadowed runtime invocation in active scripts (ignoring commented Vue scripts and shadowed params)', (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'src/features/catalog/shadowed.ts', `import { createCatalogDomain } from "@stuhelper/sdk/domains/catalog";
import { createCatalogObjectBatcher } from "@stuhelper/sdk/batch";
export type DomainRet = ReturnType<typeof createCatalogDomain>;
export { createCatalogObjectBatcher };
export function demo(createDomain: () => void) {
  createDomain();
  if (true) { var createCatalogDomain = () => {}; var createCatalogObjectBatcher = () => {}; }
  createCatalogDomain();
  createCatalogObjectBatcher();
}
export const inspected = createCatalogDomain.toString() + createCatalogObjectBatcher.toString();
`);
  writeFile(dir, 'src/features/catalog/commented.vue', `<template><div /></template>
<!-- <script setup lang="ts">
import { createCatalogDomain } from "@stuhelper/sdk/domains/catalog";
import { createCatalogObjectBatcher } from "@stuhelper/sdk/batch";
createCatalogDomain();
createCatalogObjectBatcher();
</script> -->
`);
  const errs = checkStandards(dir, { gates: ['sdk-domains'] });
  assert(errs.some(e => /@stuhelper\/sdk\/domains\/\*/.test(e)));
  assert(errs.some(e => /@stuhelper\/sdk\/batch/.test(e)));

  writeFile(dir, 'src/features/catalog/runtime.ts', `import { createCatalogDomain } from "@stuhelper/sdk/domains/catalog";
import * as batchSdk from "@stuhelper/sdk/batch";
export const catalog = createCatalogDomain({ transport: null as never });
export const batcher = batchSdk.createCatalogObjectBatcher(async () => []);
`);
  assert.deepEqual(checkStandards(dir, { gates: ['sdk-domains'] }), []);
});

test('GATE-GO-OUTBOX requires SECURITY DEFINER prune_delivered_outbox and REVOKE FROM PUBLIC for every outbox_events schema', (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'go.mod', 'module github.com/StuHelper/stuhelper-demo\n\ngo 1.26.2\n');
  writeFile(dir, 'postgres/outbox.go', 'package postgres\nimport _ "github.com/StuHelper/stuhelper-platform/outbox"\n');
  writeFile(dir, 'postgres/migrations/00001_init.sql', '-- +goose Up\nCREATE TABLE demo.outbox_events (id uuid PRIMARY KEY);\n-- +goose Down\nDROP TABLE demo.outbox_events;\n');
  const missing = checkStandards(dir, { gates: ['go-outbox'] });
  assert(missing.some(e => /GATE-GO-OUTBOX demo: schema defines demo\.outbox_events without SECURITY DEFINER demo\.prune_delivered_outbox/.test(e)));

  writeFile(
    dir,
    'postgres/migrations/00002_prune.sql',
    `-- +goose Up
CREATE OR REPLACE FUNCTION demo.prune_delivered_outbox(p_before timestamptz, p_limit integer)
RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$ SELECT 0::bigint; $$;
REVOKE ALL ON FUNCTION demo.prune_delivered_outbox(timestamptz, integer) FROM PUBLIC;
-- +goose Down
DROP FUNCTION IF EXISTS demo.prune_delivered_outbox(timestamptz, integer);
`,
  );
  assert.deepEqual(checkStandards(dir, { gates: ['go-outbox'] }), []);
});

test('GATE-GO-ETAG rejects shell ReadThroughCache.Get closures and unhandled RespondConditionalRevision errors', (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'go.mod', 'module github.com/StuHelper/stuhelper-demo\n\ngo 1.26.2\n');
  writeFile(
    dir,
    'httpapi/handler.go',
    `package httpapi
import (
	"context"
	"encoding/json"
	"net/http"
	"github.com/StuHelper/stuhelper-platform/cache"
	"github.com/StuHelper/stuhelper-platform/transport"
)
type svc struct { c *cache.ReadThroughCache[string, transport.EncodedPayload] }
func (s *svc) load(context.Context) (any, error) { return nil, nil }
func (s *svc) bad(w http.ResponseWriter, r *http.Request) {
	page, _ := s.load(r.Context())
	_, _ = s.c.Get(r.Context(), "k", func(context.Context) (transport.EncodedPayload, error) {
		raw, err := json.Marshal(page)
		return transport.EncodedPayload{ETagRevision: "1", RawJSON: raw}, err
	})
	transport.RespondConditionalRevision(w, r, "scope", "1", false, func() (any, error) {
		return s.load(r.Context())
	})
}
`,
  );
  const errs = checkStandards(dir, { gates: ['go-etag'] });
  assert(errs.some(e => /ReadThroughCache\.Get loader closure only serializes pre-loaded outer data/.test(e)));
  assert(errs.some(e => /unhandled error from transport\.RespondConditionalRevision/.test(e)));

  writeFile(
    dir,
    'httpapi/handler.go',
    `package httpapi
import (
	"context"
	"net/http"
	"github.com/StuHelper/stuhelper-platform/cache"
	"github.com/StuHelper/stuhelper-platform/transport"
)
type svc struct { c *cache.ReadThroughCache[string, transport.EncodedPayload] }
func (s *svc) load(context.Context) (any, error) { return nil, nil }
func (s *svc) good(w http.ResponseWriter, r *http.Request) error {
	_, _ = s.c.Get(r.Context(), "k", func(ctx context.Context) (transport.EncodedPayload, error) {
		page, err := s.load(ctx)
		if err != nil {
			return transport.EncodedPayload{}, err
		}
		return transport.EncodeJSONPayload("1", page)
	})
	if err := transport.RespondConditionalRevision(w, r, "scope", "1", false, func() (any, error) {
		return s.load(r.Context())
	}); err != nil {
		return err
	}
	return nil
}
`,
  );
  assert.deepEqual(checkStandards(dir, { gates: ['go-etag'] }), []);
});

test('GATE-FE-QUERY enforces async.ts setter state invariants for cleared and hasLoaded', (t) => {
  const dir = makeTempDir(t);
  writeFile(
    dir,
    'src/shared/composables/async.ts',
    `import { computed, ref } from 'vue';
export function useScopedQuery() {
  const cleared = ref(false);
  const hasLoaded = ref(false);
  const data = computed({
    get() { return undefined; },
    set(next) {
      if (cleared.value) return;
      void next;
    },
  });
  return { data };
}
`,
  );
  const errs = checkStandards(dir, { gates: ['fe-query'] });
  assert(errs.some(e => /useScopedQuery data computed setter must reset cleared\.value = false and hasLoaded\.value = true/.test(e)));

  writeFile(
    dir,
    'src/shared/composables/async.ts',
    `import { computed, ref } from 'vue';
export function useScopedQuery() {
  const cleared = ref(false);
  const hasLoaded = ref(false);
  const data = computed({
    get() { return undefined; },
    set(next) {
      if (next === undefined) return;
      cleared.value = false;
      hasLoaded.value = true;
    },
  });
  return { data };
}
`,
  );
  assert.deepEqual(checkStandards(dir, { gates: ['fe-query'] }), []);
});
