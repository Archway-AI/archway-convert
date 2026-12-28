import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { migrate, provisionTenant, withTenantTransaction } from "../src/index.ts";
import { createTestDb, TestPool, type TestDb } from "./support/db.ts";
import { seedLegacyTenant, withLegacyTenantTransaction } from "./support/legacy-tenant.ts";
import { migrationPrefix } from "./support/migration-prefix.ts";

describe("PG18 migration 0007 (currency fidelity and survey follow-up delivery)", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.drop();
  });

  it("adds the columns, keeps FORCE RLS, and leaves convert_app least-privilege", async () => {
    const applied = await db.pool.query<{ name: string }>(
      "select name from public.convert_schema_migrations where name like '0007%'",
    );
    expect(applied.rows).toHaveLength(1);

    const columns = await db.pool.query<{ table_name: string; column_name: string }>(
      `select table_name, column_name from information_schema.columns
       where table_schema = 'convert' and column_name in (
         'attributed_currency_code', 'monetary_unit_verified', 'follow_up_metafield_claimed_at',
         'follow_up_metafield_attempts', 'follow_up_metafield_written_at')
       order by table_name, column_name`,
    );
    expect(columns.rows).toEqual([
      { table_name: "experiment_exposures", column_name: "attributed_currency_code" },
      { table_name: "experiment_exposures", column_name: "monetary_unit_verified" },
      { table_name: "survey_responses", column_name: "follow_up_metafield_attempts" },
      { table_name: "survey_responses", column_name: "follow_up_metafield_claimed_at" },
      { table_name: "survey_responses", column_name: "follow_up_metafield_written_at" },
    ]);

    const rls = await db.pool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `select relname, relrowsecurity, relforcerowsecurity from pg_class
       where relnamespace = 'convert'::regnamespace and relname in ('experiment_exposures', 'survey_responses')`,
    );
    expect(rls.rows).toHaveLength(2);
    for (const row of rls.rows) {
      expect(row.relrowsecurity && row.relforcerowsecurity, row.relname).toBe(true);
    }

    for (const table of ["experiment_exposures", "survey_responses"]) {
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
        const granted = await db.pool.query<{ ok: boolean }>(
          "select has_table_privilege('convert_app', $1, $2) as ok",
          [`convert.${table}`, privilege],
        );
        expect(granted.rows, `${table} ${privilege}`).toEqual([{ ok: true }]);
      }
      const ddl = await db.pool.query<{ ok: boolean }>(
        "select has_table_privilege('convert_app', $1, 'TRUNCATE') as ok",
        [`convert.${table}`],
      );
      expect(ddl.rows, `${table} TRUNCATE`).toEqual([{ ok: false }]);
    }
  });

  it("rejects a negative follow-up attempt count", async () => {
    const { tenantId } = await provisionTenant(db.pool, {
      tenantKey: "shop:shopify:shopify:7001",
      host: "shopify",
      deployment: "shopify",
      shopId: "7001",
    });
    await expect(
      withTenantTransaction(db.pool, tenantId, (client) =>
        client.query(
          `insert into convert.survey_responses
             (workspace_id, survey_key, order_id, selected_option_key, follow_up_metafield_attempts)
           values ($1, 's', 'o', 'a', -1)`,
          [tenantId],
        ),
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("marks historical conversions with an unknown or non-2-decimal currency as unverified", async () => {
    const historical = await createTestDb(2, "empty");
    const prefix = migrationPrefix(7);
    try {
      await migrate(historical.pool, prefix.directory);
      const { tenantId } = await seedLegacyTenant(historical.pool, {
        tenantKey: "shop:shopify:shopify:7002",
        host: "shopify",
        deployment: "shopify",
        shopId: "7002",
      });
      const migration = readFileSync(
        new URL("../migrations/0007_hardening_b_currency_and_surveys.sql", import.meta.url),
        "utf8",
      );
      const updates = (migration.match(/^UPDATE[\s\S]*?;/gm) ?? []).filter((statement) =>
        statement.startsWith("UPDATE convert.experiment_exposures"),
      );
      expect(updates).toHaveLength(2);

      // [subject, order, exposure currency, receipt currency (none = no receipt), converted]
      const seeds: [string, string, string | null, string | null, boolean][] = [
        ["jpy-receipt", "o1", "USD", "JPY", true],
        ["usd-receipt", "o2", "JPY", "USD", true],
        ["unknown", "o3", null, null, true],
        ["kwd-exposure", "o4", "KWD", null, true],
        ["usd-exposure", "o5", "USD", null, true],
        ["unconverted", "o6", "JPY", null, false],
      ];
      await withLegacyTenantTransaction(historical.pool, tenantId, async (client) => {
        for (const [subject, order, exposure, receipt, converted] of seeds) {
          if (receipt !== null) {
            await client.query(
              `insert into convert.order_receipts (tenant_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
               values ($1, $2, '[]', 100, $3, now())`,
              [tenantId, order, receipt],
            );
          }
          await client.query(
            `insert into convert.experiment_exposures
               (tenant_id, experiment_key, variant_key, subject_token_hash, slot, currency_code, order_id,
                converted_at, attributed_revenue_cents)
             values ($1, 'e', 'v', $2, 's', $3, $4, case when $5::boolean then now() end,
                     case when $5::boolean then 100 end)`,
            [tenantId, subject, exposure, order, converted],
          );
        }
        for (const statement of updates) await client.query(statement);
      });
      const rows = await withLegacyTenantTransaction(historical.pool, tenantId, (client) =>
        client.query<{
          subject_token_hash: string;
          attributed_currency_code: string | null;
          ok: boolean;
        }>(
          `select subject_token_hash, attributed_currency_code, monetary_unit_verified as ok
           from convert.experiment_exposures order by subject_token_hash`,
        ),
      );
      expect(rows.rows).toEqual([
        { subject_token_hash: "jpy-receipt", attributed_currency_code: "JPY", ok: false },
        { subject_token_hash: "kwd-exposure", attributed_currency_code: null, ok: false },
        { subject_token_hash: "unconverted", attributed_currency_code: null, ok: true },
        { subject_token_hash: "unknown", attributed_currency_code: null, ok: false },
        { subject_token_hash: "usd-exposure", attributed_currency_code: null, ok: true },
        { subject_token_hash: "usd-receipt", attributed_currency_code: "USD", ok: true },
      ]);
    } finally {
      prefix.clean();
      await historical.drop();
    }
  });
  it("upgrades a 0006 database through the real runner, rescaling legacy JPY rollups", async () => {
    const adminUrl = inject("pgAdminUrl");
    const name = `t_upg_${Math.random().toString(16).slice(2, 10)}`;
    const admin = new pg.Client({ connectionString: adminUrl });
    // A lost connection still rejects the next admin query; this only stops a close race from being unhandled.
    admin.on("error", () => {});
    await admin.connect();
    await admin.query(`create database ${name}`);
    await admin.end();
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    const pool = new TestPool({ connectionString: url.toString(), max: 2 });
    const legacyDir = mkdtempSync(join(tmpdir(), "convert-mig-0006-"));
    const cutover = migrationPrefix(26);
    try {
      const source = new URL("../migrations/", import.meta.url);
      for (const file of readdirSync(source).filter((f) => f < "0007")) {
        copyFileSync(new URL(file, source), join(legacyDir, file));
      }
      const first = await migrate(pool, legacyDir);
      expect(first.applied.at(-1)?.startsWith("0006")).toBe(true);

      const { tenantId } = await seedLegacyTenant(pool, {
        tenantKey: "shop:shopify:shopify:7100",
        host: "shopify",
        deployment: "shopify",
        shopId: "7100",
      });
      await withLegacyTenantTransaction(pool, tenantId, async (client) => {
        await client.query(
          `insert into convert.order_receipts (tenant_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
           values ($1, 'o1', '[]', 10000, 'JPY', now())`,
          [tenantId],
        );
        await client.query(
          `insert into convert.experiment_exposures
             (tenant_id, experiment_key, variant_key, subject_token_hash, slot, currency_code, order_id,
              converted_at, attributed_revenue_cents)
           values ($1, 'e', 'v', 'sub', 's', 'JPY', 'o1', now(), 10000)`,
          [tenantId],
        );
        await client.query(
          `insert into convert.events_rollup_daily
             (tenant_id, rollup_date, surface, slot, experiment_key, variant_key, currency_code,
              attributed_revenue_cents, incremental_revenue_cents)
           values ($1, current_date, 'checkout', 's', 'e', 'v', 'JPY', 10000, 10000),
                  ($1, current_date, 'checkout', 's', 'e', 'v', 'USD', 10000, 10000)`,
          [tenantId],
        );
      });

      expect((await migrate(pool, cutover.directory)).applied).toEqual(cutover.files.slice(6));
      await pool.query(
        "create unique index concurrently tenants_workspace_id_pkey_idx on convert.tenants (workspace_id)",
      );
      expect((await migrate(pool)).applied).toEqual([
        "0027_contract_drop_tenant_id.sql",
        "0028_retire_legacy_guc_reader.sql",
      ]);

      await withTenantTransaction(pool, tenantId, async (client) => {
        const exposure = await client.query(
          `select attributed_currency_code, monetary_unit_verified from convert.experiment_exposures`,
        );
        expect(exposure.rows).toEqual([
          { attributed_currency_code: "JPY", monetary_unit_verified: false },
        ]);
        const rollup = await client.query(
          `select currency_code, attributed_revenue_cents::text as attributed,
                  incremental_revenue_cents::text as incremental
           from convert.events_rollup_daily order by currency_code`,
        );
        expect(rollup.rows).toEqual([
          { currency_code: "JPY", attributed: "100", incremental: "100" },
          { currency_code: "USD", attributed: "10000", incremental: "10000" },
        ]);
      });
    } finally {
      rmSync(legacyDir, { recursive: true, force: true });
      cutover.clean();
      await pool.end();
      const cleanup = new pg.Client({ connectionString: adminUrl });
      // A lost connection still rejects the next admin query; this only stops a close race from being unhandled.
      cleanup.on("error", () => {});
      await cleanup.connect();
      await cleanup.query(`drop database if exists ${name} with (force)`);
      await cleanup.end();
    }
  });
});
