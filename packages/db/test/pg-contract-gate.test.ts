// Live PostgreSQL 18 catalog, dual-GUC RLS, single-backend pooling, and schema.sql drift gate.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONVERT_APP_ROLE, provisionTenant, withTenantTransaction } from "../src/rls.ts";
import { createTestDb, TestPool, type TestDb } from "./support/db.ts";

const COMMITTED_SCHEMA_SQL = readFileSync(
  new URL("../migrations/schema.sql", import.meta.url),
  "utf8",
);

const CONVERT_POLICIES = {
  blocks: "blocks_tenant_isolation",
  config_apply_receipts: "tenant_isolation",
  config_audit_log: "config_audit_log_tenant_isolation",
  copurchase_edges: "copurchase_edges_tenant_isolation",
  copurchase_product_counts: "copurchase_product_counts_tenant_isolation",
  copurchase_variant_counts: "copurchase_variant_counts_tenant_isolation",
  events_rollup_daily: "events_rollup_daily_tenant_isolation",
  experiment_exposures: "experiment_exposures_tenant_isolation",
  experiment_exposures_rollup_daily: "tenant_isolation",
  experiments: "experiments_tenant_isolation",
  gdpr_redaction_audit: "tenant_isolation",
  host_connections: "host_connections_tenant_isolation",
  hosted_survey_submissions: "tenant_isolation",
  installed_app_extensions: "tenant_isolation",
  landing_pages: "landing_pages_tenant_isolation",
  order_receipts: "order_receipts_tenant_isolation",
  post_purchase_changeset_ledger: "tenant_isolation",
  post_purchase_funnel_state: "tenant_isolation",
  promo_placements: "promo_placements_tenant_isolation",
  quizzes: "tenant_isolation",
  redacted_orders: "tenant_isolation",
  rulesets: "rulesets_tenant_isolation",
  survey_impressions: "survey_impressions_tenant_isolation",
  survey_questions: "survey_questions_tenant_isolation",
  survey_responses: "survey_responses_tenant_isolation",
  tenant_order_counters: "tenant_isolation",
  tenants: "tenants_tenant_isolation",
};
const WORKFLOW_TABLES = ["workflow_runs", "workflow_signals", "workflow_steps"] as const;

function expectedPolicy(tbl: string, polname: string, qual: string, roles = ["public"]) {
  return { tbl, polname, permissive: true, command: "*", roles, qual, chk: qual };
}

function normalizePolicyExpression(expr: string) {
  return expr.replace(/\bpublic\./g, "").replace(/\s+/g, " ");
}

function normalizePg18SchemaDump(raw: string): string {
  return (
    raw
      .replace(/\r\n/g, "\n")
      .split("\n")
      .filter((line) => {
        if (line.startsWith("--")) return false;
        if (/^\\(?:un)?restrict\b/.test(line)) return false;
        if (
          /^SET\s+(?:transaction_timeout|idle_in_transaction_session_timeout|default_table_access_method)\s*=/.test(
            line,
          )
        ) {
          return false;
        }
        if (line.includes("pg_attver")) return false;
        return true;
      })
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim() + "\n"
  );
}

