// Live PostgreSQL 18 Wave 3B Phase 1 Expand-Contract verification gate:
// proves bidirectional tenant_id <-> workspace_id sync, conflict rejection (22023),
// mixed-version ON CONFLICT parity, single authoritative RLS preservation (zero OR policies),
// exact-UUID pre-0024 upgrade backfill, and untouched public.workflow_* text workspace_id.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { migrate } from "../src/migrate.ts";
import { CONVERT_APP_ROLE, provisionTenant, withTenantTransaction } from "../src/rls.ts";
import { createTestDb, TestPool, type TestDb } from "./support/db.ts";
import { migrationPrefix } from "./support/migration-prefix.ts";
import { seedPopulatedWorkspaces, CONVERT_TABLES } from "./support/wave3b-data.ts";
import { withLegacyTenantTransaction } from "./support/legacy-tenant.ts";

const RESTRICT_FK_TABLES = new Set(["config_audit_log", "gdpr_redaction_audit"]);
const HELPER_MIGRATION = "0023_rls_tenant_helper_and_comments.sql";
const EXPAND_MIGRATION = "0024_expand_workspace_id.sql";
const UPGRADE_ROUTES = ["staged", "one invocation"] as const;
const PARALLEL_WORKSPACE_INDEXES = [
  "tenants_workspace_id_key",
  "uq_convert_blocks_workspace_key",
  "uq_convert_config_apply_receipts_workspace_key",
  "idx_convert_config_audit_workspace_applied",
  "uq_convert_copurchase_edges_workspace_pair",
  "uq_convert_copurchase_product_counts_workspace_prod",
  "uq_convert_copurchase_variant_counts_workspace_var",
  "uq_convert_events_rollup_daily_workspace_bucket",
  "uq_convert_exposures_workspace_exp_subject",
  "uq_convert_exp_exposures_rollup_daily_workspace",
  "uq_convert_experiments_workspace_key",
  "uq_convert_experiments_workspace_experiment_id",
  "idx_convert_gdpr_redaction_audit_workspace",
  "uq_convert_host_connections_workspace_host_dep",
  "uq_convert_hosted_survey_submissions_workspace_jti",
  "uq_convert_installed_app_extensions_workspace_slug",
  "uq_convert_landing_pages_workspace_key",
  "uq_convert_landing_pages_workspace_slug",
  "uq_convert_order_receipts_workspace_order",
  "uq_convert_pp_ledger_workspace_key",
  "uq_convert_pp_funnel_workspace_ref",
  "uq_convert_promo_placements_workspace_key",
  "uq_convert_quizzes_workspace_key",
  "uq_convert_redacted_orders_workspace_hash",
  "uq_convert_rulesets_workspace_key",
  "uq_convert_survey_impressions_workspace_key_order",
  "uq_convert_survey_questions_workspace_key",
  "uq_convert_survey_questions_workspace_survey_id",
  "uq_convert_survey_responses_workspace_key_order",
  "uq_convert_tenant_order_counters_workspace",
] as const;

async function assertConvertPolicyScope(pool: pg.Pool, scope: "tenant_id" | "workspace_id") {
  const policies = await pool.query<{ tbl: string; qual: string; chk: string }>(`
    select c.relname as tbl, pg_get_expr(p.polqual, p.polrelid) as qual,
           pg_get_expr(p.polwithcheck, p.polrelid) as chk
      from pg_policy p
      join pg_class c on c.oid = p.polrelid
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'convert'
     order by c.relname
  `);
  const expr = `(${scope} = ( SELECT archway_tenant_id() AS archway_tenant_id))`;
  expect(
    policies.rows.map(({ tbl, qual, chk }) => ({
      tbl,
      qual: qual.replace("public.archway_tenant_id", "archway_tenant_id"),
      chk: chk.replace("public.archway_tenant_id", "archway_tenant_id"),
    })),
  ).toEqual(CONVERT_TABLES.map((tbl) => ({ tbl, qual: expr, chk: expr })));
}

async function assertClientStage(
  pool: pg.Pool,
  tenantId: string,
  expanded: boolean,
  compatibleReader: boolean,
) {
  const legacySql = "select tenant_id::text as id from convert.tenants";
  const workspaceSql = "select workspace_id::text as id from convert.tenants";
  const expected = [{ id: tenantId }];
  expect(
    (await withLegacyTenantTransaction(pool, tenantId, (tx) => tx.query(legacySql))).rows,
  ).toEqual(expected);
  const dual = await withLegacyTenantTransaction(pool, tenantId, async (tx) => {
    await tx.query("select set_config('app.workspace_id', $1, true)", [tenantId]);
    return tx.query(legacySql);
  });
  expect(dual.rows).toEqual(expected);
  expect((await withTenantTransaction(pool, tenantId, (tx) => tx.query(legacySql))).rows).toEqual(
    compatibleReader ? expected : [],
  );
  const workspace = withTenantTransaction(pool, tenantId, (tx) => tx.query(workspaceSql));
  if (expanded) {
    expect((await workspace).rows).toEqual(expected);
  } else {
    await expect(workspace).rejects.toMatchObject({ code: "42703" });
  }
}

