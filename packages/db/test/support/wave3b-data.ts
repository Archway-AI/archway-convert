import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { seedLegacyTenant, withLegacyTenantTransaction } from "./legacy-tenant.ts";

export const CONVERT_TABLES = [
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

// Seed before expansion so the same rows exercise every stage of the upgrade.
export async function seedPopulatedWorkspaces(pool: pg.Pool): Promise<readonly [string, string]> {
  const a = await seedLegacyTenant(pool, {
    tenantKey: "shop:shopify:shopify:pre0024-a",
    host: "shopify",
    deployment: "shopify",
    shopId: "pre0024-a",
    displayName: "Pre-0024 Alpha",
  });
  const b = await seedLegacyTenant(pool, {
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
    ["a", a.tenantId],
    ["b", b.tenantId],
  ] as const) {
    await withLegacyTenantTransaction(pool, tid, async (client) => {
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
    // Seed owner-only tables and all three workflow tables before expansion.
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
    await pool.query(
      "insert into public.workflow_steps (run_id, step_id, status) values ($1, 'step-1', 'completed')",
      [runId],
    );
    await pool.query(
      "insert into public.workflow_signals (run_id, signal_name) values ($1, 'go')",
      [runId],
    );
  }

  return [a.tenantId, b.tenantId];
}
