// Mechanical PostgreSQL 18 migration safety, Wave 3B workspace_id cutover, and READ COMMITTED
// lock-ordering contract checks, enforced locally and on every PR via `pnpm verify:static`.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_MIGRATIONS_DIR = join(ROOT, "packages/db/migrations");
const DEFAULT_RUNTIME_TARGETS = [
  "apps/api/src",
  "packages/db/src",
  "packages/config/src",
  "packages/host/src",
  "packages/mcp/src",
  "scripts/load-test.mjs",
].map((p) => join(ROOT, p));

const MIGRATION_FILE_RE = /^(\d{4})_[a-z0-9_]+\.sql$/;
const SQL_STATEMENT_HINT_RE =
  /\b(?:select|insert\s+into|update\s+convert\.|delete\s+from|with\s+[a-z_][a-z0-9_]*\s+as|on\s+conflict)\b/i;

function parseArgs(argv) {
  const opts = {
    migrationsDir: DEFAULT_MIGRATIONS_DIR,
    runtimeTargets: DEFAULT_RUNTIME_TARGETS,
    skipMigrations: false,
    skipRuntime: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--migrations-dir") {
      const next = argv[++i];
      if (!next) throw new Error("--migrations-dir requires a path");
      opts.migrationsDir = resolve(next);
    } else if (arg === "--runtime-dirs") {
      const next = argv[++i];
      if (!next) throw new Error("--runtime-dirs requires a comma-separated list of paths");
      opts.runtimeTargets = next
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => resolve(item));
    } else if (arg === "--skip-migrations") {
      opts.skipMigrations = true;
    } else if (arg === "--skip-runtime") {
      opts.skipRuntime = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function* walkSourceFiles(target) {
  if (!existsSync(target)) return;
  const stat = statSync(target);
  if (stat.isFile()) {
    if (/\.(?:ts|tsx|mts|js|mjs)$/.test(target)) yield target;
    return;
  }
  for (const name of readdirSync(target)) {
    if (name === "node_modules" || name === "dist" || name === ".next") continue;
    yield* walkSourceFiles(join(target, name));
  }
}

function displayPath(file) {
  const rel = relative(ROOT, file).split("\\").join("/");
  return rel.startsWith("..") ? file : rel;
}

function lineAt(source, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

/** Strips SQL `--` line comments and `/* ... *\/` block comments while preserving newlines. */
function stripSqlComments(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/--[^\n]*/g, (match) => " ".repeat(match.length));
}

/**
 * Extracts string and template literals from JS/TS source, ignoring comments, while keeping each
 * literal's starting line number and replacing `${...}` template expressions with a placeholder.
 */
function extractStringLiterals(source) {
  const literals = [];
  let line = 1;

  for (let i = 0; i < source.length;) {
    const ch = source[i];
    const next = source[i + 1];

    // Skip single-line comments.
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    // Skip block comments.
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source.charCodeAt(i) === 10) line++;
        i++;
      }
      if (i < source.length) i += 2;
      continue;
    }
    // Single- or double-quoted string literal.
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      let text = "";
      i++;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === "\\") {
          i++;
          if (i < source.length) {
            if (source.charCodeAt(i) === 10) line++;
            text += source[i];
            i++;
          }
          continue;
        }
        if (source.charCodeAt(i) === 10) line++;
        text += source[i];
        i++;
      }
      if (i < source.length) i++;
      literals.push({ text, line: startLine });
      continue;
    }
    // Template literal.
    if (ch === "`") {
      const startLine = line;
      let text = "";
      i++;
      while (i < source.length && source[i] !== "`") {
        if (source[i] === "\\") {
          i++;
          if (i < source.length) {
            if (source.charCodeAt(i) === 10) line++;
            text += source[i];
            i++;
          }
          continue;
        }
        if (source[i] === "$" && source[i + 1] === "{") {
          i += 2;
          let depth = 1;
          while (i < source.length && depth > 0) {
            if (source.charCodeAt(i) === 10) line++;
            if (source[i] === "{") depth++;
            else if (source[i] === "}") depth--;
            i++;
          }
          text += " __EXPR__ ";
          continue;
        }
        if (source.charCodeAt(i) === 10) line++;
        text += source[i];
        i++;
      }
      if (i < source.length) i++;
      literals.push({ text, line: startLine });
      continue;
    }
    if (source.charCodeAt(i) === 10) line++;
    i++;
  }
  return literals;
}