describe("PG18 Wave 3B Phase 1 Expand-Contract (tenant_id <-> workspace_id)", () => {
  let db: TestDb;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    db = await createTestDb(4, "empty");
    const expanded = migrationPrefix(24);
    try {
      await migrate(db.pool, expanded.directory);
    } finally {
      expanded.clean();
    }
    tenantA = (
      await provisionTenant(db.pool, {
        tenantKey: "shop:shopify:shopify:wave3b-a",
        host: "shopify",
        deployment: "shopify",
        shopId: "wave3b-a",
        displayName: "Wave 3B Alpha",
      })
    ).tenantId;
    tenantB = (
      await provisionTenant(db.pool, {
        tenantKey: "shop:shopify:shopify:wave3b-b",
        host: "shopify",
        deployment: "shopify",
        shopId: "wave3b-b",
        displayName: "Wave 3B Beta",
      })
    ).tenantId;
  });

  afterAll(async () => {
    await db?.drop();
  });

  it("verifies catalog invariants across all 27 convert.* tables and preserves public.workflow_* untouched", async () => {
    // 1. Trigger function posture: SECURITY INVOKER + pg_catalog search_path.
    const fn = await db.pool.query<{
      secdef: boolean;
      proconfig: string[];
      comment: string | null;
    }>(`
      select prosecdef as secdef, proconfig, obj_description(oid, 'pg_proc') as comment
        from pg_proc
       where oid = 'convert.sync_tenant_workspace_id()'::regprocedure
    `);
    expect(fn.rows).toHaveLength(1);
    expect(fn.rows[0]?.secdef).toBe(false);
    expect(fn.rows[0]?.proconfig).toEqual(["search_path=pg_catalog"]);
    expect(fn.rows[0]?.comment).toContain("Phase 1 expand-contract");

    // 2. All 27 convert.* tables have workspace_id uuid NOT NULL + legacy tenant_id uuid NOT NULL + column comment.
    const cols = await db.pool.query<{
      tbl: string;
      col: string;
      type: string;
      notnull: boolean;
      comment: string | null;
    }>(`
      select c.relname as tbl,
             a.attname as col,
             format_type(a.atttypid, a.atttypmod) as type,
             a.attnotnull as notnull,
             col_description(c.oid, a.attnum) as comment
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        join pg_attribute a on a.attrelid = c.oid
       where n.nspname = 'convert'
         and c.relkind = 'r'
         and a.attname in ('tenant_id', 'workspace_id')
         and not a.attisdropped
       order by c.relname, a.attname
    `);
    const workspaceCols = cols.rows.filter((r) => r.col === "workspace_id");
    const tenantCols = cols.rows.filter((r) => r.col === "tenant_id");
    expect(workspaceCols.map((r) => r.tbl)).toEqual([...CONVERT_TABLES]);
    expect(tenantCols.map((r) => r.tbl)).toEqual([...CONVERT_TABLES]);
    for (const row of tenantCols) {
      expect(row, row.tbl).toMatchObject({ type: "uuid", notnull: true });
    }
    for (const row of workspaceCols) {
      expect(row.type, row.tbl).toBe("uuid");
      expect(row.notnull, row.tbl).toBe(true);
      expect(row.comment, row.tbl).toContain("Phase 1 expand-contract");
    }

    // 3. All 27 convert.* tables have BEFORE INSERT OR UPDATE sync trigger.
    const triggers = await db.pool.query<{ tbl: string; tgname: string; def: string }>(`
      select c.relname as tbl, t.tgname, pg_get_triggerdef(t.oid) as def
        from pg_trigger t
        join pg_class c on c.oid = t.tgrelid
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'convert'
         and not t.tgisinternal
         and t.tgname = 'sync_tenant_workspace_id'
       order by c.relname
    `);
    expect(triggers.rows.map((r) => r.tbl)).toEqual([...CONVERT_TABLES]);
    for (const trg of triggers.rows) {
      expect(trg.def, trg.tbl).toContain("BEFORE INSERT OR UPDATE");
      expect(trg.def, trg.tbl).toContain("convert.sync_tenant_workspace_id()");
    }

    // 4. All 27 convert.* tables have validated CHECK (workspace_id = tenant_id).
    const checks = await db.pool.query<{
      tbl: string;
      conname: string;
      validated: boolean;
      def: string;
    }>(`
      select c.relname as tbl, con.conname, con.convalidated as validated, pg_get_constraintdef(con.oid) as def
        from pg_constraint con
        join pg_class c on c.oid = con.conrelid
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'convert'
         and con.contype = 'c'
         and con.conname like '%_workspace_id_eq_tenant_id'
       order by c.relname
    `);
    expect(checks.rows.map((r) => r.tbl)).toEqual([...CONVERT_TABLES]);
    for (const chk of checks.rows) {
      expect(chk.validated, chk.tbl).toBe(true);
      expect(chk.conname, chk.tbl).toBe(`${chk.tbl}_workspace_id_eq_tenant_id`);
      expect(chk.def, chk.tbl).toBe("CHECK ((workspace_id = tenant_id))");
    }

    // 5. All 26 child tables have validated FK (workspace_id) -> convert.tenants(workspace_id) matching ON DELETE action.
    const fks = await db.pool.query<{
      tbl: string;
      conname: string;
      validated: boolean;
      confdeltype: string;
    }>(`
      select c.relname as tbl, con.conname, con.convalidated as validated, con.confdeltype::text as confdeltype
        from pg_constraint con
        join pg_class c on c.oid = con.conrelid
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'convert'
         and con.contype = 'f'
         and con.conname like '%_workspace_id_fkey'
       order by c.relname
    `);
    const expectedChildren = CONVERT_TABLES.filter((t) => t !== "tenants");
    expect(fks.rows.map((r) => r.tbl)).toEqual(expectedChildren);
    for (const fk of fks.rows) {
      expect(fk.validated, fk.tbl).toBe(true);
      // 'r' = RESTRICT, 'c' = CASCADE
      const expectedAction = RESTRICT_FK_TABLES.has(fk.tbl) ? "r" : "c";
      expect(fk.confdeltype, fk.tbl).toBe(expectedAction);
    }

    // 6. All 30 parallel Phase-2-ready workspace_id indexes exist and are valid.
    const idx = await db.pool.query<{ indexname: string; valid: boolean; ready: boolean }>(
      `
      select ci.relname as indexname, i.indisvalid as valid, i.indisready as ready
        from pg_index i
        join pg_class ci on ci.oid = i.indexrelid
        join pg_namespace n on n.oid = ci.relnamespace
       where n.nspname = 'convert'
         and ci.relname = any($1::text[])
       order by ci.relname
    `,
      [[...PARALLEL_WORKSPACE_INDEXES]],
    );
    expect(idx.rows.map((r) => r.indexname)).toEqual([...PARALLEL_WORKSPACE_INDEXES].toSorted());
    expect(idx.rows.every((r) => r.valid && r.ready)).toBe(true);

    await assertConvertPolicyScope(db.pool, "tenant_id");

    // 8. public.workflow_* remains untouched (text workspace_id on workflow_runs, no sync trigger).
    const wf = await db.pool.query<{
      tbl: string;
      col: string;
      type: string;
    }>(`
      select c.relname as tbl, a.attname as col, format_type(a.atttypid, a.atttypmod) as type
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        join pg_attribute a on a.attrelid = c.oid
       where n.nspname = 'public'
         and c.relname in ('workflow_runs', 'workflow_steps', 'workflow_signals')
         and a.attname in ('tenant_id', 'workspace_id')
         and not a.attisdropped
    `);
    expect(wf.rows).toEqual([{ tbl: "workflow_runs", col: "workspace_id", type: "text" }]);
    const wfTriggers = await db.pool.query(`
      select t.tgname
        from pg_trigger t
        join pg_class c on c.oid = t.tgrelid
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public'
         and c.relname in ('workflow_runs', 'workflow_steps', 'workflow_signals')
         and not t.tgisinternal
    `);
    expect(wfTriggers.rows).toEqual([]);
  });

  it("supports mixed-version old writers (tenant_id only), new writers (workspace_id only), dual writers, and ON CONFLICT parity under convert_app", async () => {
    // 1. Old writer (tenant_id only) -> workspace_id auto-populated identically and visible to new readers.
    await withTenantTransaction(db.pool, tenantA, async (client) => {
      const rule = await client.query<{ tenant_id: string; workspace_id: string }>(
        `insert into convert.rulesets (tenant_id, key, name, definition_json)
         values ($1, 'old_writer_rule', 'Old Writer', '{}'::jsonb)
         returning tenant_id::text, workspace_id::text`,
        [tenantA],
      );
      expect(rule.rows).toEqual([{ tenant_id: tenantA, workspace_id: tenantA }]);

      const readByWorkspace = await client.query<{ key: string }>(
        "select key from convert.rulesets where workspace_id = $1 and key = 'old_writer_rule'",
        [tenantA],
      );
      expect(readByWorkspace.rows).toEqual([{ key: "old_writer_rule" }]);
    });

    // 2. New writer (workspace_id only) on convert.tenants -> preserves exact UUID (zero new UUID generated) and satisfies FORCE RLS.
    const explicitNewWorkspaceId = randomUUID();
    await withTenantTransaction(db.pool, explicitNewWorkspaceId, async (client) => {
      const inserted = await client.query<{ tenant_id: string; workspace_id: string }>(
        `insert into convert.tenants (workspace_id, tenant_key, host, deployment, display_name)
         values ($1, $2, 'shopify', 'shopify', 'New Writer Tenant')
         returning tenant_id::text, workspace_id::text`,
        [explicitNewWorkspaceId, `shop:shopify:shopify:${explicitNewWorkspaceId}`],
      );
      expect(inserted.rows).toEqual([
        { tenant_id: explicitNewWorkspaceId, workspace_id: explicitNewWorkspaceId },
      ]);
    });

    // 3. Legacy default-UUIDv7 writer on convert.tenants (omitting both tenant_id and workspace_id) generates one shared UUIDv7.
    const generatedTenant = await db.pool.query<{ tenant_id: string; workspace_id: string }>(
      `insert into convert.tenants (tenant_key, host, deployment, display_name)
       values ($1, 'commerce', 'test', 'Generated UUIDv7 Tenant')
       returning tenant_id::text, workspace_id::text`,
      [`commerce:test:${randomUUID()}`],
    );
    expect(generatedTenant.rows[0]?.tenant_id).toBe(generatedTenant.rows[0]?.workspace_id);
    expect(generatedTenant.rows[0]?.tenant_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );

    // 4. New writer (workspace_id only) on child tables + downstream AFTER triggers (mark_snapshot_changed + exposure rollup).
    await withTenantTransaction(db.pool, tenantA, async (client) => {
      const beforeRev = (
        await client.query<{ snapshot_revision: string }>(
          "select snapshot_revision::text from convert.tenants where workspace_id = $1",
          [tenantA],
        )
      ).rows[0]!.snapshot_revision;

      const rule = await client.query<{ tenant_id: string; workspace_id: string }>(
        `insert into convert.rulesets (workspace_id, key, name, definition_json)
         values ($1, 'new_writer_rule', 'New Writer', '{}'::jsonb)
         returning tenant_id::text, workspace_id::text`,
        [tenantA],
      );
      expect(rule.rows).toEqual([{ tenant_id: tenantA, workspace_id: tenantA }]);

      const afterRev = (
        await client.query<{ snapshot_revision: string }>(
          "select snapshot_revision::text from convert.tenants where tenant_id = $1",
          [tenantA],
        )
      ).rows[0]!.snapshot_revision;
      expect(afterRev).not.toBe(beforeRev);

      // Exposure written with workspace_id only populates tenant_id AND fires rollup trigger populating rollup.workspace_id.
      await client.query(
        `insert into convert.experiment_exposures
           (workspace_id, experiment_key, variant_key, subject_token_hash, slot, currency_code)
         values ($1, 'wave3b_exp', 'treatment', 'sub_new_writer', 'top', 'USD')`,
        [tenantA],
      );
      const rollup = await client.query<{
        tenant_id: string;
        workspace_id: string;
        exposures: string;
      }>(
        `select tenant_id::text, workspace_id::text, exposures::text
           from convert.experiment_exposures_rollup_daily
          where experiment_key = 'wave3b_exp'`,
      );
      expect(rollup.rows).toEqual([{ tenant_id: tenantA, workspace_id: tenantA, exposures: "1" }]);

      // Dual writer (matching tenant_id + workspace_id) succeeds.
      const dual = await client.query<{ tenant_id: string; workspace_id: string }>(
        `insert into convert.rulesets (tenant_id, workspace_id, key, name, definition_json)
         values ($1, $1, 'dual_writer_rule', 'Dual Writer', '{}'::jsonb)
         returning tenant_id::text, workspace_id::text`,
        [tenantA],
      );
      expect(dual.rows).toEqual([{ tenant_id: tenantA, workspace_id: tenantA }]);
    });

    // 5. Bidirectional ON CONFLICT parity on convert.order_receipts across old and new writers.
    await withTenantTransaction(db.pool, tenantA, async (client) => {
      // Old writer inserts first; new writer collides under BOTH (tenant_id, order_id) AND (workspace_id, order_id).
      const oldIns = await client.query<{ order_id: string }>(
        `insert into convert.order_receipts
           (tenant_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
         values ($1, 'ord-mixed-1', '[]'::jsonb, 4200, 'USD', now())
         on conflict (tenant_id, order_id) do nothing
         returning order_id`,
        [tenantA],
      );
      expect(oldIns.rows).toEqual([{ order_id: "ord-mixed-1" }]);

      const newDupLegacyTarget = await client.query<{ order_id: string }>(
        `insert into convert.order_receipts
           (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
         values ($1, 'ord-mixed-1', '[]'::jsonb, 4200, 'USD', now())
         on conflict (tenant_id, order_id) do nothing
         returning order_id`,
        [tenantA],
      );
      expect(newDupLegacyTarget.rows).toEqual([]);

      const newDupCanonicalTarget = await client.query<{ order_id: string }>(
        `insert into convert.order_receipts
           (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
         values ($1, 'ord-mixed-1', '[]'::jsonb, 4200, 'USD', now())
         on conflict (workspace_id, order_id) do nothing
         returning order_id`,
        [tenantA],
      );
      expect(newDupCanonicalTarget.rows).toEqual([]);

      // New writer inserts first using ON CONFLICT (tenant_id, order_id); old writer collides cleanly.
      const newIns = await client.query<{
        tenant_id: string;
        workspace_id: string;
        order_id: string;
      }>(
        `insert into convert.order_receipts
           (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
         values ($1, 'ord-mixed-2', '[]'::jsonb, 5500, 'USD', now())
         on conflict (tenant_id, order_id) do nothing
         returning tenant_id::text, workspace_id::text, order_id`,
        [tenantA],
      );
      expect(newIns.rows).toEqual([
        { tenant_id: tenantA, workspace_id: tenantA, order_id: "ord-mixed-2" },
      ]);

      const oldDup = await client.query<{ order_id: string }>(
        `insert into convert.order_receipts
           (tenant_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
         values ($1, 'ord-mixed-2', '[]'::jsonb, 5500, 'USD', now())
         on conflict (tenant_id, order_id) do nothing
         returning order_id`,
        [tenantA],
      );
      expect(oldDup.rows).toEqual([]);
    });

    // 6. Transactional slug swap on convert.landing_pages still works with deferrable parallel workspace slug constraint.
    await withTenantTransaction(db.pool, tenantA, async (client) => {
      await client.query(
        `insert into convert.landing_pages (workspace_id, key, slug, title, cms_document_ref)
         values ($1, 'lp_a', 'slug-one', 'One', 'cms://1'),
                ($1, 'lp_b', 'slug-two', 'Two', 'cms://2')`,
        [tenantA],
      );
      await client.query(
        `update convert.landing_pages set slug = 'slug-two' where workspace_id = $1 and key = 'lp_a'`,
        [tenantA],
      );
      await client.query(
        `update convert.landing_pages set slug = 'slug-one' where workspace_id = $1 and key = 'lp_b'`,
        [tenantA],
      );
    });

    // 7. Mixed GUC + mixed writer parity: canonical app.workspace_id only & legacy app.current_tenant_id only.
    for (const [guc, mode] of [
      ["app.workspace_id", "new_writer"],
      ["app.current_tenant_id", "old_writer"],
    ] as const) {
      const client = await db.pool.connect();
      try {
        await client.query("begin");
        await client.query(`set local role ${CONVERT_APP_ROLE}`);
        await client.query("select set_config($1, $2, true)", [guc, tenantA]);
        const key = `mixed_guc_${mode}`;
        const res = await client.query<{ tenant_id: string; workspace_id: string }>(
          mode === "new_writer"
            ? `insert into convert.rulesets (workspace_id, key, name, definition_json)
               values ($1, $2, 'Mixed GUC', '{}'::jsonb)
               returning tenant_id::text, workspace_id::text`
            : `insert into convert.rulesets (tenant_id, key, name, definition_json)
               values ($1, $2, 'Mixed GUC', '{}'::jsonb)
               returning tenant_id::text, workspace_id::text`,
          [tenantA, key],
        );
        expect(res.rows, `${guc}/${mode}`).toEqual([{ tenant_id: tenantA, workspace_id: tenantA }]);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    }

    // 8. Tenant B remains completely isolated from Tenant A's new-writer rows.
    await withTenantTransaction(db.pool, tenantB, async (client) => {
      const seen = await client.query(
        "select 1 from convert.order_receipts where workspace_id = $1",
        [tenantA],
      );
      expect(seen.rowCount).toBe(0);
    });
  });

  it("rejects conflicting tenant_id vs workspace_id writes with 22023 and blocks cross-tenant workspace_id updates with 42501", async () => {
    // Conflicting INSERT under convert_app -> 22023 (fired by BEFORE INSERT trigger).
    await expect(
      withTenantTransaction(db.pool, tenantA, (client) =>
        client.query(
          `insert into convert.rulesets (tenant_id, workspace_id, key, name, definition_json)
           values ($1, $2, 'conflict_rule', 'Conflict', '{}'::jsonb)`,
          [tenantA, tenantB],
        ),
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // Conflicting INSERT on convert.tenants -> 22023.
    await expect(
      db.pool.query(
        `insert into convert.tenants (tenant_id, workspace_id, tenant_key, host, deployment)
         values ($1, $2, $3, 'shopify', 'shopify')`,
        [randomUUID(), randomUUID(), `conflict:${randomUUID()}`],
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // Conflicting INSERT on convert.order_receipts -> 22023.
    await expect(
      withTenantTransaction(db.pool, tenantA, (client) =>
        client.query(
          `insert into convert.order_receipts
             (tenant_id, workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
           values ($1, $2, 'ord-conflict', '[]'::jsonb, 100, 'USD', now())`,
          [tenantA, tenantB],
        ),
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // Under convert_app, attempting to re-parent a row via workspace_id is synced to tenant_id and refused by FORCE RLS (42501).
    await withTenantTransaction(db.pool, tenantA, async (client) => {
      await client.query(
        `insert into convert.rulesets (workspace_id, key, name, definition_json)
         values ($1, 'reparent_target', 'Reparent', '{}'::jsonb)`,
        [tenantA],
      );
    });
    await expect(
      withTenantTransaction(db.pool, tenantA, (client) =>
        client.query(
          "update convert.rulesets set workspace_id = $1 where key = 'reparent_target'",
          [tenantB],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // Conflicting UPDATE changing both tenant_id and workspace_id to different values -> 22023.
    const tenantC = (
      await provisionTenant(db.pool, {
        tenantKey: `shop:shopify:shopify:wave3b-c-${randomUUID().slice(0, 8)}`,
        host: "shopify",
        deployment: "shopify",
      })
    ).tenantId;
    await expect(
      db.pool.query(
        "update convert.rulesets set tenant_id = $1, workspace_id = $2 where tenant_id = $3 and key = 'reparent_target'",
        [tenantB, tenantC, tenantA],
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // Owner single-column UPDATE on workspace_id syncs tenant_id bidirectionally, and vice versa.
    const moved = await db.pool.query<{ tenant_id: string; workspace_id: string }>(
      `update convert.rulesets set workspace_id = $1
        where tenant_id = $2 and key = 'reparent_target'
        returning tenant_id::text, workspace_id::text`,
      [tenantC, tenantA],
    );
    expect(moved.rows).toEqual([{ tenant_id: tenantC, workspace_id: tenantC }]);

    const movedBack = await db.pool.query<{ tenant_id: string; workspace_id: string }>(
      `update convert.rulesets set tenant_id = $1
        where workspace_id = $2 and key = 'reparent_target'
        returning tenant_id::text, workspace_id::text`,
      [tenantA, tenantC],
    );
    expect(movedBack.rows).toEqual([{ tenant_id: tenantA, workspace_id: tenantA }]);

    // Child table INSERT omitting both tenant_id and workspace_id fails (never fabricates a UUID).
    await expect(
      db.pool.query(
        "insert into convert.rulesets (key, name, definition_json) values ('missing_both', 'Missing', '{}'::jsonb)",
      ),
    ).rejects.toMatchObject({ code: "23502" });
  });

  it.each([
    ["tenant_id", withLegacyTenantTransaction],
    ["workspace_id", withTenantTransaction],
  ] as const)(
    "enforces granted and revoked DML under scoped convert_app using %s",
    async (column, transaction) => {
      const key = `scoped_dml_${column}`;
      const orderHash = createHash("sha256").update(key).digest("hex");
      const upsert = `insert into convert.rulesets (${column}, key, name, definition_json)
                    values ($1, $2, 'Scoped rule', '{}')
                    on conflict (${column}, key) do nothing
                    returning tenant_id::text, workspace_id::text`;
      await db.pool.query(
        `insert into convert.redacted_orders (workspace_id, order_id_hash) values ($1, $3), ($2, $3)`,
        [tenantA, tenantB, orderHash],
      );

      for (const tenantId of [tenantA, tenantB]) {
        await transaction(db.pool, tenantId, async (client) => {
          const role = await client.query(
            "select rolname, rolsuper, rolbypassrls from pg_roles where rolname = current_user",
          );
          expect(role.rows).toEqual([
            { rolname: CONVERT_APP_ROLE, rolsuper: false, rolbypassrls: false },
          ]);
          expect((await client.query(upsert, [tenantId, key])).rows).toEqual([
            { tenant_id: tenantId, workspace_id: tenantId },
          ]);
          expect((await client.query(upsert, [tenantId, key])).rows).toEqual([]);
        });
      }

      const conflictingTenant = randomUUID();
      for (const [tenantId, otherId] of [
        [tenantA, tenantB],
        [tenantB, tenantA],
      ] as const) {
        await transaction(db.pool, tenantId, async (client) => {
          const rules = await client.query(
            `select ${column}::text as id from convert.rulesets where key = $1`,
            [key],
          );
          expect(rules.rows).toEqual([{ id: tenantId }]);
          const exclusion = await client.query(
            `select ${column}::text as id from convert.redacted_orders where order_id_hash = $1`,
            [orderHash],
          );
          expect(exclusion.rows).toEqual([{ id: tenantId }]);
          expect(
            (
              await client.query(
                `update convert.rulesets set name = 'Updated rule' where ${column} = $1 and key = $2 returning name`,
                [tenantId, key],
              )
            ).rows,
          ).toEqual([{ name: "Updated rule" }]);
          expect(
            (
              await client.query(
                `update convert.rulesets set name = 'Invisible' where ${column} = $1 and key = $2`,
                [otherId, key],
              )
            ).rowCount,
          ).toBe(0);
          expect(
            (
              await client.query(`delete from convert.rulesets where ${column} = $1 and key = $2`, [
                otherId,
                key,
              ])
            ).rowCount,
          ).toBe(0);
        });

        await expect(
          transaction(db.pool, tenantId, (client) => client.query(upsert, [otherId, key])),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          transaction(db.pool, tenantId, (client) =>
            client.query(
              `update convert.rulesets set ${column} = $1 where ${column} = $2 and key = $3`,
              [otherId, tenantId, key],
            ),
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          transaction(db.pool, tenantId, (client) =>
            client.query(
              `update convert.rulesets set tenant_id = $1, workspace_id = $2 where ${column} = $3 and key = $4`,
              [otherId, conflictingTenant, tenantId, key],
            ),
          ),
        ).rejects.toMatchObject({ code: "22023" });

        for (const statement of [
          `insert into convert.redacted_orders (${column}, order_id_hash) values ($1, $2)`,
          `update convert.redacted_orders set redacted_at = now() where ${column} = $1 and order_id_hash = $2`,
          `delete from convert.redacted_orders where ${column} = $1 and order_id_hash = $2`,
        ]) {
          await expect(
            transaction(db.pool, tenantId, (client) =>
              client.query(statement, [tenantId, orderHash]),
            ),
          ).rejects.toMatchObject({
            code: "42501",
            message: "permission denied for table redacted_orders",
          });
        }
      }

      for (const tenantId of [tenantA, tenantB]) {
        const deleted = await transaction(db.pool, tenantId, (client) =>
          client.query(
            `delete from convert.rulesets where ${column} = $1 and key = $2 returning name`,
            [tenantId, key],
          ),
        );
        expect(deleted.rows).toEqual([{ name: "Updated rule" }]);
      }
    },
  );

  it("purges the expired hosted submission when two workspaces share its JTI", async () => {
    const jti = "shared-retention-jti";
    await db.pool.query(
      `insert into convert.hosted_survey_submissions
         (workspace_id, token_jti, survey_key, order_id, status, created_at)
       values ($1, $3, 'retention', 'expired-order', 'claimed', now() - interval '14 months'),
              ($2, $3, 'retention', 'recent-order', 'claimed', now() - interval '1 day')`,
      [tenantA, tenantB, jti],
    );

    const worker = await db.pool.connect();
    try {
      await worker.query("begin; set local role convert_workflow_worker");
      const first = await worker.query("select convert.purge_expired_survey_answers(1) as deleted");
      expect(first.rows).toEqual([{ deleted: 1 }]);
      const next = await worker.query("select convert.purge_expired_survey_answers(1) as deleted");
      expect(next.rows).toEqual([{ deleted: 0 }]);
      await worker.query("commit");
    } catch (error) {
      await worker.query("rollback");
      throw error;
    } finally {
      worker.release();
    }

    const read = (tenantId: string) =>
      withTenantTransaction(db.pool, tenantId, (client) =>
        client.query(
          "select order_id from convert.hosted_survey_submissions where workspace_id = $1 and token_jti = $2",
          [tenantId, jti],
        ),
      );
    expect((await read(tenantA)).rows).toEqual([]);
    expect((await read(tenantB)).rows).toEqual([{ order_id: "recent-order" }]);
  });

  it("generates one UUIDv7 only for an unscoped owner root insert", async () => {
    const generated = await db.pool.query<{
      tenant_id: string;
      workspace_id: string;
      version: number;
    }>(
      `insert into convert.tenants (tenant_key, host, deployment)
       values ('generated-root', 'shopify', 'shopify')
       returning tenant_id::text, workspace_id::text, uuid_extract_version(workspace_id) as version`,
    );
    expect(generated.rows).toEqual([
      {
        tenant_id: generated.rows[0]!.workspace_id,
        workspace_id: expect.any(String),
        version: 7,
      },
    ]);
    await expect(
      withTenantTransaction(db.pool, tenantA, (client) =>
        client.query(
          "insert into convert.tenants (tenant_key, host, deployment) values ('missing-scope-id', 'shopify', 'shopify')",
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it.each(UPGRADE_ROUTES)("preserves both workspaces across a 0022 upgrade (%s)", async (route) => {
    const adminUrl = inject("pgAdminUrl");
    const dbName = `t_w3b_${randomBytes(5).toString("hex")}`;
    const admin = new pg.Client({ connectionString: adminUrl });
    admin.on("error", () => {});
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    await admin.end();

    const url = new URL(adminUrl);
    url.pathname = `/${dbName}`;
    const pool = new TestPool({ connectionString: url.toString(), max: 2 });
    const migrationDir = mkdtempSync(join(tmpdir(), "convert-w3b-upgrade-"));

    try {
      const source = new URL("../migrations/", import.meta.url);
      const initialFiles = readdirSync(source)
        .filter((file) => file.endsWith(".sql") && file < "0023")
        .toSorted();
      const copy = (file: string) => copyFileSync(new URL(file, source), join(migrationDir, file));
      const assertLedger = async (files: readonly string[]) => {
        const ledger = await pool.query(
          "select name, checksum from public.convert_schema_migrations order by name",
        );
        expect(ledger.rows).toEqual(
          files.map((name) => ({
            name,
            checksum: createHash("sha256")
              .update(readFileSync(new URL(name, source)))
              .digest("hex"),
          })),
        );
      };
      for (const file of initialFiles) {
        copy(file);
      }
      const preRun = await migrate(pool, migrationDir);
      expect(preRun.applied).toEqual(initialFiles);
      expect(preRun.applied.at(-1)).toMatch(/^0022_/);
      await assertLedger(initialFiles);

      // Confirm workspace_id does not yet exist on convert.* prior to 0024.
      const preCols = await pool.query(
        `select 1 from information_schema.columns
          where table_schema = 'convert' and column_name = 'workspace_id'`,
      );
      expect(preCols.rowCount).toBe(0);

      const [seededA, seededB] = await seedPopulatedWorkspaces(pool);

      const readExposureRollups = async () =>
        (
          await pool.query(`
          select to_jsonb(r) - 'workspace_id' as rollup
            from convert.experiment_exposures_rollup_daily r order by tenant_id
        `)
        ).rows;
      const preExpansionRollups = await readExposureRollups();
      expect(preExpansionRollups).toHaveLength(2);
      const verifyBothClients = async (expanded: boolean, compatibleReader = true) => {
        await assertClientStage(pool, seededA, expanded, compatibleReader);
        await assertClientStage(pool, seededB, expanded, compatibleReader);
      };
      // The 0022 reader knows only the legacy GUC; V5 requires the 0023 reader.
      await verifyBothClients(false, false);
      const upgradeFiles = [HELPER_MIGRATION, EXPAND_MIGRATION];
      if (route === "staged") {
        copy(HELPER_MIGRATION);
        expect((await migrate(pool, migrationDir)).applied).toEqual([HELPER_MIGRATION]);
        await assertLedger([...initialFiles, HELPER_MIGRATION]);
        await assertConvertPolicyScope(pool, "tenant_id");
        await verifyBothClients(false);
        copy(EXPAND_MIGRATION);
        expect((await migrate(pool, migrationDir)).applied).toEqual([EXPAND_MIGRATION]);
      } else {
        upgradeFiles.forEach(copy);
        expect((await migrate(pool, migrationDir)).applied).toEqual(upgradeFiles);
      }
      await assertLedger([...initialFiles, ...upgradeFiles]);
      expect((await migrate(pool, migrationDir)).applied).toEqual([]);
      await assertConvertPolicyScope(pool, "tenant_id");
      await verifyBothClients(true);
      expect(await readExposureRollups()).toEqual(preExpansionRollups);

      // Verify ALL 27 convert.* tables have 100% exact-UUID backfill for BOTH tenants (zero re-bucketing!).
      for (const table of CONVERT_TABLES) {
        const res = await pool.query<{ tenant_id: string; workspace_id: string }>(
          `select tenant_id::text, workspace_id::text from convert.${table} order by tenant_id`,
        );
        expect(res.rows, `${table} must preserve both seeded tenants`).toHaveLength(2);
        const expectedPair = [seededA, seededB].toSorted();
        expect(
          res.rows.map((r) => r.tenant_id),
          `${table} tenant_id`,
        ).toEqual(expectedPair);
        expect(
          res.rows.map((r) => r.workspace_id),
          `${table} workspace_id`,
        ).toEqual(expectedPair);
      }

      // Verify FORCE RLS isolation under convert_app survives upgrade on every convert.* table.
      await withTenantTransaction(pool, seededA, async (client) => {
        for (const table of CONVERT_TABLES) {
          const rows = await client.query<{ workspace_id: string }>(
            `select workspace_id::text from convert.${table}`,
          );
          expect(rows.rows, `${table} under tenantA`).toEqual([{ workspace_id: seededA }]);
        }
        const wf = await client.query<{ workspace_id: string }>(
          "select workspace_id from public.workflow_runs",
        );
        expect(wf.rows).toEqual([{ workspace_id: seededA }]);
        expect((await client.query("select step_id from public.workflow_steps")).rows).toEqual([
          { step_id: "step-1" },
        ]);
        expect(
          (await client.query("select signal_name from public.workflow_signals")).rows,
        ).toEqual([{ signal_name: "go" }]);
      });

      for (const [audit, other, tenantId] of [
        ["config_audit_log", "gdpr_redaction_audit", seededB],
        ["gdpr_redaction_audit", "config_audit_log", seededA],
      ] as const) {
        await pool.query(`delete from convert.${other} where workspace_id = $1`, [tenantId]);
        await expect(
          pool.query("delete from convert.tenants where workspace_id = $1", [tenantId]),
        ).rejects.toMatchObject({
          code: "23001",
          constraint: expect.stringMatching(new RegExp(`^${audit}_(tenant|workspace)_id_fkey$`)),
        });
      }
      await pool.query("delete from convert.config_audit_log where workspace_id = $1", [seededB]);
      await pool.query("delete from convert.tenants where workspace_id = $1", [seededB]);
      for (const table of CONVERT_TABLES) {
        expect(
          (await pool.query(`select 1 from convert.${table} where workspace_id = $1`, [seededB]))
            .rows,
          table,
        ).toEqual([]);
      }
      const survivingReceipts = await pool.query(
        "select workspace_id::text, order_id from convert.order_receipts where workspace_id = $1",
        [seededA],
      );
      expect(survivingReceipts.rows).toEqual([{ workspace_id: seededA, order_id: "ord-pre-1" }]);
    } finally {
      rmSync(migrationDir, { recursive: true, force: true });
      await pool.end();
      const cleanup = new pg.Client({ connectionString: adminUrl });
      cleanup.on("error", () => {});
      await cleanup.connect();
      await cleanup.query(`drop database if exists ${dbName} with (force)`);
      await cleanup.end();
    }
  });
});
