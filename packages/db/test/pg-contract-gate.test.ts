import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/migrate.ts";
import { CONVERT_APP_ROLE, withTenantTransaction } from "../src/rls.ts";
import { createTestDb, TestPool, type TestDb } from "./support/db.ts";
import { MIGRATIONS, migrationPrefix } from "./support/migration-prefix.ts";
import { seedPopulatedWorkspaces } from "./support/wave3b-data.ts";
import { dumpNormalizedSchema } from "./support/schema-dump.ts";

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

const RETIRE = "0028_retire_legacy_guc_reader.sql";
const WORKSPACE_TABLES = Object.keys(CONVERT_POLICIES).map((table) => `convert.${table}`);
const ALL_TABLES = [...WORKSPACE_TABLES, ...WORKFLOW_TABLES.map((table) => `public.${table}`)];
const LEGACY_REFERENCE_PROBE = `
WITH definitions AS (
  SELECT 'routine' AS kind, p.oid::regprocedure::text AS object_name,
         CASE WHEN p.prokind IN ('f','p') THEN pg_get_functiondef(p.oid) END AS body
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname NOT IN ('pg_catalog','information_schema')
  UNION ALL
  SELECT 'policy', polrelid::regclass::text || '.' || polname,
         concat_ws(' ', pg_get_expr(polqual,polrelid), pg_get_expr(polwithcheck,polrelid))
    FROM pg_policy
  UNION ALL
  SELECT 'view', c.oid::regclass::text, pg_get_viewdef(c.oid,true)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind IN ('v','m') AND n.nspname NOT IN ('pg_catalog','information_schema')
)
SELECT kind, object_name FROM definitions
 WHERE body ~* '(archway[.](workspace_id|system_scope)|app[.](current_org_id|current_user_id|tenant_id|current_tenant_id))'
 ORDER BY 1,2;`;
const ROLE_SETTINGS_PROBE = `
SELECT setdatabase, setrole, split_part(item,'=',1) AS setting_name
  FROM pg_db_role_setting CROSS JOIN LATERAL unnest(setconfig) AS u(item)
 WHERE lower(split_part(item,'=',1)) IN
       ('archway.workspace_id','archway.system_scope','app.current_org_id',
        'app.current_user_id','app.tenant_id','app.current_tenant_id',
        'app.workspace_id','app.org_id','app.user_id','app.system_scope');`;

async function asRole<T>(
  pool: pg.Pool,
  role: "convert_app" | "convert_workflow_worker" | "convert_shop_lookup",
  run: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(`begin; set local role ${role}`);
    return await run(client);
  } finally {
    await client.query("rollback").catch((error) => {
      client.release(true);
      throw error;
    });
    client.release();
  }
}

async function setScope(client: pg.PoolClient, workspace: string | null, legacy: string | null) {
  if (workspace !== null) {
    await client.query("select set_config('app.workspace_id', $1, true)", [workspace]);
  }
  if (legacy !== null) {
    await client.query("select set_config('app.current_tenant_id', $1, true)", [legacy]);
  }
}

const READ_SCOPE = `select public.archway_tenant_id() as scope,
                           convert.current_tenant_id() as wrapper`;
const READ_TENANTS = "select workspace_id from convert.tenants order by workspace_id";

async function migrationLedger(pool: pg.Pool) {
  return (await pool.query("select * from public.convert_schema_migrations order by name")).rows;
}

function migrationReceipts(files: readonly string[]) {
  return files.map((name) => ({
    name,
    checksum: createHash("sha256")
      .update(readFileSync(new URL(name, MIGRATIONS)))
      .digest("hex"),
    applied_at: expect.any(Date),
  }));
}

