import { provisionTenant } from "@archwayai/convert-db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import {
  createConvertWorker,
  startBackfillSurveyOrderMetafields,
  startConvertWorker,
  startExportSurveyResponses,
  startRebuildCopurchaseMatrix,
  startRollupExperimentLiftDaily,
} from "../src/index.ts";

describe("Convert PostgreSQL worker", () => {
  let db: TestDb;
  let tenantId: string;

  beforeAll(async () => {
    db = await createTestDb();
    ({ tenantId } = await provisionTenant(db.pool, {
      tenantKey: "shop:shopify:shopify:1234",
      host: "shopify",
      deployment: "shopify",
      shopId: "1234",
    }));
  });

  afterAll(async () => {
    await db.drop();
  });

  it("creates its schema and polls all four registered workflows", async () => {
    const worker = await startConvertWorker({
      pool: db.pool,
      pollMs: 100,
      surveyExportSink: async () => ({ exportRef: "test-export" }),
    });
    const { runner } = worker;
    try {
      const runs = await Promise.all([
        startRebuildCopurchaseMatrix(runner, { tenantId, requestedOn: "2026-01-01" }),
        startRollupExperimentLiftDaily(runner, { tenantId, rollupDate: "2026-01-01" }),
        startBackfillSurveyOrderMetafields(runner, { tenantId, runKey: "test", dryRun: true }),
        startExportSurveyResponses(runner, { tenantId, surveyKey: "test", exportId: "test" }),
      ]);
      await vi.waitFor(
        async () => {
          const records = await Promise.all(runs.map(({ runId }) => runner.getRun(runId)));
          expect(records.map((record) => [record?.workflowName, record?.status])).toEqual([
            ["rebuild_copurchase_matrix", "completed"],
            ["rollup_experiment_lift_daily", "completed"],
            ["backfill_survey_order_metafields", "completed"],
            ["export_survey_responses", "completed"],
          ]);
          expect(records[3]?.output).toEqual({ exported: 0, exportRef: "test-export" });
        },
        { timeout: 5000 },
      );
    } finally {
      await worker.stop();
    }
  });

  it("keeps sink exception details out of durable errors", async () => {
    const worker = await startConvertWorker({
      pool: db.pool,
      pollMs: 100,
      surveyExportSink: async () => {
        throw new Error("private-canary");
      },
    });
    try {
      const { runId } = await startExportSurveyResponses(worker.runner, {
        tenantId,
        surveyKey: "test",
        exportId: "failed",
      });
      await vi.waitFor(
        async () => {
          expect(await worker.runner.getRun(runId)).toMatchObject({
            status: "failed",
            errorMessage: "Survey export failed",
          });
        },
        { timeout: 5000 },
      );
      const steps = await db.pool.query(
        "select error_message from workflow_steps where run_id = $1",
        [runId],
      );
      expect(steps.rows).toEqual([{ error_message: "Survey export failed" }]);
    } finally {
      await worker.stop();
    }
  });

  it("drains a claimed export before stop resolves and leaves queued work for another worker", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sink = vi.fn(async () => {
      await gate;
      return { exportRef: "finished" };
    });
    const worker = createConvertWorker({
      pool: db.pool,
      concurrency: 1,
      pollMs: 100,
      surveyExportSink: sink,
    });
    try {
      await Promise.all([worker.start(), worker.start()]);
      const enqueue = (exportId: string) =>
        startExportSurveyResponses(worker.runner, { tenantId, surveyKey: "test", exportId });
      const active = await enqueue("active");
      await vi.waitFor(() => expect(sink).toHaveBeenCalledOnce(), { timeout: 5000 });
      const queued = await enqueue("queued");
      const stopped = worker.stop();
      expect(await worker.runner.getRun(active.runId)).toMatchObject({
        status: "running",
        leaseOwner: expect.stringMatching(/^[a-f0-9-]+$/),
      });
      release();
      await stopped;
      expect(await worker.runner.getRun(active.runId)).toMatchObject({
        status: "completed",
        leaseOwner: null,
        output: { exportRef: "finished" },
      });
      expect((await worker.runner.getRun(queued.runId))?.status).toBe("queued");
    } finally {
      release();
      await worker.stop();
    }
  });
});
