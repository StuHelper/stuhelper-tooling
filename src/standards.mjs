import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseBabel } from '@babel/parser';
import { parse as parseVueTemplate, NodeTypes as VueNodeTypes } from '@vue/compiler-dom';
import { parse as parseYaml } from 'yaml';

export const ALL_GATES = [
  'go-pgxpool',
  'go-sqlc',
  'go-outbox',
  'go-etag',
  'fe-query',
  'sdk-domains',
  'sdk-internal',
];

const GO_GATES = new Set(['go-pgxpool', 'go-sqlc', 'go-outbox', 'go-etag']);
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', '.tools', 'test-results', 'playwright-report', 'vendor']);
const goAnalyzerPath = fileURLToPath(new URL('./go-standards.go', import.meta.url));

function walkFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, predicate, out);
    else if (predicate(full, entry.name)) out.push(full);
  }
  return out;
}

function rel(root, file) {
  return path.relative(root, file).replaceAll(path.sep, '/');
}

function readGoModulePath(root) {
  const modFile = path.join(root, 'go.mod');
  if (!fs.existsSync(modFile)) return '';
  for (const rawLine of fs.readFileSync(modFile, 'utf8').split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('//')) continue;
    const match = /^module\s+(.+)$/.exec(line);
    if (!match) continue;
    const cleaned = match[1].replace(/\/\/.*$/, '').trim();
    const quoted = /^"([^"]+)"$/.exec(cleaned) ?? /^`([^`]+)`$/.exec(cleaned);
    if (quoted) return quoted[1];
    return cleaned.split(/\s+/)[0] ?? '';
  }
  return '';
}

function isIdentChar(ch) {
  return Boolean(ch && /[a-zA-Z0-9_$]/.test(ch));
}

// PostgreSQL 18 SQL lexical stripper for DDL/DML scanning:
// - Replaces line comments (`-- ...`) and nested block comments (`/* ... */`) with a space
//   (preserving newlines so token boundaries like `CREATE/*c*/TABLE` never glue together).
// - Replaces standard strings (`'...'`), escape strings (`E'...'` with `\'`), and dollar-quoted
//   strings (`$tag$...$tag$`) with `''` so SQL inside string data never triggers DDL false positives.
function stripSqlForDdlScan(sql) {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      out += ' ';
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      out += ' ';
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          if (sql[i] === '\n') out += '\n';
          i++;
        }
      }
      continue;
    }
    if ((ch === 'E' || ch === 'e') && next === '\'' && !isIdentChar(sql[i - 1])) {
      out += '\'\'';
      i += 2;
      while (i < n) {
        if (sql[i] === '\\' && i + 1 < n) {
          if (sql[i + 1] === '\n') out += '\n';
          i += 2;
          continue;
        }
        if (sql[i] === '\'' && sql[i + 1] === '\'') {
          i += 2;
          continue;
        }
        if (sql[i] === '\'') {
          i++;
          break;
        }
        if (sql[i] === '\n') out += '\n';
        i++;
      }
      continue;
    }
    if (ch === '\'') {
      out += '\'\'';
      i++;
      while (i < n) {
        if (sql[i] === '\'' && sql[i + 1] === '\'') {
          i += 2;
          continue;
        }
        if (sql[i] === '\'') {
          i++;
          break;
        }
        if (sql[i] === '\n') out += '\n';
        i++;
      }
      continue;
    }
    if (ch === '$') {
      const tagMatch = /^\$([a-zA-Z_][a-zA-Z0-9_]*)?\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end !== -1) {
          out += '\'\'';
          i = end + tag.length;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Parses Goose directives outside block comments while preserving line comments (`-- ...`)
 * and SQL string literals. Matches pressly/goose rules: exactly one `-- +goose Up`,
 * at most one `-- +goose Down` after `Up`.
 */
function parseGooseMigration(rawSql, displayPath) {
  const errors = [];
  let withoutBlockComments = '';
  let i = 0;
  const n = rawSql.length;
  while (i < n) {
    const ch = rawSql[i];
    const next = rawSql[i + 1];
    // Preserve full `-- ...` line comments so `/*` inside a line comment never starts a block comment.
    if (ch === '-' && next === '-') {
      while (i < n && rawSql[i] !== '\n') {
        withoutBlockComments += rawSql[i++];
      }
      continue;
    }
    if ((ch === 'E' || ch === 'e') && next === '\'' && !isIdentChar(rawSql[i - 1])) {
      withoutBlockComments += rawSql[i++] + rawSql[i++];
      while (i < n) {
        if (rawSql[i] === '\\' && i + 1 < n) {
          withoutBlockComments += rawSql[i] + rawSql[i + 1];
          i += 2;
          continue;
        }
        withoutBlockComments += rawSql[i];
        if (rawSql[i] === '\'' && rawSql[i + 1] === '\'') {
          withoutBlockComments += rawSql[i + 1];
          i += 2;
          continue;
        }
        if (rawSql[i] === '\'') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '\'') {
      withoutBlockComments += rawSql[i++];
      while (i < n) {
        withoutBlockComments += rawSql[i];
        if (rawSql[i] === '\'' && rawSql[i + 1] === '\'') {
          withoutBlockComments += rawSql[i + 1];
          i += 2;
          continue;
        }
        if (rawSql[i] === '\'') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      withoutBlockComments += ' ';
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (rawSql[i] === '/' && rawSql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (rawSql[i] === '*' && rawSql[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          if (rawSql[i] === '\n') withoutBlockComments += '\n';
          i++;
        }
      }
      continue;
    }
    withoutBlockComments += ch;
    i++;
  }

  const lines = withoutBlockComments.split(/\r?\n/);
  let upCount = 0;
  let downCount = 0;
  let upLine = -1;
  let downLine = -1;
  const upLines = [];
  let section = 'none';

  for (let idx = 0; idx < lines.length; idx++) {
    const trimmed = lines[idx].trim();
    if (/^--\s*\+goose\s+Up\b/.test(trimmed)) {
      upCount++;
      if (upLine === -1) upLine = idx;
      section = 'up';
      continue;
    }
    if (/^--\s*\+goose\s+Down\b/.test(trimmed)) {
      downCount++;
      if (downLine === -1) downLine = idx;
      section = 'down';
      continue;
    }
    if (section === 'up') {
      upLines.push(lines[idx]);
    }
  }

  if (upCount === 0) {
    errors.push(`GATE-GO-SQLC ${displayPath}: missing "-- +goose Up" directive`);
  } else if (upCount > 1) {
    errors.push(`GATE-GO-SQLC ${displayPath}: duplicate "-- +goose Up" directives (${upCount} found)`);
  }
  if (downCount > 1) {
    errors.push(`GATE-GO-SQLC ${displayPath}: duplicate "-- +goose Down" directives (${downCount} found)`);
  }
  if (upLine !== -1 && downLine !== -1 && downLine < upLine) {
    errors.push(`GATE-GO-SQLC ${displayPath}: "-- +goose Down" appears before "-- +goose Up"`);
  }

  return { errors, upSql: upLines.join('\n') };
}

function findPostgresDirs(root) {
  const dirs = [];
  function scan(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === 'postgres') dirs.push(full);
      else scan(full);
    }
  }
  scan(root);
  return dirs;
}

function runGoAnalyzer(root, goGates) {
  if (goGates.length === 0) {
    return { errors: [], imports_platform_outbox: false, uses_platform_cache: false, uses_outbox_relay_batch: false };
  }
  const stdout = execFileSync(
    'go',
    ['run', goAnalyzerPath, '--root', root, '--gates', goGates.join(',')],
    {
      cwd: path.dirname(goAnalyzerPath),
      encoding: 'utf8',
      env: { ...process.env, GOWORK: 'off' },
      timeout: 60_000,
    },
  );
  return JSON.parse(stdout);
}

function isStringOrStringArray(val) {
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val) && val.length > 0) {
    return val.every(item => typeof item === 'string' && item.trim().length > 0);
  }
  return false;
}