function checkMigrations(migrationsDir, violations) {
  if (!existsSync(migrationsDir)) {
    violations.push(`${displayPath(migrationsDir)}: migrations directory does not exist`);
    return;
  }

  const entries = readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .toSorted();

  // 1. Deterministic schema.sql snapshot hygiene + materialized RLS coverage.
  const schemaPath = join(migrationsDir, "schema.sql");
  const enabledRlsTables = new Set();
  const forcedRlsTables = new Set();
  if (!existsSync(schemaPath)) {
    violations.push(
      `${displayPath(schemaPath)}: missing committed schema.sql snapshot (see docs/database.md)`,
    );
  } else {
    const schemaText = readFileSync(schemaPath, "utf8").replace(/\r\n/g, "\n");
    const schemaLines = schemaText.split("\n");
    if (schemaText.trim().length === 0) {
      violations.push(`${displayPath(schemaPath)}: schema.sql snapshot is empty`);
    }
    for (let idx = 0; idx < schemaLines.length; idx++) {
      const line = schemaLines[idx];
      if (
        line.startsWith("--") ||
        /^\\(?:un)?restrict\b/.test(line) ||
        /^SET\s+(?:transaction_timeout|idle_in_transaction_session_timeout|default_table_access_method)\s*=/.test(
          line,
        ) ||
        line.includes("pg_attver")
      ) {
        violations.push(
          `${displayPath(schemaPath)}:${idx + 1}: volatile pg_dump line "${line.slice(0, 60)}" (normalize schema.sql per packages/db/test/pg-contract-gate.test.ts)`,
        );
        break;
      }
    }
    for (const m of schemaText.matchAll(
      /\bALTER\s+TABLE\s+(?:ONLY\s+)?convert\.([a-z0-9_]+)\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY\b/gi,
    )) {
      enabledRlsTables.add(m[1].toLowerCase());
    }
    for (const m of schemaText.matchAll(
      /\bALTER\s+TABLE\s+(?:ONLY\s+)?convert\.([a-z0-9_]+)\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\b/gi,
    )) {
      forcedRlsTables.add(m[1].toLowerCase());
    }
  }

  const migrationFiles = entries.filter((name) => name !== "schema.sql");
  const seenNumbers = new Map();
  const createdConvertTables = new Map();

  let expectedNum = 1;
  for (const name of migrationFiles) {
    const full = join(migrationsDir, name);
    const rel = displayPath(full);
    const match = MIGRATION_FILE_RE.exec(name);
    if (!match) {
      violations.push(
        `${rel}: invalid migration filename (expected NNNN_snake_case.sql such as 0027_example.sql)`,
      );
      continue;
    }
    const num = Number(match[1]);
    if (seenNumbers.has(num)) {
      violations.push(
        `${rel}: duplicate migration sequence number ${match[1]} (already used by ${seenNumbers.get(num)})`,
      );
    } else {
      seenNumbers.set(num, name);
      if (num !== expectedNum) {
        violations.push(
          `${rel}: non-contiguous migration number ${match[1]} (expected ${String(expectedNum).padStart(4, "0")})`,
        );
      }
      expectedNum = num + 1;
    }

    const rawSql = readFileSync(full, "utf8");
    const sql = stripSqlComments(rawSql);

    // Track convert.* tables and RLS statements across all migrations.
    const createdHere = [];
    for (const m of sql.matchAll(
      /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?convert\.([a-z0-9_]+)\b/gi,
    )) {
      const table = m[1].toLowerCase();
      createdConvertTables.set(table, rel);
      createdHere.push(table);
    }
    const enabledHere = new Set();
    for (const m of sql.matchAll(
      /\bALTER\s+TABLE\s+(?:ONLY\s+)?convert\.([a-z0-9_]+)\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY\b/gi,
    )) {
      const table = m[1].toLowerCase();
      enabledRlsTables.add(table);
      enabledHere.add(table);
    }
    const forcedHere = new Set();
    for (const m of sql.matchAll(
      /\bALTER\s+TABLE\s+(?:ONLY\s+)?convert\.([a-z0-9_]+)\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\b/gi,
    )) {
      const table = m[1].toLowerCase();
      forcedRlsTables.add(table);
      forcedHere.add(table);
    }

    // 2. Hardened SECURITY DEFINER search_path check for migrations >= 0013 (Wave S1 C-3).
    if (num >= 13) {
      const fnRe =
        /\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([a-z0-9_.]+)\s*\([^)]*\)[\s\S]*?\bAS\s+\$([a-z0-9_]*)\$/gi;
      for (const m of sql.matchAll(fnRe)) {
        const header = m[0];
        if (!/\bSECURITY\s+DEFINER\b/i.test(header)) continue;
        const fnName = m[1];
        const fnLine = lineAt(rawSql, m.index ?? 0);
        const spMatch = /\bSET\s+search_path\s*=\s*([a-z0-9_]+(?:\s*,\s*[a-z0-9_]+)*)/i.exec(
          header,
        );
        if (!spMatch) {
          violations.push(
            `${rel}:${fnLine}: SECURITY DEFINER function ${fnName} is missing SET search_path = pg_catalog, convert, pg_temp`,
          );
          continue;
        }
        const schemas = spMatch[1]
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        const startsPgCatalog = schemas[0] === "pg_catalog";
        const safeTempPlacement = schemas.length === 1 || schemas.at(-1) === "pg_temp";
        if (!startsPgCatalog || !safeTempPlacement) {
          violations.push(
            `${rel}:${fnLine}: SECURITY DEFINER function ${fnName} has unsafe search_path "${schemas.join(", ")}" (must start with pg_catalog and place pg_temp last, e.g. SET search_path = pg_catalog, convert, pg_temp)`,
          );
        }
      }
    }

    // 3. Post-Wave-3B rules for migrations >= 0026.
    if (num >= 26) {
      if (!/\bSET\s+LOCAL\s+lock_timeout\s*=\s*'[^']+'/i.test(sql)) {
        violations.push(
          `${rel}: migrations >= 0026 must declare SET LOCAL lock_timeout = '5s' (prevents unbounded production DDL lock queues)`,
        );
      }

      for (const table of createdHere) {
        if (!enabledHere.has(table) || !forcedHere.has(table)) {
          violations.push(
            `${rel}: new table convert.${table} must declare both ENABLE ROW LEVEL SECURITY and FORCE ROW LEVEL SECURITY in the same migration`,
          );
        }
        if (
          !new RegExp(`\\bCOMMENT\\s+ON\\s+TABLE\\s+convert\\.${table}\\s+IS\\b`, "i").test(sql)
        ) {
          violations.push(
            `${rel}: new table convert.${table} must include COMMENT ON TABLE convert.${table} IS '...'`,
          );
        }
        const createBlock = new RegExp(
          `\\bCREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?convert\\.${table}\\b[\\s\\S]*?;`,
          "i",
        ).exec(sql);
        if (createBlock && !/\bworkspace_id\b/i.test(createBlock[0])) {
          violations.push(
            `${rel}: new table convert.${table} must scope rows by workspace_id (not legacy tenant_id)`,
          );
        }
      }

      for (const m of sql.matchAll(/\b(?:CREATE|ALTER)\s+POLICY\b[\s\S]*?;/gi)) {
        const stmt = m[0];
        const stmtLine = lineAt(rawSql, m.index ?? 0);
        if (/\bUSING\s*\([^;]*\btenant_id\b|\bWITH\s+CHECK\s*\([^;]*\btenant_id\b/i.test(stmt)) {
          violations.push(
            `${rel}:${stmtLine}: RLS policy references legacy tenant_id; use workspace_id = (SELECT public.archway_tenant_id())`,
          );
        }
        if (
          /\bUSING\s*\([^;]*\bOR\b[^;]*archway_tenant_id|\bWITH\s+CHECK\s*\([^;]*\bOR\b[^;]*archway_tenant_id/i.test(
            stmt,
          )
        ) {
          violations.push(
            `${rel}:${stmtLine}: RLS policy uses permissive OR predicate; keep one authoritative workspace_id = (SELECT public.archway_tenant_id()) check`,
          );
        }
      }
    }
  }

  for (const [table, createdIn] of createdConvertTables) {
    if (!enabledRlsTables.has(table) || !forcedRlsTables.has(table)) {
      violations.push(
        `${createdIn}: table convert.${table} lacks ENABLE + FORCE ROW LEVEL SECURITY across migrations`,
      );
    }
  }
}

/**
 * Checks a single SQL string literal from runtime source for:
 *  - Legacy `tenant_id` column usage after Wave 3B Phase 2 cutover (`0026`)
 *  - Combining `pg_advisory_xact_lock` and `convert.redacted_orders` in a single SQL statement
 */
function checkRuntimeSqlLiteral(fileLabel, literal, violations) {
  const raw = literal.text;
  if (!SQL_STATEMENT_HINT_RE.test(raw)) return;

  // Strip `--` SQL comments inside SQL template strings while preserving text structure.
  const cleaned = raw.replace(/--[^\n]*/g, "");

  // Check 1: Single-statement advisory lock + convert.redacted_orders read (PR #93 / 924f329).
  for (const stmt of cleaned.split(";")) {
    if (/\bpg_advisory_xact_lock\b/i.test(stmt) && /\bconvert\.redacted_orders\b/i.test(stmt)) {
      violations.push(
        `${fileLabel}:${literal.line}: pg_advisory_xact_lock and convert.redacted_orders must NOT share one SQL statement (under PostgreSQL READ COMMITTED the snapshot precedes lock acquisition; run pg_advisory_xact_lock in a separate client.query() first, see packages/host/src/orders-consumer.ts)`,
      );
    }
  }

  // Check 2: Legacy `tenant_id` SQL column references after Wave 3B Phase 2 cutover (`0026`).
  // Permitted: `app.current_tenant_id` (dual-write GUC), `convert.current_tenant_id()`,
  // and explicit output aliases (`AS tenant_id`).
  if (!/\btenant_id\b/i.test(cleaned)) return;

  const withoutAllowed = cleaned
    .replace(/\bapp\.current_tenant_id\b/gi, "__ALLOWED_GUC__")
    .replace(/\bconvert\.current_tenant_id\s*\(\s*\)/gi, "__ALLOWED_HELPER__")
    .replace(/\bAS\s+tenant_id\b/gi, "AS __ALLOWED_ALIAS__");

  if (!/\btenant_id\b/i.test(withoutAllowed)) return;

  const badPatterns = [
    /\b(?:where|and|or|set|group\s+by|order\s+by|partition\s+by|having)\b[^;]*?\b(?:[a-z_][a-z0-9_]*\.)?tenant_id\b/i,
    /\bon\s+conflict\s*\([^)]*\btenant_id\b/i,
    /\busing\s*\([^)]*\btenant_id\b/i,
    /\binsert\s+into\s+convert\.[a-z0-9_]+\s*(?:as\s+[a-z0-9_]+\s*)?\([^)]*\btenant_id\b/i,
    /\b(?:join|on)\b[^;]*?\b(?:[a-z_][a-z0-9_]*\.)?tenant_id\s*=/i,
    /\bselect\b[^;]*?\b(?:[a-z_][a-z0-9_]*\.)?tenant_id\b[^;]*?\bfrom\s+convert\./i,
    /\breturning\b[^;]*?\b(?:[a-z_][a-z0-9_]*\.)?tenant_id\b/i,
  ];
  for (const pattern of badPatterns) {
    if (pattern.test(withoutAllowed)) {
      violations.push(
        `${fileLabel}:${literal.line}: legacy SQL column "tenant_id" detected after Wave 3B cutover (0026); use "workspace_id" instead (see docs/database.md)`,
      );
      return;
    }
  }
}

function checkRuntimeSources(targets, violations) {
  for (const target of targets) {
    for (const file of walkSourceFiles(target)) {
      const label = displayPath(file);
      const source = readFileSync(file, "utf8");
      if (!/\b(?:tenant_id|redacted_orders)\b/i.test(source)) continue;
      for (const literal of extractStringLiterals(source)) {
        checkRuntimeSqlLiteral(label, literal, violations);
      }
    }
  }
}

const opts = parseArgs(process.argv.slice(2));
const violations = [];
if (!opts.skipMigrations) checkMigrations(opts.migrationsDir, violations);
if (!opts.skipRuntime) checkRuntimeSources(opts.runtimeTargets, violations);

if (violations.length > 0) {
  for (const violation of violations) {
    console.error(`DB CONTRACT VIOLATION: ${violation}`);
  }
  process.exit(1);
}

console.log("db contracts ok");
