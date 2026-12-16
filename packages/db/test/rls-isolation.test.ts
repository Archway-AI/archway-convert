import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONVERT_APP_ROLE, isPgError, provisionTenant, withTenantTransaction } from "../src/rls.ts";
import { createTestDb, type TestDb } from "./support/db.ts";

interface SeedIds {
  tenantId: string;
  experimentId: string;
  surveyId: string;
}

async function seedTenantData(db: TestDb, label: string, shopId: string): Promise<SeedIds> {
  const provisioned = await provisionTenant(db.pool, {
    tenantKey: `shop:shopify:shopify:${shopId}`,
    host: "shopify",
    deployment: "shopify",
    shopId,
    displayName: `Merchant ${label}`,
  });
  const tenantId = provisioned.tenantId;

  return withTenantTransaction(db.pool, tenantId, async (client) => {
    await client.query(
      `insert into convert.host_connections
        (tenant_id, host, deployment, shop_domain, api_version, scopes, secret_slot_ref, status)
       values ($1, 'shopify', 'shopify', $2, '2026-10', array['read_products'], $3, 'active')`,
      [tenantId, `${label}.example.myshopify.com`, `secret_slot_${label}`],
    );

    await client.query(
      `insert into convert.rulesets
        (tenant_id, key, name, version, enabled, definition_json)
       values ($1, 'default_upsell', $2, 1, true, $3::jsonb)`,
      [tenantId, `Upsell ${label}`, JSON.stringify({ id: "default_upsell", rules: [] })],
    );

    await client.query(
      `insert into convert.blocks
        (tenant_id, key, surface, slot, block_type, ruleset_key, display_order, enabled, config_json)
       values ($1, 'ty_upsell', 'thank_you', 'thank_you_after_details', 'upsell_offer', 'default_upsell', 1, true, $2::jsonb)`,
      [tenantId, JSON.stringify({ heading: `Offer ${label}` })],
    );

    const expRes = await client.query<{ experiment_id: string }>(
      `insert into convert.experiments
        (tenant_id, key, name, surface, slot, status, variants_json)
       values ($1, 'ty_exp', $2, 'thank_you', 'thank_you_after_details', 'running', $3::jsonb)
       returning experiment_id`,
      [
        tenantId,
        `Exp ${label}`,
        JSON.stringify([
          { variantKey: "control", weight: 50, isHoldout: true },
          { variantKey: "treatment", weight: 50, isHoldout: false },
        ]),
      ],
    );
    const experimentId = expRes.rows[0]!.experiment_id;

    await client.query(
      `insert into convert.experiment_exposures
        (tenant_id, experiment_id, experiment_key, variant_key, is_holdout, subject_token_hash, slot, currency_code, subtotal_cents)
       values ($1, $2, 'ty_exp', 'treatment', false, $3, 'thank_you_after_details', 'USD', 5999)`,
      [tenantId, experimentId, `hash_${label}_1`],
    );

    await client.query(
      `insert into convert.events_rollup_daily
        (tenant_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code, impressions, interactions, accepts, orders_count, attributed_revenue_cents, incremental_revenue_cents)
       values ($1, '2026-12-16', 'thank_you', 'thank_you_after_details', 'ty_upsell', 'ty_exp', 'treatment', 'USD', 100, 20, 10, 8, 48000, 12000)`,
      [tenantId],
    );

    await client.query(
      `insert into convert.landing_pages
        (tenant_id, key, slug, title, cms_document_ref, ruleset_key, experiment_key, offer_bindings_json, targeting_json, enabled)
       values ($1, 'lp_holiday', $2, $3, $4, 'default_upsell', 'ty_exp', '[]'::jsonb, '{}'::jsonb, true)`,
      [tenantId, `holiday-${label}`, `Holiday ${label}`, `cms://pages/holiday-${label}`],
    );

    const surveyRes = await client.query<{ survey_id: string }>(
      `insert into convert.survey_questions
        (tenant_id, key, slot, prompt, options_json)
       values ($1, 'hdyhau', 'thank_you_after_details', 'How did you hear about us?', $2::jsonb)
       returning survey_id`,
      [tenantId, JSON.stringify([{ key: "tiktok", label: "TikTok" }])],
    );
    const surveyId = surveyRes.rows[0]!.survey_id;

    await client.query(
      `insert into convert.survey_responses
        (tenant_id, survey_id, survey_key, order_id, selected_option_key)
       values ($1, $2, 'hdyhau', $3, 'tiktok')`,
      [tenantId, surveyId, `order_${label}_1`],
    );

    await client.query(
      `insert into convert.copurchase_edges
        (tenant_id, source_product_id, target_product_id, target_variant_id, cooccurrence_count, support, confidence, lift)
       values ($1, $2, $3, $4, 42, 0.12, 0.34, 2.5)`,
      [tenantId, `prod_a_${label}`, `prod_b_${label}`, `var_b_${label}`],
    );

    await client.query(
      `insert into convert.config_audit_log
        (tenant_id, from_version, to_version, profile_digest, actor, summary_json)
       values ($1, 0, 1, $2, 'test-suite', '{"added":1,"updated":0,"removed":0}'::jsonb)`,
      [tenantId, `digest_${label}`],
    );

    return { tenantId, experimentId, surveyId };
  });
}