function validateSqlcConfig(configPath, pgRel) {
  const errors = [];
  let doc;
  try {
    doc = parseYaml(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    return [`GATE-GO-SQLC ${pgRel}: invalid sqlc.yaml (${err.message})`];
  }
  const validVersion = doc && typeof doc === 'object' && (doc.version === 2 || doc.version === '2');
  if (!validVersion || !Array.isArray(doc.sql) || doc.sql.length === 0) {
    return [`GATE-GO-SQLC ${pgRel}: sqlc.yaml must declare version: "2" and non-empty sql entries`];
  }
  for (const [idx, entry] of doc.sql.entries()) {
    if (!entry || typeof entry !== 'object') {
      errors.push(`GATE-GO-SQLC ${pgRel}: sqlc.yaml sql[${idx}] is invalid`);
      continue;
    }
    if (entry.engine !== 'postgresql') {
      errors.push(`GATE-GO-SQLC ${pgRel}: sqlc.yaml sql[${idx}].engine must be "postgresql"`);
    }
    if (!isStringOrStringArray(entry.queries)) {
      errors.push(`GATE-GO-SQLC ${pgRel}: sqlc.yaml sql[${idx}].queries must be a non-empty string or list of strings`);
    }
    if (!isStringOrStringArray(entry.schema)) {
      errors.push(`GATE-GO-SQLC ${pgRel}: sqlc.yaml sql[${idx}].schema must be a non-empty string or list of strings`);
    }
    if (entry.gen?.go?.sql_package !== 'pgx/v5') {
      errors.push(`GATE-GO-SQLC ${pgRel}: sqlc.yaml sql[${idx}].gen.go.sql_package must be "pgx/v5"`);
    }
  }
  return errors;
}

function checkGoSqlcStructure(root) {
  const errors = [];
  const pgDirs = findPostgresDirs(root);
  if (pgDirs.length === 0) {
    errors.push('GATE-GO-SQLC: no postgres/ directory found in repository');
  }
  for (const pgDir of pgDirs) {
    const pgRel = rel(root, pgDir);
    const migDir = path.join(pgDir, 'migrations');
    if (!fs.existsSync(migDir)) {
      errors.push(`GATE-GO-SQLC ${pgRel}: missing migrations/ directory (pressly/goose/v3 required)`);
    } else {
      const sqlFiles = fs.readdirSync(migDir).filter(f => f.endsWith('.sql')).sort();
      if (sqlFiles.length === 0) {
        errors.push(`GATE-GO-SQLC ${pgRel}/migrations: no SQL migration files found`);
      }
      const seenVersions = new Set();
      let prev = 0;
      for (const f of sqlFiles) {
        const m = /^(\d{5})_[a-z0-9_]+\.sql$/.exec(f);
        if (!m) {
          errors.push(`GATE-GO-SQLC ${pgRel}/migrations/${f}: migration filename must match 00001_name.sql`);
          continue;
        }
        const ver = Number(m[1]);
        if (seenVersions.has(ver) || ver <= prev) {
          errors.push(`GATE-GO-SQLC ${pgRel}/migrations/${f}: migration version must be strictly increasing and unique`);
        }
        seenVersions.add(ver);
        prev = ver;
        const content = fs.readFileSync(path.join(migDir, f), 'utf8');
        const goose = parseGooseMigration(content, `${pgRel}/migrations/${f}`);
        errors.push(...goose.errors);
      }
    }
    const sqlcCandidates = [
      path.join(pgDir, 'sqlc.yaml'),
      path.join(path.dirname(pgDir), 'sqlc.yaml'),
      path.join(root, 'sqlc.yaml'),
    ];
    const foundConfig = sqlcCandidates.find(p => fs.existsSync(p));
    if (!foundConfig) {
      errors.push(`GATE-GO-SQLC ${pgRel}: missing sqlc.yaml`);
    } else {
      errors.push(...validateSqlcConfig(foundConfig, pgRel));
    }
  }
  return errors;
}

const SQL_IDENT = `(?:"([^"]+)"|([a-zA-Z_][a-zA-Z0-9_]*))`;
const QUALIFIED_OUTBOX_EVENTS_RE = new RegExp(
  `\\bCREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:${SQL_IDENT}\\s*\\.\\s*)?(?:"outbox_events"|outbox_events)(?=[\\s(;]|$)`,
  'gi',
);
const CREATE_LEGACY_OUTBOX_RE = new RegExp(
  `\\bCREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:${SQL_IDENT}\\s*\\.\\s*)?(?:"(outbox|commerce_outbox|ops_alert_policy_outbox)"|(outbox|commerce_outbox|ops_alert_policy_outbox))(?=[\\s(;]|$)`,
  'gi',
);
const DROP_TABLE_STMT_RE = /\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]+)$/i;
const TABLE_TARGET_RE = new RegExp(
  `^(?:${SQL_IDENT}\\s*\\.\\s*)?${SQL_IDENT}(?:\\s+(?:CASCADE|RESTRICT))?$`,
  'i',
);
const SET_SEARCH_PATH_RE = new RegExp(
  `^SET\\s+(?:(?:LOCAL|SESSION)\\s+)?search_path\\s*(?:TO|=)\\s*${SQL_IDENT}`,
  'i',
);
const INSERT_OUTBOX_EVENTS_HEAD_RE = new RegExp(
  `^\\s*INSERT\\s+INTO\\s+(?:${SQL_IDENT}\\s*\\.\\s*)?(?:"outbox_events"|outbox_events)(?=[\\s(])`,
  'i',
);
const TOP_LEVEL_FROM_LEGACY_RE = new RegExp(
  `\\b(?:FROM|JOIN)\\s+(?:ONLY\\s+)?(?:${SQL_IDENT}\\s*\\.\\s*)?(?:"(outbox|commerce_outbox|ops_alert_policy_outbox)"|(outbox|commerce_outbox|ops_alert_policy_outbox))(?=[\\s,;)]|$)`,
  'gi',
);
const LEGACY_OUTBOX_NAMES = new Set(['outbox', 'commerce_outbox', 'ops_alert_policy_outbox']);

// Preserve PostgreSQL case-sensitivity for quoted identifiers, fold unquoted identifiers to lowercase.
function pgIdent(quoted, bare) {
  if (quoted !== undefined) return quoted;
  if (bare !== undefined) return bare.toLowerCase();
  return '';
}

function tableKey(schema, table, activeSearchPath = '') {
  const effectiveSchema = schema || activeSearchPath;
  return effectiveSchema ? `${effectiveSchema}.${table}` : table;
}