function findLocalPg18Dump(): string | null {
  const candidates: string[] = [];
  if (process.env["PG_BIN"]) candidates.push(join(process.env["PG_BIN"], "pg_dump"));
  candidates.push(
    "/opt/homebrew/opt/postgresql@18/bin/pg_dump",
    "/usr/local/opt/postgresql@18/bin/pg_dump",
    "/usr/lib/postgresql/18/bin/pg_dump",
    "pg_dump",
  );
  for (const candidate of candidates) {
    if (candidate.includes("/") && !existsSync(candidate)) continue;
    try {
      const version = execFileSync(candidate, ["--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const match = version.match(/\(PostgreSQL\)\s+(\d+)/);
      if (match && Number(match[1]) >= 18) return candidate;
    } catch {
      // Continue searching candidates.
    }
  }
  return null;
}

function findDockerPg18Image(): string {
  if (process.env["TEST_POSTGRES_IMAGE"]) return process.env["TEST_POSTGRES_IMAGE"];
  try {
    const out = execFileSync("docker", ["images", "--format", "{{.Repository}}:{{.Tag}} {{.ID}}"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const lines = out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const tagged18 = lines.find((l) => /^postgres:18\b/.test(l));
    if (tagged18) return tagged18.split(" ")[0]!;
    const digestPostgres = lines.find((l) => /^postgres:<none>\s/.test(l));
    if (digestPostgres) return digestPostgres.split(" ")[1]!;
  } catch {
    // Fall back to canonical tag.
  }
  return "postgres:18";
}

function dumpNormalizedSchema(connectionString: string): string {
  const parsed = new URL(connectionString);
  const password = decodeURIComponent(parsed.password);
  parsed.password = "";
  const extraArgs = [
    "--schema-only",
    "--no-owner",
    "--no-privileges",
    "--exclude-table=public.convert_schema_migrations",
  ];
  const localPgDump = findLocalPg18Dump();
  if (localPgDump) {
    const raw = execFileSync(localPgDump, [...extraArgs, "--dbname", parsed.toString()], {
      encoding: "utf8",
      maxBuffer: 32 << 20,
      env: { ...process.env, ...(password ? { PGPASSWORD: password } : {}) },
    });
    return normalizePg18SchemaDump(raw);
  }
  if (
    process.platform === "darwin" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
  ) {
    parsed.hostname = "host.docker.internal";
  }
  const image = findDockerPg18Image();
  const dockerArgs = ["run", "--rm", "--network", "host"];
  if (password) dockerArgs.push("-e", "PGPASSWORD");
  dockerArgs.push(image, "pg_dump", ...extraArgs, "--dbname", parsed.toString());
  const raw = execFileSync("docker", dockerArgs, {
    encoding: "utf8",
    maxBuffer: 32 << 20,
    env: { ...process.env, ...(password ? { PGPASSWORD: password } : {}) },
  });
  return normalizePg18SchemaDump(raw);
}

describe("PG18 catalog, dual-GUC RLS, pooling, and schema.sql contract gate", () => {
  let db: TestDb;
  let single: pg.Pool;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    db = await createTestDb();
    tenantA = (
      await provisionTenant(db.pool, {
        tenantKey: "shop:shopify:shopify:gate-a",
        host: "shopify",
        deployment: "shopify",
        shopId: "gate-a",
        displayName: "Gate Alpha",
      })
    ).tenantId;
    tenantB = (
      await provisionTenant(db.pool, {
        tenantKey: "shop:shopify:shopify:gate-b",
        host: "shopify",
        deployment: "shopify",
        shopId: "gate-b",
        displayName: "Gate Beta",
      })
    ).tenantId;
    single = new TestPool({ connectionString: db.connectionString, max: 1 });
  });

  afterAll(async () => {
    await single?.end();
    await db?.drop();
  });

  it("runs on PostgreSQL 18 and uses native UUIDv7", async () => {
    const server = await db.pool.query(`
      select current_setting('server_version_num')::int / 10000 as major,
             uuid_extract_version(uuidv7()) as version
    `);
    expect(server.rows).toEqual([{ major: 18, version: 7 }]);
  });

  it("defines public.archway_tenant_id() with PG18 STABLE INVOKER PARALLEL RESTRICTED and pg_catalog search_path", async () => {
    const res = await db.pool.query<{
      volatile: string;
      secdef: boolean;
      parallel: string;
      proconfig: string[];
      appExec: boolean;
    }>(`
      select
        p.provolatile as volatile,
        p.prosecdef as secdef,
        p.proparallel as parallel,
        p.proconfig as proconfig,
        has_function_privilege('convert_app', p.oid, 'execute') as "appExec"
      from pg_proc p
      where p.oid = 'public.archway_tenant_id()'::regprocedure
    `);
    expect(res.rows).toEqual([
      {
        volatile: "s",
        secdef: false,
        parallel: "r",
        proconfig: ["search_path=pg_catalog"],
        appExec: true,
      },
    ]);
  });

  it("enforces two-tenant isolation via dual-write, canonical app.workspace_id, and legacy app.current_tenant_id", async () => {
    const dualA = await withTenantTransaction(db.pool, tenantA, async (client) => {
      const gucs = await client.query<{
        role: string;
        ws: string;
        legacy: string;
        resolved: string;
        compat: string;
      }>(
        `select current_user as role,
                current_setting('app.workspace_id', true) as ws,
                current_setting('app.current_tenant_id', true) as legacy,
                public.archway_tenant_id()::text as resolved,
                convert.current_tenant_id()::text as compat`,
      );
      const tenants = await client.query<{ tenant_id: string }>(
        "select tenant_id::text from convert.tenants",
      );
      return { gucs: gucs.rows[0], tenants: tenants.rows };
    });
    expect(dualA.gucs).toEqual({
      role: CONVERT_APP_ROLE,
      ws: tenantA,
      legacy: tenantA,
      resolved: tenantA,
      compat: tenantA,
    });
    expect(dualA.tenants).toEqual([{ tenant_id: tenantA }]);

    for (const [guc, tenantId] of [
      ["app.workspace_id", tenantA],
      ["app.current_tenant_id", tenantB],
    ] as const) {
      const client = await db.pool.connect();
      try {
        await client.query("begin");
        await client.query(`set local role ${CONVERT_APP_ROLE}`);
        await client.query("select set_config($1, $2, true)", [guc, tenantId]);
        const res = await client.query<{ tenant_id: string }>(
          "select tenant_id::text from convert.tenants",
        );
        expect(res.rows, guc).toEqual([{ tenant_id: tenantId }]);
      } finally {
        await client.query("rollback");
        client.release();
      }
    }
  });

  it("fails closed when unset, rejects conflicting GUCs with 22023, and rejects malformed UUIDs with 22P02", async () => {
    const client = await db.pool.connect();
    try {
      // Unset scope -> 0 rows and INSERT fails with 42501.
      await client.query("begin");
      await client.query(`set local role ${CONVERT_APP_ROLE}`);
      expect((await client.query("select 1 from convert.tenants")).rowCount).toBe(0);
      expect(
        (await client.query("update convert.tenants set display_name = 'unscoped'")).rowCount,
      ).toBe(0);
      await expect(
        client.query(
          "insert into convert.rulesets (tenant_id, key, name, definition_json) values ($1, 'k', 'n', '{}')",
          [tenantA],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await client.query("rollback");

      // Conflicting app.workspace_id vs app.current_tenant_id -> 22023.
      await client.query("begin");
      await client.query(`set local role ${CONVERT_APP_ROLE}`);
      await client.query(
        "select set_config('app.workspace_id', $1, true), set_config('app.current_tenant_id', $2, true)",
        [tenantA, tenantB],
      );
      await expect(client.query("select 1 from convert.tenants")).rejects.toMatchObject({
        code: "22023",
      });
      await client.query("rollback");

      // Malformed non-empty UUID in either GUC (even when the other is valid) -> 22P02.
      for (const [ws, legacy] of [
        ["not-a-uuid", ""],
        ["", "not-a-uuid"],
        ["not-a-uuid", tenantA],
        [tenantA, "not-a-uuid"],
      ] as const) {
        await client.query("begin");
        await client.query(`set local role ${CONVERT_APP_ROLE}`);
        await client.query(
          "select set_config('app.workspace_id', $1, true), set_config('app.current_tenant_id', $2, true)",
          [ws, legacy],
        );
        await expect(
          client.query("select 1 from convert.tenants"),
          `${ws}|${legacy}`,
        ).rejects.toMatchObject({ code: "22P02" });
        await client.query("rollback");
      }
    } finally {
      client.release();
    }
  });

  it("keeps single-backend pool reuse leak-free across commit, rollback, and savepoint rollback", async () => {
    const pidA = await withTenantTransaction(single, tenantA, async (client) => {
      const res = await client.query<{ pid: number; rows: string[] }>(
        "select pg_backend_pid() as pid, array_agg(tenant_id::text) as rows from convert.tenants",
      );
      expect(res.rows[0]!.rows).toEqual([tenantA]);
      return res.rows[0]!.pid;
    });

    // Outside transaction on the exact same backend: both GUCs empty.
    const idle = await single.query<{
      pid: number;
      ws: string | null;
      legacy: string | null;
      resolved: string | null;
    }>(
      `select pg_backend_pid() as pid,
              nullif(current_setting('app.workspace_id', true), '') as ws,
              nullif(current_setting('app.current_tenant_id', true), '') as legacy,
              public.archway_tenant_id()::text as resolved`,
    );
    expect(idle.rows[0]).toEqual({ pid: pidA, ws: null, legacy: null, resolved: null });

    // Savepoint rollback restores prior consistent dual-GUC scope cleanly.
    const afterSp = await withTenantTransaction(single, tenantB, async (client) => {
      const pid = (await client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!
        .pid;
      await client.query("savepoint sp_conflict");
      await client.query("select set_config('app.workspace_id', $1, true)", [tenantA]);
      await expect(client.query("select 1 from convert.tenants")).rejects.toMatchObject({
        code: "22023",
      });
      await client.query("rollback to savepoint sp_conflict");
      const rows = await client.query<{ tenant_id: string }>(
        "select tenant_id::text from convert.tenants",
      );
      return { pid, tenants: rows.rows.map((r) => r.tenant_id) };
    });
    expect(afterSp).toEqual({ pid: pidA, tenants: [tenantB] });
  });

  it("keeps the exact policies, with workspace scope on Convert and worker scope only on workflows", async () => {
    const tables = await db.pool.query<{
      tbl: string;
      rls: boolean;
      force_rls: boolean;
      comment: string | null;
    }>(`
      select n.nspname || '.' || c.relname as tbl, c.relrowsecurity as rls,
             c.relforcerowsecurity as force_rls, obj_description(c.oid, 'pg_class') as comment
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('convert', 'public')
        and c.relkind in ('r', 'p')
        and c.relname <> 'convert_schema_migrations'
      order by 1
    `);
    expect(tables.rows.map(({ tbl }) => tbl)).toEqual([
      ...Object.keys(CONVERT_POLICIES).map((table) => `convert.${table}`),
      ...WORKFLOW_TABLES.map((table) => `public.${table}`),
    ]);
    expect(tables.rows.filter((r) => !r.comment || !r.rls || !r.force_rls)).toEqual([]);

    const policies = await db.pool.query<{
      tbl: string;
      polname: string;
      permissive: boolean;
      command: string;
      roles: string[];
      qual: string;
      chk: string;
    }>(`
      select n.nspname || '.' || c.relname as tbl, p.polname, p.polpermissive as permissive,
             p.polcmd::text as command,
             array(select case when r = 0 then 'public' else r::regrole::text end
                     from unnest(p.polroles) r order by r) as roles,
             pg_get_expr(p.polqual, p.polrelid) as qual,
             pg_get_expr(p.polwithcheck, p.polrelid) as chk
      from pg_policy p
      join pg_class c on c.oid = p.polrelid
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('convert', 'public')
      order by 1, 2
    `);
    const helper = "( SELECT archway_tenant_id() AS archway_tenant_id)";
    expect(
      policies.rows.map(({ qual, chk, ...metadata }) => ({
        ...metadata,
        qual: normalizePolicyExpression(qual),
        chk: normalizePolicyExpression(chk),
      })),
    ).toEqual([
      ...Object.entries(CONVERT_POLICIES).map(([table, name]) =>
        expectedPolicy(`convert.${table}`, name, `(workspace_id = ${helper})`),
      ),
      ...WORKFLOW_TABLES.flatMap((table) => {
        const direct = `workspace_id = (${helper})::text`;
        const isolation =
          table === "workflow_runs"
            ? `(${direct})`
            : `(EXISTS ( SELECT 1 FROM workflow_runs r WHERE ((r.run_id = ${table}.run_id) AND (r.${direct}))))`;
        const target = `public.${table}`;
        return [
          expectedPolicy(target, "tenant_isolation", isolation),
          expectedPolicy(target, "workflow_worker_queue", "true", ["convert_workflow_worker"]),
        ];
      }),
    ]);
  });

  it("uses an InitPlan for the RLS helper under the restricted app role", async () => {
    const res = await withTenantTransaction(db.pool, tenantA, (tx) =>
      tx.query("explain (verbose, format json) select workspace_id from convert.tenants"),
    );
    expect(res.rows[0]!["QUERY PLAN"][0].Plan.Plans).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          "Parent Relationship": "InitPlan",
          Output: [expect.stringMatching(/^(?:public\.)?archway_tenant_id\(\)$/)],
        }),
      ]),
    );
  });

  it("matches committed packages/db/migrations/schema.sql with zero drift on live PostgreSQL 18", () => {
    const live = dumpNormalizedSchema(db.connectionString);
    expect(live).toBe(COMMITTED_SCHEMA_SQL);
  });
});
