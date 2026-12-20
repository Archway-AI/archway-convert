import { randomUUID } from "node:crypto";
import { provisionTenant } from "@archwayai/convert-db";
import { PostgresWorkflowRunner } from "@archwayai/workflow-kit";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import {
  createConvertWorker,
  startBackfillSurveyOrderMetafields,
  startConvertWorker,
  startExportSurveyResponses,
  startRebuildCopurchaseMatrix,
  startRollupExperimentLiftDaily,
} from "../src/index.ts";
import {
  assertWorkflowKitClaimCompatible,
  createFairClaimSqlClient,
  KIT_CLAIM_SQL,
  WorkflowKitClaimMismatchError,
} from "../src/worker-runtime.ts";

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

  describe("fair claim", () => {
    const CLAIM_LOCK_KEY = 7_918_450_318;
    let workflow: string;

    /** One row per run, with `created_at` fixed so the queue order does not depend on insert timing. */
    async function seed(
      workspaceId: string,
      status: "queued" | "running",
      createdAt: string,
    ): Promise<string> {
      const runId = randomUUID();
      await db.pool.query(
        `insert into public.workflow_runs
           (run_id, workspace_id, workflow_name, idempotency_key, status, lease_owner, claim_token,
            lease_expires_at, created_at)
         values ($1, $2, $3, $6, $4::text,
                 case when $4::text = 'running' then 'other-worker' end,
                 case when $4::text = 'running' then 'other-token' end,
                 case when $4::text = 'running' then now() + interval '1 hour' end,
                 $5::timestamptz)`,
        [runId, workspaceId, workflow, status, createdAt, `key-${runId}`],
      );
      return runId;
    }

    function claimParams(leaseMs = 60_000, now = new Date()) {
      return [
        now.toISOString(),
        "fair-worker",
        randomUUID(),
        new Date(now.getTime() + leaseMs).toISOString(),
        [workflow],
      ];
    }

    beforeEach(() => {
      workflow = `share_probe_${randomUUID().slice(0, 8)}`;
    });

    it("lets maxPerTenantConcurrency decide who wins the same queue", async () => {
      // Tenant A holds one live claim and has the older queued run; tenant B holds none and queued later.
      await seed(tenantA, "running", "2026-12-01T00:00:00Z");
      const aQueued = await seed(tenantA, "queued", "2026-12-01T00:00:01Z");
      const bQueued = await seed(tenantB, "queued", "2026-12-01T00:00:02Z");
      const winner = async (maxPerTenantConcurrency: number) => {
        const client = createFairClaimSqlClient(workerPool, { maxPerTenantConcurrency });
        const claimed = await client.query<{ run_id: string }>(KIT_CLAIM_SQL, claimParams());
        const runId = claimed.rows[0]?.run_id;
        await db.pool.query(
          `update public.workflow_runs
              set status = 'queued', lease_owner = null, claim_token = null, lease_expires_at = null
            where run_id = $1`,
          [runId],
        );
        return runId;
      };
      // A is at its share of 1, so B, under its share, goes first.
      expect(await winner(1)).toBe(bQueued);
      // Both are under a share of 2, so the older run goes first.
      expect(await winner(2)).toBe(aQueued);
      expect(await winner(1)).toBe(bQueued);
    });

    it("breaks created_at ties by run id, and gives an over-share tenant idle capacity", async () => {
      await seed(tenantA, "running", "2026-12-01T00:00:00Z");
      const tied = [
        await seed(tenantA, "queued", "2026-12-01T00:00:05Z"),
        await seed(tenantA, "queued", "2026-12-01T00:00:05Z"),
      ].toSorted();
      const client = createFairClaimSqlClient(workerPool, { maxPerTenantConcurrency: 1 });
      const first = await client.query<{ run_id: string }>(KIT_CLAIM_SQL, claimParams());
      expect(first.rows.map((r) => r.run_id)).toEqual([tied[0]]);
      const second = await client.query<{ run_id: string }>(KIT_CLAIM_SQL, claimParams());
      expect(second.rows.map((r) => r.run_id)).toEqual([tied[1]]);
      expect((await client.query(KIT_CLAIM_SQL, claimParams())).rows).toEqual([]);
    });

    it("waits a bounded time for the claim lock and starts the lease when the lock is granted", async () => {
      const runId = await seed(tenantB, "queued", "2026-12-01T00:00:00Z");
      const holder = await db.pool.connect();
      try {
        await holder.query("select pg_advisory_lock($1)", [CLAIM_LOCK_KEY]);
        const impatient = createFairClaimSqlClient(workerPool, {
          maxPerTenantConcurrency: 1,
          claimLockTimeoutMs: 200,
        });
        const started = Date.now();
        expect((await impatient.query(KIT_CLAIM_SQL, claimParams())).rows).toEqual([]);
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(
          (
            await db.pool.query("select status from public.workflow_runs where run_id = $1", [
              runId,
            ])
          ).rows,
        ).toEqual([{ status: "queued" }]);

        const patient = createFairClaimSqlClient(workerPool, { maxPerTenantConcurrency: 1 });
        const params = claimParams(1_000);
        const claim = patient.query<{ run_id: string; lease_expires_at: Date }>(
          KIT_CLAIM_SQL,
          params,
        );
        await new Promise((resolve) => setTimeout(resolve, 800));
        const releasedAt = Date.now();
        await holder.query("select pg_advisory_unlock($1)", [CLAIM_LOCK_KEY]);
        const claimed = await claim;
        expect(claimed.rows.map((r) => r.run_id)).toEqual([runId]);
        const leaseEnd = claimed.rows[0]!.lease_expires_at.getTime();
        // The kit's own expiry was computed before the 800 ms wait; the lease still runs its full second after it.
        expect(leaseEnd).toBeGreaterThan(new Date(params[3] as string).getTime() + 500);
        expect(leaseEnd).toBeGreaterThanOrEqual(releasedAt + 1_000 - 50);
      } finally {
        await holder.query("select pg_advisory_unlock_all()").catch(() => {});
        holder.release();
      }
    });

    it("checks the installed kit's claim at start and refuses any other claim statement", async () => {
      expect(() => assertWorkflowKitClaimCompatible()).not.toThrow();
      expect(() =>
        assertWorkflowKitClaimCompatible(PostgresWorkflowRunner.prototype),
      ).not.toThrow();
      const drifted = {
        claimAndProcessOne() {
          return KIT_CLAIM_SQL.replace("ORDER BY created_at ASC", "ORDER BY created_at DESC");
        },
      };
      expect(() => assertWorkflowKitClaimCompatible(drifted)).toThrow(
        WorkflowKitClaimMismatchError,
      );
      expect(() => assertWorkflowKitClaimCompatible({ claimAndProcessOne: undefined })).toThrow(
        WorkflowKitClaimMismatchError,
      );

      const client = createFairClaimSqlClient(workerPool, { maxPerTenantConcurrency: 1 });
      const runId = await seed(tenantB, "queued", "2026-12-01T00:00:00Z");
      await expect(
        client.query(
          KIT_CLAIM_SQL.replace("ORDER BY created_at ASC", "ORDER BY created_at DESC"),
          claimParams(),
        ),
      ).rejects.toBeInstanceOf(WorkflowKitClaimMismatchError);
      await expect(
        client.query(
          `UPDATE public.workflow_runs SET status = 'running' WHERE run_id = (
             SELECT run_id FROM public.workflow_runs FOR UPDATE SKIP LOCKED LIMIT 1)`,
        ),
      ).rejects.toBeInstanceOf(WorkflowKitClaimMismatchError);
      await expect(client.query(KIT_CLAIM_SQL, claimParams().slice(0, 4))).rejects.toBeInstanceOf(
        WorkflowKitClaimMismatchError,
      );
      expect(
        (await db.pool.query("select status from public.workflow_runs where run_id = $1", [runId]))
          .rows,
      ).toEqual([{ status: "queued" }]);
      // Every other statement passes through.
      expect((await client.query("select 1 as one")).rows).toEqual([{ one: 1 }]);
    });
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