// Strip WHERE predicates (at every SELECT nesting depth, up to closing `)` or outer set-op/clause)
// and `[NOT] EXISTS (...)` subqueries so real FROM / derived-table sources are preserved while
// predicate-only references (including inside derived tables) never count as row copies.
function extractSelectSourceClause(selectBody) {
  let out = '';
  let i = 0;
  const n = selectBody.length;
  while (i < n) {
    if (!isIdentChar(selectBody[i - 1])) {
      const rest = selectBody.slice(i);
      const existsMatch = /^(?:NOT\s+)?EXISTS\s*\(/i.exec(rest);
      if (existsMatch) {
        i += existsMatch[0].length;
        let subDepth = 1;
        while (i < n && subDepth > 0) {
          if (selectBody[i] === '(') subDepth++;
          else if (selectBody[i] === ')') subDepth--;
          i++;
        }
        out += ' ';
        continue;
      }
      if (/^WHERE\b/i.test(rest)) {
        i += 5;
        let subDepth = 0;
        while (i < n) {
          const c = selectBody[i];
          if (c === '(') {
            subDepth++;
            i++;
            continue;
          }
          if (c === ')') {
            if (subDepth === 0) break; // End of enclosing subquery; keep `)` in output.
            subDepth--;
            i++;
            continue;
          }
          if (subDepth === 0 && !isIdentChar(selectBody[i - 1])) {
            if (/^(?:UNION|INTERSECT|EXCEPT|GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT|OFFSET|FETCH|RETURNING|ON\s+CONFLICT)\b/i.test(selectBody.slice(i))) {
              break;
            }
          }
          i++;
        }
        out += ' ';
        continue;
      }
    }
    out += selectBody[i];
    i++;
  }
  return out;
}

function extractDroppedLegacyTables(stmt, activeSearchPath) {
  const m = DROP_TABLE_STMT_RE.exec(stmt);
  if (!m) return [];
  const out = [];
  for (const rawTarget of m[1].split(',')) {
    const cleaned = rawTarget.trim().replace(/\s+(?:CASCADE|RESTRICT)\s*$/i, '').trim();
    const tm = TABLE_TARGET_RE.exec(cleaned);
    if (!tm) continue;
    const schema = pgIdent(tm[1], tm[2]);
    const table = pgIdent(tm[3], tm[4]);
    if (LEGACY_OUTBOX_NAMES.has(table)) {
      out.push({ schema: schema || activeSearchPath, key: tableKey(schema, table, activeSearchPath) });
    }
  }
  return out;
}

function stripSqlCommentsOnly(sql) {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      out += ' ';
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      out += ' ';
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          if (sql[i] === '\n') out += '\n';
          i++;
        }
      }
      continue;
    }
    if (ch === '\'') {
      out += ch;
      i++;
      while (i < n) {
        out += sql[i];
        if (sql[i] === '\'' && sql[i + 1] === '\'') {
          out += sql[i + 1];
          i += 2;
          continue;
        }
        if (sql[i] === '\'') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const LEGACY_OUTBOX_SQLC_NAME_RE = /^--\s*name:\s*(ListPendingOutbox|PendingOutbox|ConfirmOutbox|ConfirmOutboxByEnvelopeID)\b/m;
const LEGACY_OUTBOX_PG_NOTIFY_RE = /\bpg_notify\s*\(\s*'[^']*_outbox'|\bNOTIFY\s+"?[a-zA-Z0-9_]*_outbox\b/i;
const CREATE_PRUNE_OUTBOX_FN_RE = /\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:"([^"]+)"|([a-zA-Z_][a-zA-Z0-9_]*))\s*\.\s*(?:"prune_delivered_outbox"|prune_delivered_outbox)\s*\(/i;
const REVOKE_PRUNE_OUTBOX_FN_RE = /\bREVOKE\s+ALL\s+ON\s+FUNCTION\s+([\s\S]+?)\s+FROM\s+PUBLIC\b/i;
const PRUNE_FN_SCHEMA_RE = /(?:"([^"]+)"|([a-zA-Z_][a-zA-Z0-9_]*))\s*\.\s*(?:"prune_delivered_outbox"|prune_delivered_outbox)\s*\(/gi;

function checkGoOutboxSql(root, goReport, options = {}) {
  const importsPlatformOutbox = typeof goReport === 'boolean' ? goReport : Boolean(goReport?.imports_platform_outbox);
  const usesOutboxRelayBatch = typeof goReport === 'boolean' ? false : Boolean(goReport?.uses_outbox_relay_batch);
  const errors = [];
  const modPath = readGoModulePath(root);
  const isPlatform = modPath === 'github.com/StuHelper/stuhelper-platform';

  let hasOutboxEventsTable = false;
  const outboxSchemas = new Set();
  const pruneDefinerSchemas = new Set();
  const pruneRevokedSchemas = new Set();
  const legacyInInitialByDir = new Map();
  const replacedLegacyByDir = new Map();

  const sqlFiles = walkFiles(root, (_, name) => name.endsWith('.sql')).sort();
  for (const file of sqlFiles) {
    const r = rel(root, file);
    const dir = path.dirname(r);
    const raw = fs.readFileSync(file, 'utf8');
    const migMatch = /(?:^|\/)migrations\/(\d{5})_[^/]+\.sql$/.exec(r);
    const isMigration = Boolean(migMatch);
    const migVersion = migMatch ? Number(migMatch[1]) : -1;
    const isInitialMig = isMigration && migVersion === 1;
    const isLaterMig = isMigration && migVersion > 1;
    if (!isMigration && !isPlatform) {
      if (LEGACY_OUTBOX_SQLC_NAME_RE.test(raw)) {
        errors.push(`GATE-GO-OUTBOX ${r}: legacy PendingOutbox/ConfirmOutbox polling port is forbidden; drive delivery exclusively via stuhelper-platform/outbox Queue.RelayBatch`);
      }
      const commentsStripped = stripSqlCommentsOnly(raw);
      if (LEGACY_OUTBOX_PG_NOTIFY_RE.test(commentsStripped)) {
        errors.push(`GATE-GO-OUTBOX ${r}: duplicate private pg_notify *_outbox channel is forbidden; let stuhelper-platform/outbox Queue.Enqueue notify`);
      }
    }

    let activeSql = raw;
    let gooseValid = true;
    if (isMigration) {
      const parsed = parseGooseMigration(raw, r);
      gooseValid = parsed.errors.length === 0;
      activeSql = parsed.upSql || raw;
    }
    const stripped = stripSqlForDdlScan(activeSql);
    const statements = stripped.split(';').map(s => s.trim()).filter(Boolean);

    // Track per-file statement indices in execution order: CREATE outbox_events -> INSERT...SELECT -> DROP legacy.
    let activeSearchPath = '';
    const createdEventsOrder = new Map(); // schema -> first stmt index
    const migratedLegacyOrder = new Map(); // qualified key -> first stmt index

    for (let idx = 0; idx < statements.length; idx++) {
      const stmt = statements[idx];
      const spMatch = SET_SEARCH_PATH_RE.exec(stmt);
      if (spMatch) {
        activeSearchPath = pgIdent(spMatch[1], spMatch[2]);
        continue;
      }

      for (const match of stmt.matchAll(QUALIFIED_OUTBOX_EVENTS_RE)) {
        hasOutboxEventsTable = true;
        const effSchema = pgIdent(match[1], match[2]) || activeSearchPath;
        if (isMigration && effSchema) outboxSchemas.add(effSchema);
        if (!createdEventsOrder.has(effSchema)) createdEventsOrder.set(effSchema, idx);
      }

      if (isMigration) {
        const fnMatch = CREATE_PRUNE_OUTBOX_FN_RE.exec(stmt);
        if (fnMatch && /\bSECURITY\s+DEFINER\b/i.test(stmt)) {
          const fnSchema = pgIdent(fnMatch[1], fnMatch[2]);
          if (fnSchema) pruneDefinerSchemas.add(fnSchema);
        }
        const revokeMatch = REVOKE_PRUNE_OUTBOX_FN_RE.exec(stmt);
        if (revokeMatch) {
          for (const m of revokeMatch[1].matchAll(PRUNE_FN_SCHEMA_RE)) {
            const revSchema = pgIdent(m[1], m[2]);
            if (revSchema) pruneRevokedSchemas.add(revSchema);
          }
        }
      }

      if (isPlatform) continue;

      for (const match of stmt.matchAll(CREATE_LEGACY_OUTBOX_RE)) {
        const schema = pgIdent(match[1], match[2]);
        const table = pgIdent(match[3], match[4]);
        const key = tableKey(schema, table, activeSearchPath);
        if (isInitialMig) {
          if (!legacyInInitialByDir.has(dir)) legacyInInitialByDir.set(dir, new Set());
          legacyInInitialByDir.get(dir).add(key);
        } else {
          errors.push(`GATE-GO-OUTBOX ${r}: forbidden private outbox table "${key}" DDL; use stuhelper-platform/outbox outbox_events`);
        }
      }

      if (isLaterMig && gooseValid) {
        const headMatch = INSERT_OUTBOX_EVENTS_HEAD_RE.exec(stmt);
        if (headMatch) {
          const dstSchema = pgIdent(headMatch[1], headMatch[2]) || activeSearchPath;
          const createIdx = createdEventsOrder.get(dstSchema);
          if (createIdx !== undefined && createIdx < idx) {
            const sourceClause = extractSelectSourceClause(stmt.slice(headMatch[0].length));
            if (/\bSELECT\b/i.test(sourceClause)) {
              for (const fm of sourceClause.matchAll(TOP_LEVEL_FROM_LEGACY_RE)) {
                const srcSchema = pgIdent(fm[1], fm[2]) || activeSearchPath;
                const srcTable = pgIdent(fm[3], fm[4]);
                if (srcSchema === dstSchema) {
                  const key = tableKey(srcSchema, srcTable);
                  if (!migratedLegacyOrder.has(key)) migratedLegacyOrder.set(key, idx);
                }
              }
            }
          }
        }

        for (const dropped of extractDroppedLegacyTables(stmt, activeSearchPath)) {
          const createIdx = createdEventsOrder.get(dropped.schema);
          const insertIdx = migratedLegacyOrder.get(dropped.key);
          if (createIdx !== undefined && insertIdx !== undefined && createIdx < insertIdx && insertIdx < idx) {
            if (!replacedLegacyByDir.has(dir)) replacedLegacyByDir.set(dir, new Set());
            replacedLegacyByDir.get(dir).add(dropped.key);
          }
        }
      }
    }
  }

  for (const schema of [...outboxSchemas].sort()) {
    if (!pruneDefinerSchemas.has(schema) || !pruneRevokedSchemas.has(schema)) {
      errors.push(`GATE-GO-OUTBOX ${schema}: schema defines ${schema}.outbox_events without SECURITY DEFINER ${schema}.prune_delivered_outbox(...) and REVOKE ALL FROM PUBLIC`);
    }
  }

  if (isPlatform) return errors;

  for (const [dir, tables] of legacyInInitialByDir.entries()) {
    const replaced = replacedLegacyByDir.get(dir) ?? new Set();
    for (const key of tables) {
      if (!replaced.has(key)) {
        errors.push(`GATE-GO-OUTBOX ${dir}: 00001 migration creates legacy "${key}" without a single valid subsequent migration (>00001) Up section that creates outbox_events, migrates rows in one INSERT...SELECT statement, and drops "${key}"`);
      }
    }
  }

  if ((options.requireOutbox || hasOutboxEventsTable) && !importsPlatformOutbox) {
    errors.push('GATE-GO-OUTBOX: repository defines outbox_events or requires outbox but does not import github.com/StuHelper/stuhelper-platform/outbox');
  }
  if (options.requireOutboxRelay && (!importsPlatformOutbox || !usesOutboxRelayBatch)) {
    errors.push('GATE-GO-OUTBOX: repository requires outbox relay but does not call stuhelper-platform/outbox Queue.RelayBatch');
  }
  return errors;
}