async function scopeRoutines(pool: pg.Pool) {
  return (
    await pool.query(`
      select p.oid::text as oid, n.nspname as schema, p.proname as name,
             p.proowner::regrole::text as owner, l.lanname as language,
             pg_get_function_result(p.oid) as result, pg_get_function_arguments(p.oid) as arguments,
             p.provolatile as volatility, p.prosecdef as definer, p.proparallel as parallel,
             p.proconfig as config, obj_description(p.oid, 'pg_proc') as comment,
             array(select p2.grantee::regrole::text
                     from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) p2
                    where p2.privilege_type = 'EXECUTE'
                    order by 1) as executors,
             array(select concat_ws(':', a.grantor::regrole::text, a.grantee::regrole::text,
                                    a.privilege_type, a.is_grantable)
                     from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                    where a.grantee <> 0 order by 1) as named_acl
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        join pg_language l on l.oid = p.prolang
       where p.oid in ('public.archway_tenant_id()'::regprocedure,
                       'convert.current_tenant_id()'::regprocedure)
       order by n.nspname
    `)
  ).rows;
}

async function readAllRows(pool: pg.Pool) {
  return Promise.all(
    ALL_TABLES.map(async (table) => {
      const { rows } = await pool.query(`select to_jsonb(t) as data from ${table} t order by data`);
      expect(rows.length, table).toBeGreaterThanOrEqual(2);
      return rows;
    }),
  );
}