const TENANT_TABLES = [
  "tenants",
  "host_connections",
  "rulesets",
  "blocks",
  "experiments",
  "experiment_exposures",
  "events_rollup_daily",
  "landing_pages",
  "survey_questions",
  "survey_responses",
  "copurchase_edges",
  "config_audit_log",
] as const;

describe("PG18 FORCE ROW LEVEL SECURITY tenant isolation", () => {
  let db: TestDb;
  let tenantA: SeedIds;
  let tenantB: SeedIds;

  beforeAll(async () => {
    db = await createTestDb(1);
    tenantA = await seedTenantData(db, "alpha", "100001");
    tenantB = await seedTenantData(db, "beta", "200002");
  });

  afterAll(async () => {
    await db.drop();
  });

  it("fails closed when app.current_tenant_id is unset under convert_app", async () => {
    const client = await db.pool.connect();
    try {
      await client.query("begin");
      await client.query(`set local role ${CONVERT_APP_ROLE}`);
      for (const table of TENANT_TABLES) {
        const res = await client.query<{ count: string }>(
          `select count(*)::text as count from convert.${table}`,
        );
        expect(Number(res.rows[0]?.count), `unset tenant should see 0 rows in ${table}`).toBe(0);
      }

      let caught: unknown;
      try {
        await client.query(
          `insert into convert.rulesets (tenant_id, key, name, definition_json)
           values ($1, 'sneaky', 'Sneaky', '{}'::jsonb)`,
          [tenantA.tenantId],
        );
      } catch (error) {
        caught = error;
      }
      expect(isPgError(caught, "42501")).toBe(true);
      await client.query("rollback");
    } finally {
      client.release();
    }
  });

  it("isolates reads across all 12 convert.* tables between Tenant A and Tenant B", async () => {
    await withTenantTransaction(db.pool, tenantA.tenantId, async (client) => {
      for (const table of TENANT_TABLES) {
        const res = await client.query<{ tenant_id: string }>(
          `select tenant_id::text from convert.${table}`,
        );
        expect(res.rows.length, `Tenant A must see its own row in ${table}`).toBe(1);
        expect(res.rows[0]?.tenant_id).toBe(tenantA.tenantId);
      }
    });

    await withTenantTransaction(db.pool, tenantB.tenantId, async (client) => {
      for (const table of TENANT_TABLES) {
        const res = await client.query<{ tenant_id: string }>(
          `select tenant_id::text from convert.${table}`,
        );
        expect(res.rows.length, `Tenant B must see its own row in ${table}`).toBe(1);
        expect(res.rows[0]?.tenant_id).toBe(tenantB.tenantId);
      }
    });
  });

  it("blocks cross-tenant INSERT, UPDATE, and DELETE attempts", async () => {
    await withTenantTransaction(db.pool, tenantA.tenantId, async (client) => {
      const updateRes = await client.query(
        `update convert.rulesets set name = 'Hijacked' where tenant_id = $1`,
        [tenantB.tenantId],
      );
      expect(updateRes.rowCount).toBe(0);

      const deleteRes = await client.query(`delete from convert.rulesets where tenant_id = $1`, [
        tenantB.tenantId,
      ]);
      expect(deleteRes.rowCount).toBe(0);

      let insertErr: unknown;
      try {
        await client.query(
          `insert into convert.rulesets (tenant_id, key, name, definition_json)
           values ($1, 'cross_tenant', 'Cross Tenant', '{}'::jsonb)`,
          [tenantB.tenantId],
        );
      } catch (error) {
        insertErr = error;
      }
      expect(isPgError(insertErr, "42501")).toBe(true);
    });

    // Confirm Tenant B data is completely untouched.
    await withTenantTransaction(db.pool, tenantB.tenantId, async (client) => {
      const res = await client.query<{ name: string }>(
        `select name from convert.rulesets where key = 'default_upsell'`,
      );
      expect(res.rows[0]?.name).toBe("Upsell beta");
    });
  });

  it("does not leak SET LOCAL tenant context across reused pooled connections", async () => {
    // Pool has max: 1, guaranteeing physical connection reuse.
    await withTenantTransaction(db.pool, tenantA.tenantId, async (client) => {
      const res = await client.query<{ display_name: string }>(
        "select display_name from convert.tenants",
      );
      expect(res.rows[0]?.display_name).toBe("Merchant alpha");
    });

    const client = await db.pool.connect();
    try {
      await client.query("begin");
      await client.query(`set local role ${CONVERT_APP_ROLE}`);
      const res = await client.query<{ count: string }>(
        "select count(*)::text as count from convert.tenants",
      );
      expect(Number(res.rows[0]?.count)).toBe(0);
      await client.query("rollback");
    } finally {
      client.release();
    }
  });

  it("rejects malformed non-UUID tenant identifiers before executing SQL", async () => {
    await expect(
      withTenantTransaction(db.pool, "not-a-uuid'; drop table convert.tenants;--", async () => {
        return "unreachable";
      }),
    ).rejects.toThrow(/invalid tenant id/i);
  });

  it("blocks cross-tenant FK references via composite FKs and preserves historical rows on config delete", async () => {
    // Tenant A cannot reference Tenant B's experiment_id or survey_id (prevents cross-tenant FK oracle/cascade).
    await withTenantTransaction(db.pool, tenantA.tenantId, async (client) => {
      let expFkErr: unknown;
      try {
        await client.query(
          `insert into convert.experiment_exposures
            (tenant_id, experiment_id, experiment_key, variant_key, is_holdout, subject_token_hash, slot)
           values ($1, $2, 'forged_exp', 'treatment', false, 'hash_forged_1', 'thank_you_after_details')`,
          [tenantA.tenantId, tenantB.experimentId],
        );
      } catch (error) {
        expFkErr = error;
      }
      expect(isPgError(expFkErr, "23503")).toBe(true);
    });

    await withTenantTransaction(db.pool, tenantA.tenantId, async (client) => {
      let surveyFkErr: unknown;
      try {
        await client.query(
          `insert into convert.survey_responses
            (tenant_id, survey_id, survey_key, order_id, selected_option_key)
           values ($1, $2, 'forged_survey', 'ord_forged_1', 'tiktok')`,
          [tenantA.tenantId, tenantB.surveyId],
        );
      } catch (error) {
        surveyFkErr = error;
      }
      expect(isPgError(surveyFkErr, "23503")).toBe(true);
    });

    // Deleting a survey or experiment sets the FK nullable column to NULL while preserving historical analytics rows.
    await withTenantTransaction(db.pool, tenantA.tenantId, async (client) => {
      await client.query(`delete from convert.experiments where experiment_id = $1`, [
        tenantA.experimentId,
      ]);
      await client.query(`delete from convert.survey_questions where survey_id = $1`, [
        tenantA.surveyId,
      ]);

      const expRows = await client.query<{ experiment_id: string | null; experiment_key: string }>(
        `select experiment_id::text, experiment_key from convert.experiment_exposures`,
      );
      expect(expRows.rows).toEqual([{ experiment_id: null, experiment_key: "ty_exp" }]);

      const surveyRows = await client.query<{ survey_id: string | null; order_id: string }>(
        `select survey_id::text, order_id from convert.survey_responses`,
      );
      expect(surveyRows.rows).toEqual([{ survey_id: null, order_id: "order_alpha_1" }]);
    });
  });

  it("enforces append-only config_audit_log for convert_app and refuses switchRole=false on superuser pools", async () => {
    await withTenantTransaction(db.pool, tenantB.tenantId, async (client) => {
      let updateErr: unknown;
      try {
        await client.query(`update convert.config_audit_log set actor = 'tampered'`);
      } catch (error) {
        updateErr = error;
      }
      expect(isPgError(updateErr, "42501")).toBe(true);
    });

    await withTenantTransaction(db.pool, tenantB.tenantId, async (client) => {
      let deleteErr: unknown;
      try {
        await client.query(`delete from convert.config_audit_log`);
      } catch (error) {
        deleteErr = error;
      }
      expect(isPgError(deleteErr, "42501")).toBe(true);
    });

    await expect(
      withTenantTransaction(db.pool, tenantB.tenantId, async () => "unreachable", {
        switchRole: false,
      }),
    ).rejects.toThrow(/SUPERUSER or BYPASSRLS/i);
  });
});