/**
 * Extracts active `<script>` blocks from Vue SFCs using `@vue/compiler-dom`,
 * so commented-out `<!-- <script>...</script> -->` blocks are ignored identically to Vue's compiler.
 */
function extractVueScripts(content) {
  const ast = parseVueTemplate(content, { parseMode: 'sfc' });
  const blocks = [];
  for (const child of ast.children ?? []) {
    if (child.type === VueNodeTypes.ELEMENT && child.tag === 'script') {
      const text = (child.children ?? [])
        .map(node => node.content ?? '')
        .join('');
      blocks.push(text);
    }
  }
  return blocks;
}

function parseTsAst(code, filename) {
  return parseBabel(code, {
    sourceType: 'module',
    sourceFilename: filename,
    plugins: ['typescript'],
    errorRecovery: true,
  });
}

function collectPatternBindings(pattern, out = []) {
  if (!pattern) return out;
  switch (pattern.type) {
    case 'Identifier':
      out.push(pattern.name);
      break;
    case 'ObjectPattern':
      for (const prop of pattern.properties ?? []) {
        if (prop.type === 'RestElement') collectPatternBindings(prop.argument, out);
        else collectPatternBindings(prop.value, out);
      }
      break;
    case 'ArrayPattern':
      for (const elem of pattern.elements ?? []) {
        if (elem) collectPatternBindings(elem, out);
      }
      break;
    case 'AssignmentPattern':
      collectPatternBindings(pattern.left, out);
      break;
    case 'RestElement':
      collectPatternBindings(pattern.argument, out);
      break;
    default:
      break;
  }
  return out;
}

function collectBlockDeclarations(statements) {
  const names = [];
  for (const stmt of statements ?? []) {
    if (!stmt || typeof stmt !== 'object') continue;
    if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations ?? []) collectPatternBindings(decl.id, names);
    } else if ((stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') && stmt.id?.name) {
      names.push(stmt.id.name);
    }
  }
  return names;
}

const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ObjectMethod', 'ClassMethod']);

// Collect hoisted `var` bindings within the current function body without crossing nested function boundaries.
function collectHoistedVars(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectHoistedVars(item, out);
    return out;
  }
  if (typeof node.type !== 'string') return out;
  if (FUNCTION_TYPES.has(node.type)) return out;
  if (node.type === 'VariableDeclaration' && node.kind === 'var') {
    for (const decl of node.declarations ?? []) collectPatternBindings(decl.id, out);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra' || key === 'typeAnnotation' || key === 'typeParameters' || key === 'returnType') {
      continue;
    }
    if (value && typeof value === 'object') collectHoistedVars(value, out);
  }
  return out;
}

const TS_TYPE_NODE_PREFIX = 'TS';
const RUNTIME_TS_EXPRESSIONS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion', 'TSInstantiationExpression']);

/**
 * Runtime-only AST walker with lexical and function-scoped (`var` hoisting) shadowing tracking.
 */
function walkRuntimeScoped(node, shadowed, visitor) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkRuntimeScoped(item, shadowed, visitor);
    return;
  }
  if (typeof node.type !== 'string') return;
  if (node.type.startsWith(TS_TYPE_NODE_PREFIX) && !RUNTIME_TS_EXPRESSIONS.has(node.type)) return;
  if (node.type === 'ImportDeclaration') return;
  if (node.type === 'ExportNamedDeclaration' && !node.declaration) return;
  if (node.type === 'ExportAllDeclaration') return;

  let nextShadowed = shadowed;
  if (FUNCTION_TYPES.has(node.type)) {
    const locals = [];
    if (node.id?.name && node.type === 'FunctionExpression') locals.push(node.id.name);
    for (const param of node.params ?? []) collectPatternBindings(param, locals);
    if (node.body?.type === 'BlockStatement') {
      locals.push(...collectBlockDeclarations(node.body.body));
      collectHoistedVars(node.body, locals);
    }
    if (locals.length > 0) {
      nextShadowed = new Set(shadowed);
      for (const name of locals) nextShadowed.add(name);
    }
  } else if (node.type === 'BlockStatement') {
    const locals = collectBlockDeclarations(node.body);
    if (locals.length > 0) {
      nextShadowed = new Set(shadowed);
      for (const name of locals) nextShadowed.add(name);
    }
  } else if (node.type === 'CatchClause' && node.param) {
    const locals = collectPatternBindings(node.param);
    if (locals.length > 0) {
      nextShadowed = new Set(shadowed);
      for (const name of locals) nextShadowed.add(name);
    }
  } else if (node.type === 'ForStatement' || node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
    const init = node.init ?? node.left;
    if (init?.type === 'VariableDeclaration') {
      const locals = [];
      for (const decl of init.declarations ?? []) collectPatternBindings(decl.id, locals);
      if (locals.length > 0) {
        nextShadowed = new Set(shadowed);
        for (const name of locals) nextShadowed.add(name);
      }
    }
  }

  visitor(node, nextShadowed);

  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra' || key === 'typeAnnotation' || key === 'typeParameters' || key === 'returnType') {
      continue;
    }
    if (value && typeof value === 'object') {
      walkRuntimeScoped(value, nextShadowed, visitor);
    }
  }
}

