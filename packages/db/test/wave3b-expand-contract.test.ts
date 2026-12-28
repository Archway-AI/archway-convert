// Live PostgreSQL 18 Wave 3B Phase 1 Expand-Contract verification gate:
// proves bidirectional tenant_id <-> workspace_id sync, conflict rejection (22023),
// mixed-version ON CONFLICT parity, single authoritative RLS preservation (zero OR policies),
// exact-UUID pre-0024 upgrade backfill, and untouched public.workflow_* text workspace_id.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { migrate } from "../src/migrate.ts";
import { CONVERT_APP_ROLE, provisionTenant, withTenantTransaction } from "../src/rls.ts";
import { createTestDb, TestPool, type TestDb } from "./support/db.ts";

const ALL_CONVERT_TABLES = [
  "blocks",
  "config_apply_receipts",
  "config_audit_log",
  "copurchase_edges",
  "copurchase_product_counts",
  "copurchase_variant_counts",
  "events_rollup_daily",
  "experiment_exposures",
  "experiment_exposures_rollup_daily",
  "experiments",
  "gdpr_redaction_audit",
  "host_connections",
  "hosted_survey_submissions",
  "installed_app_extensions",
  "landing_pages",
  "order_receipts",
  "post_purchase_changeset_ledger",
  "post_purchase_funnel_state",
  "promo_placements",
  "quizzes",
  "redacted_orders",
  "rulesets",
  "survey_impressions",
  "survey_questions",
  "survey_responses",
  "tenant_order_counters",
  "tenants",
] as const;

const RESTRICT_FK_TABLES = new Set(["config_audit_log", "gdpr_redaction_audit"]);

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

