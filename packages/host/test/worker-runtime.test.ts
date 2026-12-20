import { provisionTenant } from "@archwayai/convert-db";
import pg from "pg";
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

describe("Convert worker fairness under FORCE RLS", () => {
  let db: TestDb;
  let workerPool: pg.Pool;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    db = await createTestDb();
    // The worker logs in as a member of convert_workflow_worker: subject to RLS, never BYPASSRLS.
    workerPool = new pg.Pool({
      connectionString: db.connectionString,
      max: 6,
      options: "-c role=convert_workflow_worker",
    });
    for (const [key, shop] of [
      ["shop:shopify:shopify:8101", "8101"],
      ["shop:shopify:shopify:8102", "8102"],
    ] as const) {
      const { tenantId } = await provisionTenant(db.pool, {
        tenantKey: key,
        host: "shopify",
        deployment: "shopify",
        shopId: shop,
      });
      if (shop === "8101") tenantA = tenantId;
      else tenantB = tenantId;
    }
  });

  afterAll(async () => {
    await workerPool.end();
    await db.drop();
  });

  it("runs a later tenant's work while a flooding tenant holds its share of the slots", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const worker = createConvertWorker({
      pool: workerPool,
      concurrency: 2,
      maxPerTenantConcurrency: 1,
      pollMs: 100,
      surveyExportSink: async () => ({ exportRef: "unused" }),
    });
    worker.runner.register("fairness_probe", async (_input, ctx) => {
      if (ctx.workspaceId === tenantA) await gate;
      return { done: true };
    });
    const { runner } = worker;
    const flood: { runId: string }[] = [];
    for (let i = 0; i < 20; i++) {
      flood.push(
        await runner.start({
          workspaceId: tenantA,
          workflowName: "fairness_probe",
          idempotencyKey: `flood-${i}`,
          input: {},
        }),
      );
    }
    const late = await runner.start({
      workspaceId: tenantB,
      workflowName: "fairness_probe",
      idempotencyKey: "late",
      input: {},
    });
    const rebuild = await startRebuildCopurchaseMatrix(runner, {
      tenantId: tenantB,
      requestedOn: "2026-12-20",
    });
    try {
      await worker.start();
      await vi.waitFor(
        async () => {
          expect((await runner.getRun(late.runId))?.status).toBe("completed");
          expect(await runner.getRun(rebuild.runId)).toMatchObject({
            status: "completed",
            output: { edges: 0 },
          });
        },
        { timeout: 5000 },
      );
      const statuses = await Promise.all(flood.map(({ runId }) => runner.getRun(runId)));
      expect(statuses.filter((run) => run?.status === "completed")).toHaveLength(0);
      release();
      await vi.waitFor(
        async () => {
          const done = await Promise.all(flood.map(({ runId }) => runner.getRun(runId)));
          expect(done.every((run) => run?.status === "completed")).toBe(true);
        },
        { timeout: 10_000 },
      );
    } finally {
      release();
      await worker.stop();
    }
  });

  it("validates the per-tenant share", () => {
    for (const maxPerTenantConcurrency of [0, 33, 1.5]) {
      expect(() =>
        createConvertWorker({
          pool: workerPool,
          maxPerTenantConcurrency,
          surveyExportSink: async () => ({ exportRef: "unused" }),
        }),
      ).toThrow();
    }
  });
});