function isMemberExpr(node) {
  return Boolean(node && (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression'));
}

function staticPropertyName(memberNode) {
  if (!isMemberExpr(memberNode)) return null;
  if (!memberNode.computed && memberNode.property?.type === 'Identifier') {
    return memberNode.property.name;
  }
  if (memberNode.computed) {
    if (memberNode.property?.type === 'StringLiteral') return memberNode.property.value;
    if (memberNode.property?.type === 'TemplateLiteral' && memberNode.property.expressions.length === 0) {
      return memberNode.property.quasis[0]?.value?.cooked ?? null;
    }
  }
  return null;
}

function isHistoryObject(node, shadowed) {
  if (!node) return false;
  if (node.type === 'Identifier' && node.name === 'history' && !shadowed.has('history')) return true;
  if (
    isMemberExpr(node) &&
    node.object?.type === 'Identifier' &&
    (node.object.name === 'window' || node.object.name === 'globalThis') &&
    !shadowed.has(node.object.name) &&
    staticPropertyName(node) === 'history'
  ) {
    return true;
  }
  return false;
}

function isExactHistoryState(node, shadowed) {
  return isMemberExpr(node) && staticPropertyName(node) === 'state' && isHistoryObject(node.object, shadowed);
}

function isHistoryStateMember(node, shadowed) {
  if (!isMemberExpr(node)) return false;
  if (isExactHistoryState(node, shadowed)) return true;
  if (isMemberExpr(node.object)) {
    return isHistoryStateMember(node.object, shadowed);
  }
  return false;
}

function isStaticHashUrlArg(arg) {
  if (!arg) return false;
  if (arg.type === 'StringLiteral') return arg.value.startsWith('#');
  if (arg.type === 'TemplateLiteral') {
    return (arg.quasis[0]?.value?.cooked ?? '').startsWith('#');
  }
  return false;
}

function isLegalHashOnlyReplaceState(callNode, shadowed) {
  if (staticPropertyName(callNode.callee) !== 'replaceState') return false;
  const args = callNode.arguments ?? [];
  if (args.length !== 3) return false;
  const [stateArg, titleArg, urlArg] = args;
  // Only allow preserving exact root `history.state` or `null`, never replacing root state with a sub-object like `history.state.draft`.
  const stateSafe = stateArg?.type === 'NullLiteral' || isExactHistoryState(stateArg, shadowed);
  const titleEmpty = titleArg?.type === 'StringLiteral' && titleArg.value === '';
  return stateSafe && titleEmpty && isStaticHashUrlArg(urlArg);
}

function isAsyncComposableImport(source) {
  return /(?:^|\/)composables\/async(?:\.[cm]?[jt]s)?$/.test(source) || /^\.\/async(?:\.[cm]?[jt]s)?$/.test(source);
}

const VUE_QUERY_READ_COMPOSABLES = new Set([
  'useQuery',
  'useInfiniteQuery',
  'useScopedQuery',
  'useScopedInfiniteQuery',
  'usePagedSearch',
]);

const URL_QUERY_COMPOSABLES = new Set([
  'useOptionalRouteQuery',
  'useEnumRouteQuery',
  'useBooleanRouteQuery',
  'useRouteQuery',
  'useUrlParam',
  'usePageFilters',
]);

const REQUIRED_URL_QUERY_VIEWS = {
  '@stuhelper/admin': [
    'src/features/academic/CatalogView.vue',
    'src/features/academic/ImportView.vue',
    'src/features/academic/TimetableView.vue',
    'src/features/academic/TeacherSitesView.vue',
    'src/features/academic/ModerationView.vue',
    'src/features/avatar-review/AvatarReviewQueue.vue',
    'src/features/resources/CategoriesView.vue',
    'src/features/resources/DirectoriesView.vue',
    'src/features/resources/ResourcesView.vue',
    'src/features/storage/StorageView.vue',
    'src/features/storage/ContributionsView.vue',
    'src/features/storage/CustodyView.vue',
    'src/features/billing/AccountView.vue',
    'src/features/billing/MembershipsView.vue',
    'src/features/legal/DocumentsView.vue',
    'src/features/legal/VariablesView.vue',
    'src/features/access/AuditView.vue',
    'src/features/closures/ClosureAuditView.vue',
    'src/features/information-query/AuditView.vue',
    'src/features/feedback/FeedbackView.vue',
    'src/features/verification/VerificationView.vue',
  ],
  '@stuhelper/web': [
    'src/features/academic/DirectoryView.vue',
    'src/features/academic/MyReviewsView.vue',
    'src/features/academic/SubjectView.vue',
    'src/features/favorites/FavoritesView.vue',
    'src/features/resources/BrowseView.vue',
    'src/features/resources/MyResourcesView.vue',
    'src/features/search/CompareView.vue',
    'src/features/search/SearchView.vue',
  ],
};

function readPackageName(root) {
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) return '';
  try {
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).name ?? '';
  } catch {
    return '';
  }
}

function extractVueTemplateText(content) {
  const ast = parseVueTemplate(content, { parseMode: 'sfc' });
  const parts = [];
  for (const child of ast.children ?? []) {
    if (child.type === VueNodeTypes.ELEMENT && child.tag === 'template') {
      parts.push(child.loc?.source ?? '');
    }
  }
  return parts.join('\n');
}

function isDataClientImport(source, importedName) {
  if (source === '@stuhelper/sdk/domains' || source.startsWith('@stuhelper/sdk/domains/')) return true;
  if (/(?:^|\/)(?:[a-zA-Z0-9_-]*[Aa]pi|http|sdk)(?:\.[cm]?[jt]s)?$/.test(source)) return true;
  if (importedName === 'useSdk' || importedName === 'useHttp') return true;
  return false;
}

function collectLocalFunctionBodies(rootNode) {
  const fns = new Map();
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node.type !== 'string') return;
    if (node.type.startsWith(TS_TYPE_NODE_PREFIX) && !RUNTIME_TS_EXPRESSIONS.has(node.type)) return;
    if (node.type === 'FunctionDeclaration' && node.id?.name) {
      fns.set(node.id.name, node.async ? 'async' : node.body);
    } else if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init) {
      if (node.init.type === 'ArrowFunctionExpression' || node.init.type === 'FunctionExpression') {
        fns.set(node.id.name, node.init.async ? 'async' : node.init.body);
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra' || key === 'typeAnnotation' || key === 'typeParameters' || key === 'returnType') {
        continue;
      }
      if (value && typeof value === 'object') walk(value);
    }
  }
  walk(rootNode);
  return fns;
}