describe("PG18 Wave 3B Phase 1 Expand-Contract (tenant_id <-> workspace_id)", () => {
  let db: TestDb;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    db = await createTestDb();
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
    expect(workspaceCols.map((r) => r.tbl)).toEqual([...ALL_CONVERT_TABLES]);
    expect(tenantCols.map((r) => r.tbl)).toEqual([...ALL_CONVERT_TABLES]);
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
    expect(triggers.rows.map((r) => r.tbl)).toEqual([...ALL_CONVERT_TABLES]);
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
    expect(checks.rows.map((r) => r.tbl)).toEqual([...ALL_CONVERT_TABLES]);
    for (const chk of checks.rows) {
      expect(chk.validated, chk.tbl).toBe(true);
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
    const expectedChildren = ALL_CONVERT_TABLES.filter((t) => t !== "tenants");
    expect(fks.rows.map((r) => r.tbl)).toEqual(expectedChildren);
    for (const fk of fks.rows) {
      expect(fk.validated, fk.tbl).toBe(true);
      // 'r' = RESTRICT, 'c' = CASCADE
      const expectedAction = RESTRICT_FK_TABLES.has(fk.tbl) ? "r" : "c";
      expect(fk.confdeltype, fk.tbl).toBe(expectedAction);
    }

    // 6. All 30 parallel Phase-2-ready workspace_id indexes exist and are valid.
    const idx = await db.pool.query<{ indexname: string; valid: boolean }>(
      `
      select ci.relname as indexname, i.indisvalid as valid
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
    expect(idx.rows.every((r) => r.valid)).toBe(true);

    // 7. Single authoritative RLS predicate preserved (ZERO permissive OR policies) on all 30 tables.
    const policies = await db.pool.query<{
      tbl: string;
      polname: string;
      qual: string | null;
      chk: string | null;
    }>(`
      select n.nspname || '.' || c.relname as tbl,
             p.polname,
             pg_get_expr(p.polqual, p.polrelid) as qual,
             pg_get_expr(p.polwithcheck, p.polrelid) as chk
        from pg_policy p
        join pg_class c on c.oid = p.polrelid
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in ('convert', 'public')
         and p.polname <> 'workflow_worker_queue'
       order by 1, 2
    `);
    expect(policies.rows).toHaveLength(30);
    for (const pol of policies.rows) {
      expect(pol.qual, pol.tbl).not.toMatch(/\bOR\b/i);
      expect(pol.chk, pol.tbl).not.toMatch(/\bOR\b/i);
      if (pol.tbl.startsWith("convert.")) {
        expect(pol.qual, pol.tbl).toMatch(
          /^\(tenant_id = \( SELECT (?:public\.)?archway_tenant_id\(\) AS archway_tenant_id\)\)$/,
        );
        expect(pol.chk, pol.tbl).toMatch(
          /^\(tenant_id = \( SELECT (?:public\.)?archway_tenant_id\(\) AS archway_tenant_id\)\)$/,
        );
      }
    }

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

  it("upgrades a pre-0024 populated database through 0024 with 100% exact-UUID backfill, preserved FORCE RLS, and FK cascade/restrict behavior", async () => {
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
    const pre0024Dir = mkdtempSync(join(tmpdir(), "convert-pre-0024-"));

    try {
      const source = new URL("../migrations/", import.meta.url);
      for (const file of readdirSync(source)) {
        if (file.endsWith(".sql") && file !== "schema.sql" && file < "0024") {
          copyFileSync(new URL(file, source), join(pre0024Dir, file));
        }
      }
      const preRun = await migrate(pool, pre0024Dir);
      expect(preRun.applied.at(-1)).toBe("0023_rls_tenant_helper_and_comments.sql");

      // Confirm workspace_id does not yet exist on convert.* prior to 0024.
      const preCols = await pool.query(
        `select 1 from information_schema.columns
          where table_schema = 'convert' and column_name = 'workspace_id'`,
      );
      expect(preCols.rowCount).toBe(0);

      // Seed two populated pre-0024 tenants across all 27 convert.* tables + public.workflow_*.
      const seededA = await provisionTenant(pool, {
        tenantKey: "shop:shopify:shopify:pre0024-a",
        host: "shopify",
        deployment: "shopify",
        shopId: "pre0024-a",
        displayName: "Pre-0024 Alpha",
      });
      const seededB = await provisionTenant(pool, {
        tenantKey: "shop:shopify:shopify:pre0024-b",
        host: "shopify",
        deployment: "shopify",
        shopId: "pre0024-b",
        displayName: "Pre-0024 Beta",
      });

      const orderHashA = createHash("sha256").update("redacted-order-a").digest("hex");
      const planHash = `sha256:${"a".repeat(64)}`;
      const reqHash = "b".repeat(64);
      const manifestHash = "c".repeat(64);

      for (const [label, tid] of [
        ["a", seededA.tenantId],
        ["b", seededB.tenantId],
      ] as const) {
        await withTenantTransaction(pool, tid, async (client) => {
          await client.query(
            `insert into convert.host_connections
               (tenant_id, host, deployment, shop_domain, api_version, status)
             values ($1, 'shopify', 'shopify', $2, '2026-10', 'active')`,
            [tid, `pre0024-${label}.myshopify.com`],
          );
          await client.query(
            `insert into convert.rulesets (tenant_id, key, name, definition_json)
             values ($1, 'rs1', 'RS 1', '{}'::jsonb)`,
            [tid],
          );
          await client.query(
            `insert into convert.blocks (tenant_id, key, surface, slot, block_type, config_json)
             values ($1, 'blk1', 'thank_you', 'thank_you_after_details', 'upsell_offer', '{}'::jsonb)`,
            [tid],
          );
          const exp = await client.query<{ experiment_id: string }>(
            `insert into convert.experiments (tenant_id, key, name, surface, slot, status, variants_json)
             values ($1, 'exp1', 'Exp 1', 'thank_you', 'thank_you_after_details', 'running', '[]'::jsonb)
             returning experiment_id`,
            [tid],
          );
          await client.query(
            `insert into convert.experiment_exposures
               (tenant_id, experiment_id, experiment_key, variant_key, subject_token_hash, slot, currency_code, converted_at, attributed_revenue_cents)
             values ($1, $2, 'exp1', 'v1', $3, 'thank_you_after_details', 'USD', now(), 2500)`,
            [tid, exp.rows[0]!.experiment_id, `subj-${label}`],
          );
          await client.query(
            `insert into convert.events_rollup_daily
               (tenant_id, rollup_date, surface, slot, currency_code, impressions)
             values ($1, current_date, 'thank_you', 'thank_you_after_details', 'USD', 10)`,
            [tid],
          );
          await client.query(
            `insert into convert.landing_pages (tenant_id, key, slug, title, cms_document_ref)
             values ($1, 'lp1', $2, 'LP 1', 'cms://lp1')`,
            [tid, `lp-${label}`],
          );
          const sq = await client.query<{ survey_id: string }>(
            `insert into convert.survey_questions (tenant_id, key, prompt, options_json)
             values ($1, 'sq1', 'How?', '[]'::jsonb) returning survey_id`,
            [tid],
          );
          await client.query(
            `insert into convert.survey_impressions (tenant_id, survey_id, survey_key, order_id)
             values ($1, $2, 'sq1', 'ord-1')`,
            [tid, sq.rows[0]!.survey_id],
          );
          await client.query(
            `insert into convert.survey_responses (tenant_id, survey_id, survey_key, order_id, selected_option_key)
             values ($1, $2, 'sq1', 'ord-1', 'opt1')`,
            [tid, sq.rows[0]!.survey_id],
          );
          await client.query(
            `insert into convert.hosted_survey_submissions (tenant_id, token_jti, survey_key, status)
             values ($1, 'jti-1', 'sq1', 'claimed')`,
            [tid],
          );
          await client.query(
            `insert into convert.copurchase_edges (tenant_id, source_product_id, target_product_id, target_variant_id)
             values ($1, 'p1', 'p2', 'v2')`,
            [tid],
          );
          await client.query(
            `insert into convert.copurchase_product_counts (tenant_id, product_id, order_count)
             values ($1, 'p1', 1)`,
            [tid],
          );
          await client.query(
            `insert into convert.copurchase_variant_counts (tenant_id, variant_id, order_count)
             values ($1, 'v2', 1)`,
            [tid],
          );
          await client.query(
            `insert into convert.order_receipts
               (tenant_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
             values ($1, 'ord-pre-1', '[]'::jsonb, 2500, 'USD', now())`,
            [tid],
          );
          await client.query(
            `insert into convert.tenant_order_counters (tenant_id, order_count)
             values ($1, 1)`,
            [tid],
          );
          await client.query(
            `insert into convert.config_audit_log
               (tenant_id, from_version, to_version, profile_digest, actor, summary_json)
             values ($1, 0, 1, 'sha256:pre', 'seed', '{}'::jsonb)`,
            [tid],
          );
          await client.query(
            `insert into convert.config_apply_receipts
               (tenant_id, idempotency_key, request_hash, plan_hash, before_revision, after_revision, actor, receipt_json)
             values ($1, 'idem-1', $2, $3, 'cfg_0000000000000000', 'cfg_0000000000000001', 'seed', '{}'::jsonb)`,
            [tid, reqHash, planHash],
          );
          await client.query(
            `insert into convert.post_purchase_funnel_state
               (tenant_id, reference_id, funnel_key, current_step_key, step_started_at)
             values ($1, 'ref-1', 'f1', 's1', now())`,
            [tid],
          );
          await client.query(
            `insert into convert.post_purchase_changeset_ledger
               (tenant_id, reference_id, funnel_key, step_key)
             values ($1, 'ref-1', 'f1', 's1')`,
            [tid],
          );
          await client.query(
            `insert into convert.promo_placements (tenant_id, key, kind, config_json)
             values ($1, 'promo1', 'promo_bar', '{}'::jsonb)`,
            [tid],
          );
          await client.query(
            `insert into convert.quizzes (tenant_id, key, definition_json)
             values ($1, 'quiz1', '{}'::jsonb)`,
            [tid],
          );
          await client.query(
            `insert into convert.installed_app_extensions
               (tenant_id, app_slug, version, manifest_sha256, plan_hash, installed_by)
             values ($1, 'ext_one', '1.0.0', $2, $3, 'seed')`,
            [tid, manifestHash, reqHash],
          );
        });
        // Seed owner-only tables + workflow table pre-0024.
        await pool.query(
          "insert into convert.gdpr_redaction_audit (tenant_id, deleted_receipt_count) values ($1, 0)",
          [tid],
        );
        await pool.query(
          "insert into convert.redacted_orders (tenant_id, order_id_hash) values ($1, $2)",
          [tid, orderHashA],
        );
        const runId = randomUUID();
        await pool.query(
          `insert into public.workflow_runs (run_id, workspace_id, workflow_name, idempotency_key, status)
           values ($1, $2, 'pre0024_wf', $3, 'queued')`,
          [runId, tid, `wf-${label}`],
        );
      }

      // Apply the workspace expansion and subsequent migrations in order.
      const upgradeRun = await migrate(pool);
      expect(upgradeRun.applied).toEqual([
        "0024_expand_workspace_id.sql",
        "0025_redaction_exposure_lock_order.sql",
      ]);
      expect((await migrate(pool)).applied).toEqual([]);

      // Verify ALL 27 convert.* tables have 100% exact-UUID backfill for BOTH tenants (zero re-bucketing!).
      for (const table of ALL_CONVERT_TABLES) {
        const res = await pool.query<{ tenant_id: string; workspace_id: string }>(
          `select tenant_id::text, workspace_id::text from convert.${table} order by tenant_id`,
        );
        expect(res.rows, `${table} must preserve both seeded tenants`).toHaveLength(2);
        const expectedPair = [seededA.tenantId, seededB.tenantId].toSorted();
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
      await withTenantTransaction(pool, seededA.tenantId, async (client) => {
        for (const table of ALL_CONVERT_TABLES) {
          const rows = await client.query<{ workspace_id: string }>(
            `select workspace_id::text from convert.${table}`,
          );
          expect(rows.rows, `${table} under tenantA`).toEqual([{ workspace_id: seededA.tenantId }]);
        }
        const wf = await client.query<{ workspace_id: string }>(
          "select workspace_id from public.workflow_runs",
        );
        expect(wf.rows).toEqual([{ workspace_id: seededA.tenantId }]);
      });

      // Verify ON DELETE RESTRICT (23001) holds with audit rows, and ON DELETE CASCADE works cleanly once audit rows are cleared.
      await expect(
        pool.query("delete from convert.tenants where workspace_id = $1", [seededB.tenantId]),
      ).rejects.toMatchObject({ code: "23001" });

      await pool.query("delete from convert.config_audit_log where workspace_id = $1", [
        seededB.tenantId,
      ]);
      await pool.query("delete from convert.gdpr_redaction_audit where workspace_id = $1", [
        seededB.tenantId,
      ]);
      await pool.query("delete from convert.tenants where workspace_id = $1", [seededB.tenantId]);
      const remaining = await pool.query<{ tenant_id: string }>(
        "select tenant_id::text from convert.order_receipts",
      );
      expect(remaining.rows).toEqual([{ tenant_id: seededA.tenantId }]);
    } finally {
      rmSync(pre0024Dir, { recursive: true, force: true });
      await pool.end();
      const cleanup = new pg.Client({ connectionString: adminUrl });
      cleanup.on("error", () => {});
      await cleanup.connect();
      await cleanup.query(`drop database if exists ${dbName} with (force)`);
      await cleanup.end();
    }
  });
});