describe("PG18 canonical-only RLS, pooling, and schema.sql contract gate", () => {
  let db: TestDb;
  let single: pg.Pool;
  let tenantA: string;
  let tenantB: string;
  let priorRoutines: Awaited<ReturnType<typeof scopeRoutines>>;

  beforeAll(async () => {
    db = await createTestDb(4, "empty");
    const seed = migrationPrefix(23);
    const cutover = migrationPrefix(26);
    const v5 = migrationPrefix(27);
    const broken = migrationPrefix(28);
    try {
      expect((await migrate(db.pool, seed.directory)).applied).toEqual(seed.files);
      [tenantA, tenantB] = await seedPopulatedWorkspaces(db.pool);
      expect((await migrate(db.pool, cutover.directory)).applied).toEqual(cutover.files.slice(23));
      await db.pool.query(
        "create unique index concurrently tenants_workspace_id_pkey_idx on convert.tenants (workspace_id)",
      );
      expect((await migrate(db.pool, v5.directory)).applied).toEqual(v5.files.slice(26));

      priorRoutines = await scopeRoutines(db.pool);
      const priorLedger = await migrationLedger(db.pool);
      const priorSchema = dumpNormalizedSchema(db.connectionString);
      const priorRows = await readAllRows(db.pool);
      expect(priorLedger).toEqual(migrationReceipts(v5.files));
      expect((await db.pool.query(LEGACY_REFERENCE_PROBE)).rows).toEqual([
        { kind: "routine", object_name: "archway_tenant_id()" },
      ]);
      const expectLegacyFallback = () =>
        asRole(db.pool, CONVERT_APP_ROLE, async (client) => {
          await setScope(client, null, tenantB);
          expect((await client.query(READ_SCOPE)).rows).toEqual([
            { scope: tenantB, wrapper: tenantB },
          ]);
          expect((await client.query(READ_TENANTS)).rows).toEqual([{ workspace_id: tenantB }]);
        });
      await expectLegacyFallback();

      appendFileSync(join(broken.directory, RETIRE), "\nSELECT 1 / 0;\n");
      await expect(migrate(db.pool, broken.directory)).rejects.toMatchObject({ code: "22012" });
      expect(dumpNormalizedSchema(db.connectionString)).toBe(priorSchema);
      expect(await scopeRoutines(db.pool)).toEqual(priorRoutines);
      expect(await migrationLedger(db.pool)).toEqual(priorLedger);
      await expectLegacyFallback();

      expect((await migrate(db.pool)).applied).toEqual([RETIRE]);
      expect((await migrate(db.pool)).applied).toEqual([]);
      const ledger = await migrationLedger(db.pool);
      expect(ledger.slice(0, -1)).toEqual(priorLedger);
      expect(ledger.slice(-1)).toEqual(migrationReceipts([RETIRE]));
      expect(await readAllRows(db.pool)).toEqual(priorRows);
    } finally {
      seed.clean();
      cutover.clean();
      v5.clean();
      broken.clean();
    }
    single = new TestPool({ connectionString: db.connectionString, max: 1 });
  });

  afterAll(async () => {
    await single?.end();
    await db?.drop();
  });

  it("installs exactly 0001 through 0028 on an empty PG18 database and reruns with no work", async () => {
    const fresh = await createTestDb(1, "empty");
    const latest = migrationPrefix(28);
    try {
      expect(latest.files.map((name) => Number(name.slice(0, 4)))).toEqual(
        Array.from({ length: 28 }, (_, index) => index + 1),
      );
      expect((await migrate(fresh.pool)).applied).toEqual(latest.files);
      expect((await migrate(fresh.pool)).applied).toEqual([]);
      expect(await migrationLedger(fresh.pool)).toEqual(migrationReceipts(latest.files));
      expect((await fresh.pool.query(LEGACY_REFERENCE_PROBE)).rows).toEqual([]);
      expect(dumpNormalizedSchema(fresh.connectionString)).toBe(COMMITTED_SCHEMA_SQL);
    } finally {
      latest.clean();
      await fresh.drop();
    }
  });

  it("runs on PostgreSQL 18 and uses native UUIDv7", async () => {
    const server = await db.pool.query(`
      select current_setting('server_version_num')::int BETWEEN 180000 AND 189999 as pg18,
             uuid_extract_version(uuidv7()) as version
    `);
    expect(server.rows).toEqual([{ pg18: true, version: 7 }]);
  });

  it("replaces scope in place, preserves named ACLs and owner, and removes PUBLIC EXECUTE", async () => {
    const routines = await scopeRoutines(db.pool);
    const {
      rows: [login],
    } = await db.pool.query("select current_user as owner");
    const expectedOwner = login.owner;
    const stable = {
      owner: expectedOwner,
      language: "sql",
      result: "uuid",
      arguments: "",
      volatility: "s",
      definer: false,
      parallel: "r",
      config: ["search_path=pg_catalog, pg_temp"],
    };
    expect(routines).toEqual([
      expect.objectContaining({
        ...stable,
        schema: "convert",
        name: "current_tenant_id",
        comment: expect.stringContaining("Delegates to public.archway_tenant_id()"),
        executors: [expectedOwner, "convert_app", "convert_shop_lookup_owner"].toSorted(),
      }),
      expect.objectContaining({
        ...stable,
        schema: "public",
        name: "archway_tenant_id",
        comment: expect.stringContaining("reading only app.workspace_id"),
        executors: [
          expectedOwner,
          "convert_app",
          "convert_shop_lookup",
          "convert_shop_lookup_owner",
          "convert_workflow_worker",
        ].toSorted(),
      }),
    ]);
    expect(priorRoutines[1]).toMatchObject({
      language: "plpgsql",
      config: ["search_path=pg_catalog"],
      volatility: "s",
      definer: false,
      parallel: "r",
    });
    const identity = ({ oid, owner, named_acl }: (typeof routines)[number]) => ({
      oid,
      owner,
      named_acl,
    });
    expect(routines.map(identity)).toEqual(priorRoutines.map(identity));
    expect((await db.pool.query(LEGACY_REFERENCE_PROBE)).rows).toEqual([]);
    expect((await db.pool.query(ROLE_SETTINGS_PROBE)).rows).toEqual([]);
  });

  it("resolves scope and private rows from canonical input alone under the restricted app role", async () => {
    const scenarios = [
      { name: "both missing", workspace: null, legacy: null, scope: null },
      { name: "both empty", workspace: "", legacy: "", scope: null },
      { name: "canonical only", workspace: tenantA, legacy: null, scope: tenantA },
      { name: "legacy only", workspace: null, legacy: tenantB, scope: null },
      { name: "matching values", workspace: tenantA, legacy: tenantA, scope: tenantA },
      { name: "different values", workspace: tenantA, legacy: tenantB, scope: tenantA },
      { name: "malformed legacy only", workspace: null, legacy: "not-a-uuid", scope: null },
      {
        name: "valid canonical with malformed legacy",
        workspace: tenantA,
        legacy: "not-a-uuid",
        scope: tenantA,
      },
      { name: "malformed canonical only", workspace: "not-a-uuid", legacy: null, error: "22P02" },
      {
        name: "malformed canonical with valid legacy",
        workspace: "not-a-uuid",
        legacy: tenantB,
        error: "22P02",
      },
    ];
    for (const { name, workspace, legacy, scope, error } of scenarios) {
      await asRole(single, CONVERT_APP_ROLE, async (client) => {
        expect(
          (
            await client.query(`
            select rolname, rolsuper, rolbypassrls
              from pg_roles where rolname = current_user
          `)
          ).rows,
          name,
        ).toEqual([{ rolname: CONVERT_APP_ROLE, rolsuper: false, rolbypassrls: false }]);
        await setScope(client, workspace, legacy);
        if (error) {
          await expect(client.query(READ_SCOPE), name).rejects.toMatchObject({ code: error });
          return;
        }
        expect((await client.query(READ_SCOPE)).rows, name).toEqual([{ scope, wrapper: scope }]);
        expect((await client.query(READ_TENANTS)).rows, name).toEqual(
          scope === null ? [] : [{ workspace_id: scope }],
        );
      });
    }
  });

  it("blocks out-of-scope writes and commits an in-scope write with legacy noise present", async () => {
    const insert =
      "insert into convert.rulesets (workspace_id, key, name, definition_json) values ($1, 'v6-write', 'Write', '{}')";
    for (const workspace of [null, tenantA]) {
      await asRole(db.pool, CONVERT_APP_ROLE, async (client) => {
        await setScope(client, workspace, tenantB);
        expect(
          (
            await client.query(
              "update convert.rulesets set name = 'blocked' where workspace_id = $1",
              [tenantB],
            )
          ).rowCount,
        ).toBe(0);
        expect(
          (await client.query("delete from convert.rulesets where workspace_id = $1", [tenantB]))
            .rowCount,
        ).toBe(0);
        await expect(client.query(insert, [tenantB])).rejects.toMatchObject({ code: "42501" });
      });
    }
    await expect(
      withTenantTransaction(db.pool, tenantA, (client) =>
        client.query("update convert.rulesets set workspace_id = $1", [tenantB]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await withTenantTransaction(db.pool, tenantA, async (client) => {
      await client.query("select set_config('app.current_tenant_id', 'not-a-uuid', true)");
      expect((await client.query(insert, [tenantA])).rowCount).toBe(1);
    });
    expect(
      (await db.pool.query("select workspace_id from convert.rulesets where key = 'v6-write'"))
        .rows,
    ).toEqual([{ workspace_id: tenantA }]);
  });

  it("keeps all 30 populated FORCE RLS tables isolated, including legacy-only denial", async () => {
    const reads = [
      ...WORKSPACE_TABLES.map(
        (table) =>
          [table, `select distinct workspace_id from ${table} order by workspace_id`] as const,
      ),
      [
        "public.workflow_runs",
        "select distinct workspace_id from public.workflow_runs order by workspace_id",
      ],
      ...["workflow_signals", "workflow_steps"].map(
        (table) =>
          [
            `public.${table}`,
            `select distinct r.workspace_id from public.${table} t
           left join public.workflow_runs r on r.run_id = t.run_id order by r.workspace_id`,
          ] as const,
      ),
    ] as const;
    for (const [workspace, legacy] of [
      [tenantA, tenantB],
      [tenantB, null],
      [null, null],
      [null, tenantB],
    ] as const) {
      await asRole(db.pool, CONVERT_APP_ROLE, async (client) => {
        await setScope(client, workspace, legacy);
        for (const [table, sql] of reads) {
          expect(
            (await client.query("select row_security_active($1::regclass) as active", [table]))
              .rows,
            table,
          ).toEqual([{ active: true }]);
          expect((await client.query(sql)).rows, table).toEqual(
            workspace === null ? [] : [{ workspace_id: workspace }],
          );
        }
      });
    }
  });

  it("retains only the worker queue and narrow shop lookup exceptions", async () => {
    const { rows: runs } = await db.pool.query(
      "select run_id from public.workflow_runs order by run_id",
    );
    expect(runs).toHaveLength(2);
    await asRole(db.pool, "convert_workflow_worker", async (client) => {
      await setScope(client, null, "not-a-uuid");
      expect((await client.query("select public.archway_tenant_id() as scope")).rows).toEqual([
        { scope: null },
      ]);
      for (const table of WORKFLOW_TABLES) {
        const { rows } = await client.query(`select run_id from public.${table} order by run_id`);
        expect(rows, table).toEqual(runs);
      }
      await expect(client.query(READ_TENANTS)).rejects.toMatchObject({ code: "42501" });
    });
    await asRole(db.pool, "convert_shop_lookup", async (client) => {
      await setScope(client, null, tenantB);
      const lookup = "select convert.resolve_active_shopify_tenant($1) as workspace";
      expect((await client.query(lookup, ["PRE0024-A.MYSHOPIFY.COM"])).rows).toEqual([
        { workspace: tenantA },
      ]);
      expect((await client.query(lookup, ["absent.myshopify.com"])).rows).toEqual([
        { workspace: null },
      ]);
      await expect(
        client.query("select workspace_id from convert.host_connections"),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("reuses one backend across scoped commits, unscoped reads, savepoints, errors, and timeouts", async () => {
    const state = `
      select pg_backend_pid() as pid, current_user as role, session_user as login,
             nullif(current_setting('app.workspace_id', true), '') as workspace,
             nullif(current_setting('app.current_tenant_id', true), '') as legacy,
             current_setting('statement_timeout') as statement_timeout,
             current_setting('lock_timeout') as lock_timeout,
             public.archway_tenant_id() as scope
    `;
    const [idle] = (await single.query(state)).rows;
    expect(idle).toMatchObject({ role: idle.login, workspace: null, legacy: null, scope: null });
    const expectIdleBackend = async () => {
      expect((await single.query(state)).rows).toEqual([idle]);
      await asRole(single, CONVERT_APP_ROLE, async (client) => {
        expect((await client.query(state)).rows).toEqual([{ ...idle, role: CONVERT_APP_ROLE }]);
        expect((await client.query(READ_TENANTS)).rows).toEqual([]);
      });
    };
    const expectWorkspace = async (client: Pick<pg.PoolClient, "query">, workspace: string) => {
      const {
        rows: [observed],
      } = await client.query(state);
      expect(observed).toMatchObject({
        pid: idle.pid,
        role: CONVERT_APP_ROLE,
        workspace,
        legacy: null,
        scope: workspace,
      });
      expect((await client.query(READ_TENANTS)).rows).toEqual([{ workspace_id: workspace }]);
      return observed;
    };
    await withTenantTransaction(single, tenantA, (client) => expectWorkspace(client, tenantA));
    await expectIdleBackend();
    await withTenantTransaction(single, tenantB, async (client) => {
      await expectWorkspace(client, tenantB);
      await client.query("savepoint bad_scope");
      await client.query("select set_config('app.workspace_id', 'not-a-uuid', true)");
      await expect(client.query(READ_TENANTS)).rejects.toMatchObject({ code: "22P02" });
      await client.query("rollback to savepoint bad_scope; release savepoint bad_scope");
      await expectWorkspace(client, tenantB);
    });
    await expectIdleBackend();
    await expect(
      withTenantTransaction(single, tenantA, async (client) => {
        await expectWorkspace(client, tenantA);
        await client.query("select set_config('app.workspace_id', 'not-a-uuid', true)");
        await client.query(READ_SCOPE);
      }),
    ).rejects.toMatchObject({ code: "22P02" });
    await expectIdleBackend();
    let sleepStarted = false;
    await expect(
      withTenantTransaction(
        single,
        tenantA,
        async (client) => {
          const { statement_timeout, lock_timeout } = await expectWorkspace(client, tenantA);
          expect(statement_timeout).toBe("100ms");
          expect(lock_timeout).toBe("75ms");
          sleepStarted = true;
          await client.query("select pg_sleep(1)");
        },
        { statementTimeoutMs: 100, lockTimeoutMs: 75 },
      ),
    ).rejects.toMatchObject({ code: "57014" });
    expect(sleepStarted).toBe(true);
    await expectIdleBackend();
    await withTenantTransaction(single, tenantB, (client) => expectWorkspace(client, tenantB));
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
    expect(tables.rows.map(({ tbl }) => tbl)).toEqual([...ALL_TABLES]);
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
      tx.query(
        "explain (analyze, buffers, verbose, format json) select workspace_id from convert.tenants",
      ),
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