function astContainsAsyncOrApiCall(node, localAsyncFns, dataClientBindings, visited = new Set()) {
  let found = false;
  if (node?.type === 'Identifier') {
    if (dataClientBindings.has(node.name)) return true;
    if (localAsyncFns.has(node.name) && !visited.has(node.name)) {
      visited.add(node.name);
      const fnBody = localAsyncFns.get(node.name);
      return fnBody === 'async' || astContainsAsyncOrApiCall(fnBody, localAsyncFns, dataClientBindings, visited);
    }
    return false;
  }
  function visit(n) {
    if (!n || typeof n !== 'object' || found) return;
    if (Array.isArray(n)) {
      for (const item of n) visit(item);
      return;
    }
    if (typeof n.type !== 'string') return;
    if (n.type.startsWith(TS_TYPE_NODE_PREFIX) && !RUNTIME_TS_EXPRESSIONS.has(n.type)) return;
    if (n.type === 'AwaitExpression') {
      found = true;
      return;
    }
    if ((n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression') && n.async) {
      found = true;
      return;
    }
    if (n.type === 'CallExpression' || n.type === 'OptionalCallExpression') {
      const callee = n.callee;
      if (callee?.type === 'Identifier') {
        if (dataClientBindings.has(callee.name)) {
          found = true;
          return;
        }
        if (localAsyncFns.has(callee.name) && !visited.has(callee.name)) {
          visited.add(callee.name);
          const fnBody = localAsyncFns.get(callee.name);
          if (fnBody === 'async' || astContainsAsyncOrApiCall(fnBody, localAsyncFns, dataClientBindings, visited)) {
            found = true;
            return;
          }
        }
      } else if (isMemberExpr(callee)) {
        const prop = staticPropertyName(callee);
        if (prop === 'then' || prop === 'catch' || prop === 'finally') {
          found = true;
          return;
        }
        if (callee.object?.type === 'Identifier' && dataClientBindings.has(callee.object.name)) {
          found = true;
          return;
        }
      }
    }
    for (const [key, value] of Object.entries(n)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra' || key === 'typeAnnotation' || key === 'typeParameters' || key === 'returnType') {
        continue;
      }
      if (value && typeof value === 'object') visit(value);
    }
  }
  visit(node);
  return found;
}

function checkRequiredUrlQueryView(r, content, scripts) {
  const templateText = r.endsWith('.vue') ? extractVueTemplateText(content) : '';
  let invokedUrlQuery = false;
  const boundVars = new Set();
  const referencedIdentifiers = new Set();

  for (const code of scripts) {
    const ast = parseTsAst(code, r);
    const urlBindings = new Set();
    for (const node of ast.program.body) {
      if (node.type !== 'ImportDeclaration' || node.importKind === 'type') continue;
      for (const spec of node.specifiers) {
        if (spec.importKind === 'type') continue;
        const imported = spec.imported?.name ?? spec.imported?.value;
        if (imported && URL_QUERY_COMPOSABLES.has(imported) && spec.local?.name) {
          urlBindings.add(spec.local.name);
        }
      }
    }
    if (urlBindings.size === 0) continue;

    // Collect call sites and their variable declarator targets.
    const declarationIdNodes = new Set();
    function walk(node, parent) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item, node);
        return;
      }
      if (typeof node.type !== 'string') return;
      if (node.type.startsWith(TS_TYPE_NODE_PREFIX) && !RUNTIME_TS_EXPRESSIONS.has(node.type)) return;
      if (node.type === 'ImportDeclaration') return;

      if (
        node.type === 'VariableDeclarator' &&
        node.init &&
        (node.init.type === 'CallExpression' || node.init.type === 'OptionalCallExpression') &&
        node.init.callee?.type === 'Identifier' &&
        urlBindings.has(node.init.callee.name)
      ) {
        invokedUrlQuery = true;
        for (const name of collectPatternBindings(node.id)) {
          boundVars.add(name);
        }
        // Mark identifier nodes inside node.id so they are not counted as reads.
        (function markPattern(p) {
          if (!p || typeof p !== 'object') return;
          if (p.type === 'Identifier') declarationIdNodes.add(p);
          for (const [k, v] of Object.entries(p)) {
            if (k === 'loc' || k === 'start' || k === 'end' || k === 'extra' || k === 'typeAnnotation') continue;
            if (Array.isArray(v)) v.forEach(markPattern);
            else if (v && typeof v === 'object') markPattern(v);
          }
        })(node.id);
      } else if (
        (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') &&
        node.callee?.type === 'Identifier' &&
        urlBindings.has(node.callee.name)
      ) {
        invokedUrlQuery = true;
      }

      if (node.type === 'Identifier' && !declarationIdNodes.has(node)) {
        const isPropKey =
          (parent?.type === 'MemberExpression' || parent?.type === 'OptionalMemberExpression') &&
          !parent.computed &&
          parent.property === node;
        const isObjKey = parent?.type === 'ObjectProperty' && !parent.computed && !parent.shorthand && parent.key === node;
        if (!isPropKey && !isObjKey) {
          referencedIdentifiers.add(node.name);
        }
      }

      for (const [key, value] of Object.entries(node)) {
        if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra' || key === 'typeAnnotation' || key === 'typeParameters' || key === 'returnType') {
          continue;
        }
        if (value && typeof value === 'object') walk(value, node);
      }
    }
    walk(ast.program, null);
  }

  if (!invokedUrlQuery) {
    return `GATE-FE-QUERY ${r}: required non-PII view must bind filter/tab state via URL ?query (route-query/usePageFilters)`;
  }
  if (boundVars.size > 0) {
    let usedAny = false;
    for (const v of boundVars) {
      if (referencedIdentifiers.has(v)) {
        usedAny = true;
        break;
      }
      if (templateText && new RegExp(`\\b${v}\\b`).test(templateText)) {
        usedAny = true;
        break;
      }
    }
    if (!usedAny) {
      return `GATE-FE-QUERY ${r}: URL ?query binding (${[...boundVars].join(', ')}) is declared but never read in script or template`;
    }
  }
  return null;
}

function isRefValueMember(node, name) {
  return (
    node?.type === 'MemberExpression'
    && !node.computed
    && node.object?.type === 'Identifier'
    && node.object.name === name
    && node.property?.type === 'Identifier'
    && node.property.name === 'value'
  );
}

function exprContainsClearedValue(node) {
  if (!node || typeof node !== 'object') return false;
  if (isRefValueMember(node, 'cleared')) return true;
  if (node.type === 'LogicalExpression' || node.type === 'BinaryExpression') {
    return exprContainsClearedValue(node.left) || exprContainsClearedValue(node.right);
  }
  if (node.type === 'UnaryExpression') return exprContainsClearedValue(node.argument);
  return false;
}

function blockContainsReturn(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'ReturnStatement') return true;
  if (node.type === 'BlockStatement') return node.body.some(st => st.type === 'ReturnStatement');
  return false;
}

