import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenantTransaction } from "@archwayai/convert-db";
import { Secret } from "@archwayai/host-kit";
import { ForbiddenPayloadError, PostgresWorkflowRunner } from "@archwayai/workflow-kit";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import {
  consumeOrderCreated,
  CONVERT_WORKFLOW_NAMES,
  ensureWorkflowSchema,
  registerConvertWorkflows,
  startExportSurveyResponses,
  startRebuildCopurchaseMatrix,
  startRollupExperimentLiftDaily,
  type SurveyExportRow,
} from "../src/index.ts";
import { createInMemoryHostPort } from "../src/testing.ts";
import { provisionPilotTenant } from "./support/pg.ts";

const SUBJECT_KEY = new Secret("subject-hash-key-for-tests-0123456789");
const TODAY = new Date().toISOString().slice(0, 10);

describe("Archway Convert durable workflows (workflow-kit PG18 SKIP LOCKED runner)", () => {
  let db: TestDb;
  let runner: PostgresWorkflowRunner;
  let tenantA: string;
  let tenantB: string;
  const exports: Array<{ tenantId: string; exportId: string; rows: readonly SurveyExportRow[] }> =
    [];

  beforeAll(async () => {
    db = await createTestDb();
    await ensureWorkflowSchema(db.pool);
    await ensureWorkflowSchema(db.pool);
    tenantA = (await provisionPilotTenant(db.pool, "3001")).tenantId;
    tenantB = (await provisionPilotTenant(db.pool, "3002")).tenantId;
    runner = new PostgresWorkflowRunner({ sql: db.pool });
    registerConvertWorkflows(runner, {
      pool: db.pool,
      surveyExportSink: async (input) => {
        exports.push(input);
        return { exportRef: `exp_${exports.length}` };
      },
    });
  });

  afterAll(async () => {
    await db.drop();
  });

  it("exposes the registered workflow names", () => {
    expect(CONVERT_WORKFLOW_NAMES).toEqual({
      rebuildCopurchaseMatrix: "rebuild_copurchase_matrix",
      rollupExperimentLiftDaily: "rollup_experiment_lift_daily",
      backfillSurveyOrderMetafields: "backfill_survey_order_metafields",
      exportSurveyResponses: "export_survey_responses",
      purgeExpiredPostPurchaseState: "purge_expired_post_purchase_state",
    });
  });

  it("rebuild_copurchase_matrix restores the exact incremental graph from receipts", async () => {
    const deps = { pool: db.pool, hostPort: createInMemoryHostPort(), subjectHashKey: SUBJECT_KEY };
    const orders = [
      ["1", ["A", "B"]],
      ["2", ["A", "B", "C"]],
      ["3", ["A"]],
      ["4", ["B", "C"]],
    ] as const;
    for (const [id, products] of orders) {
      await consumeOrderCreated(deps, tenantA, {
        orderId: `gid://shopify/Order/${id}`,
        cartToken: undefined,
        subtotalCents: 1000,
        currencyCode: "USD",
        orderedAt: new Date(),
        lines: products.map((p) => ({
          productId: `gid://shopify/Product/${p}`,
          variantId: `gid://shopify/ProductVariant/${p.toLowerCase()}`,
          quantity: 1,
        })),
        checkoutExperiments: {},
      });
    }
    const snapshot = async (): Promise<unknown[]> =>
      withTenantTransaction(db.pool, tenantA, async (client) => {
        const res = await client.query(
          `select source_product_id, target_product_id, target_variant_id, cooccurrence_count,
                  support, confidence, lift
           from convert.copurchase_edges order by source_product_id, target_variant_id`,
        );
        const variants = await client.query(
          `select variant_id, order_count::text from convert.copurchase_variant_counts
           order by variant_id`,
        );
        return [...res.rows, ...variants.rows];
      });
    const incremental = await snapshot();
    expect(incremental.length).toBeGreaterThan(0);

    await withTenantTransaction(db.pool, tenantA, async (client) => {
      await client.query("update convert.copurchase_edges set cooccurrence_count = 999, lift = 42");
      await client.query("update convert.copurchase_variant_counts set order_count = 999");
    });

    const started = await startRebuildCopurchaseMatrix(runner, {
      tenantId: tenantA,
      requestedOn: TODAY,
    });
    expect(started.created).toBe(true);
    const again = await startRebuildCopurchaseMatrix(runner, {
      tenantId: tenantA,
      requestedOn: TODAY,
    });
    expect(again).toEqual({ runId: started.runId, created: false });

    await runner.runUntilIdle("test-worker");
    const run = await runner.getRun(started.runId);
    expect(run?.status).toBe("completed");
    expect(run?.workspaceId).toBe(tenantA);
    expect(run?.input).toEqual({ tenantId: tenantA, requestedOn: TODAY });
    expect(await snapshot()).toEqual(incremental);

    // Tenant B has no receipts, so its graph stays empty and A's rebuild never touched it.
    await withTenantTransaction(db.pool, tenantB, async (client) => {
      const res = await client.query("select 1 from convert.copurchase_edges");
      expect(res.rows).toEqual([]);
    });
  });

  it("rollup_experiment_lift_daily recomputes holdout-baselined incremental revenue", async () => {
    await withTenantTransaction(db.pool, tenantA, async (client) => {
      for (const [variant, impressions, revenue] of [
        ["control", 10, 1000],
        ["monetize_upsell", 40, 9000],
      ] as const) {
        await client.query(
          `insert into convert.events_rollup_daily
             (workspace_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code,
              impressions, orders_count, attributed_revenue_cents, incremental_revenue_cents)
           values ($1, $2, 'thank_you', 'thank_you_after_details', '', 'exp_thank_you_monetize_v1', $3, 'EUR',
                   $4, 1, $5, 0)`,
          [tenantA, TODAY, variant, impressions, revenue],
        );
      }
    });
    const started = await startRollupExperimentLiftDaily(runner, {
      tenantId: tenantA,
      rollupDate: TODAY,
    });
    await runner.runUntilIdle("test-worker");
    const run = await runner.getRun(started.runId);
    expect(run?.status).toBe("completed");
    expect(run?.output).toEqual({ experimentDays: 1 });

    await withTenantTransaction(db.pool, tenantA, async (client) => {
      const res = await client.query<{ variant_key: string; incremental_revenue_cents: string }>(
        `select variant_key, incremental_revenue_cents::text from convert.events_rollup_daily
         where currency_code = 'EUR' order by variant_key`,
      );
      // Holdout earns 100 per impression, so 40 treatment impressions are expected to earn 4000.
      expect(res.rows).toEqual([
        { variant_key: "control", incremental_revenue_cents: "0" },
        { variant_key: "monetize_upsell", incremental_revenue_cents: "5000" },
      ]);
    });
  });

  it("export_survey_responses sends one tenant's rows to the sink and persists only counts", async () => {
    for (const [tenantId, orderId, option, otherText] of [
      [tenantA, "gid://shopify/Order/10", "instagram", null],
      [tenantA, "gid://shopify/Order/11", "other", "A podcast I love"],
      [tenantB, "gid://shopify/Order/12", "tiktok", null],
    ] as const) {
      await withTenantTransaction(db.pool, tenantId, async (client) => {
        await client.query(
          `insert into convert.survey_responses
             (workspace_id, survey_key, order_id, selected_option_key, other_text)
           values ($1, 'srv_post_purchase_attribution', $2, $3, $4)`,
          [tenantId, orderId, option, otherText],
        );
      });
    }

    const started = await startExportSurveyResponses(runner, {
      tenantId: tenantA,
      surveyKey: "srv_post_purchase_attribution",
      exportId: "export_0001",
    });
    await runner.runUntilIdle("test-worker");
    const run = await runner.getRun(started.runId);
    expect(run?.status).toBe("completed");
    expect(run?.output).toEqual({ exported: 2, exportRef: "exp_1" });
    expect(exports).toHaveLength(1);
    expect(exports[0]!.tenantId).toBe(tenantA);
    expect(exports[0]!.rows.map((r) => [r.orderId, r.selectedOptionKey, r.otherText])).toEqual([
      ["gid://shopify/Order/10", "instagram", null],
      ["gid://shopify/Order/11", "other", "A podcast I love"],
    ]);

    const persisted = await db.pool.query<{ j: string }>(
      `select coalesce(r.input_json::text, '') || coalesce(r.output_json::text, '') ||
              coalesce(string_agg(s.output_json::text, ''), '') as j
       from workflow_runs r left join workflow_steps s on s.run_id = r.run_id
       where r.run_id = $1 group by r.run_id`,
      [started.runId],
    );
    expect(persisted.rows[0]?.j).not.toContain("podcast");
  });

  it("export_survey_responses carries NPS, multi-response and date answers intact without checkpointing them", async () => {
    const survey = "srv_structured_export";
    await withTenantTransaction(db.pool, tenantA, async (client) => {
      for (const [orderId, option, keys, nps, date, at] of [
        ["gid://shopify/Order/20", "0", [], 0, null, "2026-12-01T10:00:00Z"],
        ["gid://shopify/Order/21", "10", [], 10, null, "2026-12-01T10:01:00Z"],
        ["gid://shopify/Order/22", "a", ["a", "b"], null, null, "2026-12-01T10:02:00Z"],
        ["gid://shopify/Order/23", "date", [], null, "2026-12-17", "2026-12-01T10:03:00Z"],
      ] as const) {
        await client.query(
          `insert into convert.survey_responses
             (workspace_id, survey_key, order_id, selected_option_key, selected_option_keys, nps_score, date_answer, submitted_at)
           values ($1, $2, $3, $4, $5::text[], $6, $7::date, $8)`,
          [tenantA, survey, orderId, option, keys, nps, date, at],
        );
      }
    });
    const before = exports.length;
    const started = await startExportSurveyResponses(runner, {
      tenantId: tenantA,
      surveyKey: survey,
      exportId: "export_structured",
    });
    await runner.runUntilIdle("test-worker");
    const run = await runner.getRun(started.runId);
    expect(run?.status).toBe("completed");
    expect(run?.output).toMatchObject({ exported: 4 });
    expect(exports).toHaveLength(before + 1);
    expect(
      exports[before]!.rows.map((r) => [r.selectedOptionKeys, r.npsScore, r.dateAnswer]),
    ).toEqual([
      [[], 0, null],
      [[], 10, null],
      [["a", "b"], null, null],
      [[], null, "2026-12-17"],
    ]);

    const persisted = await db.pool.query<{ j: string }>(
      `select coalesce(r.input_json::text, '') || coalesce(r.output_json::text, '') ||
              coalesce(string_agg(s.output_json::text, ''), '') as j
       from workflow_runs r left join workflow_steps s on s.run_id = r.run_id
       where r.run_id = $1 group by r.run_id`,
      [started.runId],
    );
    expect(persisted.rows[0]?.j).not.toContain("2026-12-17");
    expect(persisted.rows[0]?.j).not.toContain("gid://shopify/Order/22");
  });

  it("refuses payloads that are not IDs-only or fail validation", async () => {
    await expect(
      startExportSurveyResponses(runner, {
        tenantId: "not-a-uuid",
        surveyKey: "srv_post_purchase_attribution",
        exportId: "export_0002",
      }),
    ).rejects.toThrow(/tenantId/);
    await expect(
      startRollupExperimentLiftDaily(runner, { tenantId: tenantA, rollupDate: "16/12/2026" }),
    ).rejects.toThrow(/rollupDate/);
    await expect(
      runner.start({
        workspaceId: tenantA,
        workflowName: CONVERT_WORKFLOW_NAMES.exportSurveyResponses,
        idempotencyKey: "raw",
        input: { tenantId: tenantA, email: "buyer@example.com" },
      }),
    ).rejects.toBeInstanceOf(ForbiddenPayloadError);
  });

  it("canonicalizes an upper-case tenant id so the run's workspace matches its tenant", async () => {
    const started = await startRollupExperimentLiftDaily(runner, {
      tenantId: tenantA.toUpperCase(),
      rollupDate: "2026-01-02",
    });
    await runner.runUntilIdle("test-worker");
    const run = await runner.getRun(started.runId);
    expect(run?.workspaceId).toBe(tenantA);
    expect(run?.input).toEqual({ tenantId: tenantA, rollupDate: "2026-01-02" });
    expect(run?.status).toBe("completed");
  });

  it("fails a run whose input names a tenant other than its own workspace", async () => {
    for (const [workflowName, input] of [
      [
        CONVERT_WORKFLOW_NAMES.backfillSurveyOrderMetafields,
        { tenantId: tenantB, runKey: "forged" },
      ],
      [CONVERT_WORKFLOW_NAMES.rebuildCopurchaseMatrix, { tenantId: tenantB, requestedOn: TODAY }],
      [CONVERT_WORKFLOW_NAMES.rollupExperimentLiftDaily, { tenantId: tenantB, rollupDate: TODAY }],
      [
        CONVERT_WORKFLOW_NAMES.exportSurveyResponses,
        { tenantId: tenantB, surveyKey: "srv_post_purchase_attribution", exportId: "forged" },
      ],
    ] as const) {
      const before = exports.length;
      const started = await runner.start({
        workspaceId: tenantA,
        workflowName,
        idempotencyKey: `cross-tenant-${workflowName}`,
        input,
      });
      await runner.runUntilIdle("test-worker");
      const run = await runner.getRun(started.runId);
      expect(run?.status, workflowName).toBe("failed");
      expect(run?.errorMessage).toMatch(/workspace/);
      expect(exports).toHaveLength(before);
    }
  });
});