function checkAsyncComposableSetters(ast) {
  const errors = [];
  const targets = {
    useScopedQuery: 'data',
    useScopedInfiniteQuery: 'items',
  };
  const fnNodes = new Map();
  for (const node of ast.program.body) {
    const decl = node.type === 'ExportNamedDeclaration' ? node.declaration : node;
    if (decl?.type === 'FunctionDeclaration' && decl.id?.name && targets[decl.id.name]) {
      fnNodes.set(decl.id.name, decl.body);
    }
  }
  for (const [fnName, varName] of Object.entries(targets)) {
    const body = fnNodes.get(fnName);
    if (!body?.body) continue;
    for (const stmt of body.body) {
      if (stmt.type !== 'VariableDeclaration') continue;
      for (const decl of stmt.declarations) {
        if (decl.id?.type !== 'Identifier' || decl.id.name !== varName) continue;
        const init = decl.init;
        if (init?.type !== 'CallExpression' || init.callee?.type !== 'Identifier' || init.callee.name !== 'computed') continue;
        const arg0 = init.arguments?.[0];
        if (arg0?.type !== 'ObjectExpression') continue;
        const setProp = arg0.properties.find(p =>
          (p.type === 'ObjectMethod' || p.type === 'ObjectProperty')
          && !p.computed
          && p.key?.type === 'Identifier'
          && p.key.name === 'set',
        );
        if (!setProp) continue;
        const setBody = setProp.type === 'ObjectMethod' ? setProp.body : setProp.value?.body;
        if (!setBody || setBody.type !== 'BlockStatement') continue;

        let dropsOnCleared = false;
        let resetsCleared = false;
        let setsHasLoaded = false;
        const inspect = (n) => {
          if (!n || typeof n !== 'object') return;
          if (n.type === 'IfStatement' && exprContainsClearedValue(n.test) && blockContainsReturn(n.consequent)) {
            dropsOnCleared = true;
          }
          if (n.type === 'AssignmentExpression' && n.operator === '=') {
            if (isRefValueMember(n.left, 'cleared') && n.right?.type === 'BooleanLiteral' && n.right.value === false) {
              resetsCleared = true;
            }
            if (isRefValueMember(n.left, 'hasLoaded') && n.right?.type === 'BooleanLiteral' && n.right.value === true) {
              setsHasLoaded = true;
            }
          }
          for (const key of Object.keys(n)) {
            if (key === 'loc' || key === 'start' || key === 'end' || key === 'leadingComments' || key === 'trailingComments') continue;
            const val = n[key];
            if (Array.isArray(val)) {
              for (const child of val) inspect(child);
            } else if (val && typeof val === 'object' && typeof val.type === 'string') {
              inspect(val);
            }
          }
        };
        inspect(setBody);
        if (dropsOnCleared || !resetsCleared || !setsHasLoaded) {
          errors.push(`GATE-FE-QUERY src/shared/composables/async.ts: ${fnName} ${varName} computed setter must reset cleared.value = false and hasLoaded.value = true without dropping writes when cleared.value is true`);
        }
      }
    }
  }
  return errors;
}

function checkFeQuery(root) {
  const errors = [];
  if (fs.existsSync(path.join(root, 'src/api'))) {
    errors.push('GATE-FE-QUERY: src/api/ directory is forbidden; consume runtime domain clients exclusively via @stuhelper/sdk');
  }

  const asyncFile = path.join(root, 'src/shared/composables/async.ts');
  if (fs.existsSync(asyncFile)) {
    const ast = parseTsAst(fs.readFileSync(asyncFile, 'utf8'), 'src/shared/composables/async.ts');
    errors.push(...checkAsyncComposableSetters(ast));
    for (const node of ast.program.body) {
      if (node.type === 'ExportAllDeclaration') {
        errors.push('GATE-FE-QUERY src/shared/composables/async.ts: forbidden wildcard re-export (export *); export explicit Vue Query wrappers only');
      }
      if (node.type === 'ExportNamedDeclaration') {
        if (node.declaration?.id && (node.declaration.id.name === 'useAsync' || node.declaration.id.name === 'usePaged')) {
          errors.push(`GATE-FE-QUERY src/shared/composables/async.ts: forbidden export ${node.declaration.id.name}; use @tanstack/vue-query`);
        }
        if (node.declaration?.type === 'VariableDeclaration') {
          for (const decl of node.declaration.declarations) {
            for (const name of collectPatternBindings(decl.id)) {
              if (name === 'useAsync' || name === 'usePaged') {
                errors.push(`GATE-FE-QUERY src/shared/composables/async.ts: forbidden export ${name}; use @tanstack/vue-query`);
              }
            }
          }
        }
        for (const spec of node.specifiers ?? []) {
          const exported = spec.exported?.name ?? spec.exported?.value;
          if (exported === 'useAsync' || exported === 'usePaged') {
            errors.push(`GATE-FE-QUERY src/shared/composables/async.ts: forbidden export ${exported}; use @tanstack/vue-query`);
          }
        }
      }
    }
  }

  const pkgName = readPackageName(root);
  const requiredUrlViews = new Set(REQUIRED_URL_QUERY_VIEWS[pkgName] ?? []);

  const srcFiles = walkFiles(path.join(root, 'src'), (_, name) => /\.(?:vue|ts)$/.test(name) && !name.endsWith('.test.ts') && !name.endsWith('.d.ts'));
  for (const file of srcFiles) {
    const r = rel(root, file);
    const content = fs.readFileSync(file, 'utf8');
    const scripts = r.endsWith('.vue') ? extractVueScripts(content) : [content];
    const isLegalView = r === 'src/features/legal/LegalView.vue';
    const isFeatureFile = r.startsWith('src/features/');

    let fileImportsDataClient = false;
    let fileCallsVueQuery = false;
    let fileHasManualOnMountedFetch = false;

    for (const code of scripts) {
      const ast = parseTsAst(code, r);
      const asyncNamespaceBindings = new Set();
      const importedLocals = new Set();
      const onMountedBindings = new Set();
      const vueQueryBindings = new Set();
      const dataClientBindings = new Set();
      const localAsyncFns = collectLocalFunctionBodies(ast.program);

      for (const node of ast.program.body) {
        if (node.type !== 'ImportDeclaration' || node.importKind === 'type') continue;
        const src = node.source?.value ?? '';
        for (const spec of node.specifiers) {
          if (spec.importKind === 'type') continue;
          const local = spec.local?.name;
          if (local) importedLocals.add(local);
          const imported = spec.imported?.name ?? spec.imported?.value;
          if (imported === 'useAsync' || imported === 'usePaged') {
            errors.push(`GATE-FE-QUERY ${r}: forbidden import ${imported}; migrate to @tanstack/vue-query`);
          }
          if (spec.type === 'ImportNamespaceSpecifier' && isAsyncComposableImport(src) && local) {
            asyncNamespaceBindings.add(local);
          }
          if (src === 'vue' && imported === 'onMounted' && local) {
            onMountedBindings.add(local);
          }
          if (imported && VUE_QUERY_READ_COMPOSABLES.has(imported) && local) {
            vueQueryBindings.add(local);
          }
          if (local && isDataClientImport(src, imported)) {
            fileImportsDataClient = true;
            dataClientBindings.add(local);
          }
        }
      }

      const topLevelDecls = new Set([
        ...[...importedLocals].filter(name => !asyncNamespaceBindings.has(name) && !onMountedBindings.has(name) && !vueQueryBindings.has(name)),
        ...collectBlockDeclarations(ast.program.body),
        ...collectHoistedVars(ast.program),
      ]);
      walkRuntimeScoped(ast.program, topLevelDecls, (node, shadowed) => {
        if (
          isMemberExpr(node) &&
          node.object?.type === 'Identifier' &&
          asyncNamespaceBindings.has(node.object.name) &&
          !shadowed.has(node.object.name)
        ) {
          const prop = staticPropertyName(node);
          if (prop === 'useAsync' || prop === 'usePaged') {
            errors.push(`GATE-FE-QUERY ${r}: forbidden ${prop} reference; migrate to @tanstack/vue-query`);
          }
        }
        if (
          (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') &&
          node.callee?.type === 'Identifier' &&
          !shadowed.has(node.callee.name)
        ) {
          if (vueQueryBindings.has(node.callee.name)) {
            fileCallsVueQuery = true;
          }
          if (isFeatureFile && onMountedBindings.has(node.callee.name) && node.arguments?.length > 0) {
            if (astContainsAsyncOrApiCall(node.arguments[0], localAsyncFns, dataClientBindings)) {
              fileHasManualOnMountedFetch = true;
            }
          }
        }
        if (
          (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') &&
          isMemberExpr(node.callee) &&
          isHistoryObject(node.callee.object, shadowed)
        ) {
          const method = staticPropertyName(node.callee);
          if (method === 'replaceState' || method === 'pushState') {
            if (!(isLegalView && isLegalHashOnlyReplaceState(node, shadowed))) {
              errors.push(`GATE-FE-QUERY ${r}: forbidden history.${method} mutation; synchronize view state via URL ?query (useRouteQuery)`);
            }
          }
        }
        if (node.type === 'AssignmentExpression' && isHistoryStateMember(node.left, shadowed)) {
          errors.push(`GATE-FE-QUERY ${r}: forbidden history.state mutation; synchronize view state via URL ?query (useRouteQuery)`);
        }
      });
    }

    if (isFeatureFile && fileImportsDataClient && fileHasManualOnMountedFetch && !fileCallsVueQuery) {
      errors.push(`GATE-FE-QUERY ${r}: manual onMounted data fetching without TanStack Vue Query is forbidden`);
    }

    if (requiredUrlViews.has(r)) {
      const urlErr = checkRequiredUrlQueryView(r, content, scripts);
      if (urlErr) errors.push(urlErr);
    }
  }
  return errors;
}

const NON_INVOCATION_PROPS = new Set([
  'toString',
  'valueOf',
  'toLocaleString',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'bind',
]);

function hasHardcodedApiV1Path(code, filename) {
  const ast = parseTsAst(code, filename);
  let found = false;
  walkRuntimeScoped(ast.program, new Set(), (node) => {
    if (found) return;
    if (node.type === 'StringLiteral' && node.value.includes('/api/v1/')) {
      found = true;
    } else if (node.type === 'TemplateLiteral') {
      if ((node.quasis ?? []).some(q => (q.value?.cooked ?? q.value?.raw ?? '').includes('/api/v1/'))) {
        found = true;
      }
    }
  });
  return found;
}

function checkSdkInternal(root) {
  const errors = [];
  const srcFiles = walkFiles(path.join(root, 'src'), (_, name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts'));
  for (const file of srcFiles) {
    const r = rel(root, file);
    if (r.startsWith('src/transport/') || r.startsWith('src/domains/') || r.startsWith('src/generated/')) {
      continue;
    }
    const content = fs.readFileSync(file, 'utf8');
    if (hasHardcodedApiV1Path(content, r)) {
      errors.push(`GATE-SDK-INTERNAL ${r}: hardcoded /api/v1/ path in SDK top-level client is forbidden; delegate all requests through src/domains/* openapi-fetch clients`);
    }
  }
  return errors;
}

function checkSdkDomains(root, options = {}) {
  const errors = [];
  if (fs.existsSync(path.join(root, 'contracts'))) {
    errors.push('GATE-SDK-DOMAINS: local contracts/ directory is forbidden; consume OpenAPI contracts via @stuhelper/sdk');
  }
  const pkgName = readPackageName(root);
  const isMiniprogram = pkgName === '@stuhelper/miniprogram' || fs.existsSync(path.join(root, 'project.config.json'));
  const srcFiles = walkFiles(path.join(root, 'src'), (_, name) => /\.(?:vue|ts)$/.test(name) && !name.endsWith('.test.ts') && !name.endsWith('.d.ts'));
  let invokedDomainClient = false;
  let invokedBatch = false;

  for (const file of srcFiles) {
    const r = rel(root, file);
    const content = fs.readFileSync(file, 'utf8');
    if (
      isMiniprogram &&
      r.endsWith('.ts') &&
      (r.startsWith('src/services/') || r.startsWith('src/pages/') || r.startsWith('src/packages/')) &&
      hasHardcodedApiV1Path(content, r)
    ) {
      errors.push(`GATE-SDK-DOMAINS ${r}: hardcoded /api/v1/ path in miniprogram is forbidden; call runtime.sdk.<domain> instead`);
    }
    const scripts = r.endsWith('.vue') ? extractVueScripts(content) : [content];
    for (const code of scripts) {
      const ast = parseTsAst(code, r);
      const domainNamed = new Set();
      const domainNs = new Set();
      const batchNamed = new Set();
      const batchNs = new Set();

      for (const node of ast.program.body) {
        if (node.type !== 'ImportDeclaration' || node.importKind === 'type') continue;
        const src = node.source.value;
        const isDomain = src === '@stuhelper/sdk/domains' || src.startsWith('@stuhelper/sdk/domains/');
        const isBatch = src === '@stuhelper/sdk/batch';
        if (!isDomain && !isBatch) continue;
        for (const spec of node.specifiers) {
          if (spec.importKind === 'type') continue;
          const local = spec.local?.name;
          if (!local) continue;
          if (spec.type === 'ImportNamespaceSpecifier') {
            if (isDomain) domainNs.add(local);
            if (isBatch) batchNs.add(local);
          } else {
            if (isDomain) domainNamed.add(local);
            if (isBatch) batchNamed.add(local);
          }
        }
      }

      if (domainNamed.size === 0 && domainNs.size === 0 && batchNamed.size === 0 && batchNs.size === 0) {
        continue;
      }

      const topLevelDecls = new Set([
        ...collectBlockDeclarations(ast.program.body),
        ...collectHoistedVars(ast.program),
      ]);
      walkRuntimeScoped(ast.program, topLevelDecls, (node, shadowed) => {
        if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return;
        const callee = node.callee;
        if (callee?.type === 'Identifier' && !shadowed.has(callee.name)) {
          if (domainNamed.has(callee.name)) invokedDomainClient = true;
          if (batchNamed.has(callee.name)) invokedBatch = true;
        } else if (isMemberExpr(callee) && callee.object?.type === 'Identifier' && !shadowed.has(callee.object.name)) {
          const prop = staticPropertyName(callee);
          if (!prop || NON_INVOCATION_PROPS.has(prop)) return;
          if (domainNs.has(callee.object.name) || domainNamed.has(callee.object.name)) invokedDomainClient = true;
          if (batchNs.has(callee.object.name) || batchNamed.has(callee.object.name)) invokedBatch = true;
        }
      });
    }
  }

  if (!invokedDomainClient) {
    errors.push('GATE-SDK-DOMAINS: src/ must import and invoke runtime domain clients from @stuhelper/sdk/domains/*');
  }
  if (options.requireBatch !== false && !invokedBatch) {
    errors.push('GATE-SDK-DOMAINS: src/ must import and invoke batchers from @stuhelper/sdk/batch');
  }
  return errors;
}

export function checkStandards(directory, options = {}) {
  const resolved = path.resolve(directory);
  const root = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
  const gates = options.gates ?? [];
  if (!Array.isArray(gates) || gates.length === 0) {
    throw new Error(`Specify one or more --gates from: ${ALL_GATES.join(', ')}`);
  }
  for (const gate of gates) {
    if (!ALL_GATES.includes(gate)) {
      throw new Error(`Unknown standard gate "${gate}"; expected one of: ${ALL_GATES.join(', ')}`);
    }
  }

  const errors = [];
  const goGates = gates.filter(g => GO_GATES.has(g));
  const goReport = runGoAnalyzer(root, goGates);
  errors.push(...goReport.errors);

  for (const gate of gates) {
    if (gate === 'go-sqlc') {
      errors.push(...checkGoSqlcStructure(root));
    } else if (gate === 'go-outbox') {
      errors.push(...checkGoOutboxSql(root, goReport, options));
    } else if (gate === 'go-etag') {
      if (options.requireL3Cache && !goReport.uses_platform_cache) {
        errors.push('GATE-GO-ETAG: repository requires L3 cache but does not use github.com/StuHelper/stuhelper-platform/cache');
      }
    } else if (gate === 'fe-query') {
      errors.push(...checkFeQuery(root));
    } else if (gate === 'sdk-domains') {
      errors.push(...checkSdkDomains(root, options));
    } else if (gate === 'sdk-internal') {
      errors.push(...checkSdkInternal(root));
    }
  }
  return errors;
}
