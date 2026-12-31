import { randomBytes, randomUUID } from "node:crypto";
import { provisionTenant } from "@archwayai/convert-db";
import { PostgresWorkflowRunner } from "@archwayai/workflow-kit";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb, TestPool, type TestDb } from "../../db/test/support/db.ts";
import {
  createConvertWorker,
  startPurgeExpiredPostPurchaseState,
  runPostPurchaseRetentionSweep,
  runSurveyAnswerRetentionSweep,
  startBackfillSurveyOrderMetafields,
  startConvertWorker,
  startExportSurveyResponses,
  startRebuildCopurchaseMatrix,
  startRollupExperimentLiftDaily,
  type ConvertWorkerDeps,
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

  it("creates its schema and polls all five registered workflows", async () => {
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
        startPurgeExpiredPostPurchaseState(runner, { tenantId, runKey: "test", dryRun: true }),
      ]);
      await vi.waitFor(
        async () => {
          const records = await Promise.all(runs.map(({ runId }) => runner.getRun(runId)));
          expect(records.map((record) => [record?.workflowName, record?.status])).toEqual([
            ["rebuild_copurchase_matrix", "completed"],
            ["rollup_experiment_lift_daily", "completed"],
            ["backfill_survey_order_metafields", "completed"],
            ["export_survey_responses", "completed"],
            ["purge_expired_post_purchase_state", "completed"],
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
    workerPool = new TestPool({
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

describe("post-purchase retention sweep", () => {
  const SWEEP_LOCK_KEY = 7_918_450_319;
  let db: TestDb;
  let workerPool: pg.Pool;
  let tenantId: string;
  let ref = 0;

  beforeAll(async () => {
    db = await createTestDb();
    // The worker logs in as a member of convert_workflow_worker: subject to RLS, never BYPASSRLS.
    workerPool = new TestPool({
      connectionString: db.connectionString,
      max: 4,
      options: "-c role=convert_workflow_worker",
    });
    ({ tenantId } = await provisionTenant(db.pool, {
      tenantKey: "shop:shopify:shopify:9101",
      host: "shopify",
      deployment: "shopify",
      shopId: "9101",
    }));
  });

  beforeEach(async () => {
    await db.pool.query("delete from convert.post_purchase_funnel_state");
    await db.pool.query("delete from convert.post_purchase_changeset_ledger");
  });

  afterAll(async () => {
    await workerPool.end();
    await db.drop();
  });

  /** One reference in both tables at the given age; linked references carry an order id (written after 0015). */
  async function seed(age: string, linked: boolean): Promise<string> {
    const referenceId = `ref-${ref++}`;
    const orderId = linked ? `order-${ref}` : null;
    await db.pool.query(
      `insert into convert.post_purchase_funnel_state
         (workspace_id, reference_id, funnel_key, current_step_key, step_started_at, order_id, updated_at)
       values ($1, $2, 'funnel', 'step_1', now() - $3::interval, $4, now() - $3::interval)`,
      [tenantId, referenceId, age, orderId],
    );
    await db.pool.query(
      `insert into convert.post_purchase_changeset_ledger
         (workspace_id, reference_id, funnel_key, step_key, order_id, signed_at)
       values ($1, $2, 'funnel', 'step_1', $4, now() - $3::interval)`,
      [tenantId, referenceId, age, orderId],
    );
    return referenceId;
  }

  async function remaining(): Promise<{ funnel: string[]; ledger: string[] }> {
    const res = await db.pool.query<{ funnel: string[] | null; ledger: string[] | null }>(
      `select (select array_agg(reference_id order by reference_id) from convert.post_purchase_funnel_state) as funnel,
              (select array_agg(reference_id order by reference_id) from convert.post_purchase_changeset_ledger) as ledger`,
    );
    return { funnel: res.rows[0]!.funnel ?? [], ledger: res.rows[0]!.ledger ?? [] };
  }

  const worker = (overrides: Partial<ConvertWorkerDeps>) =>
    createConvertWorker({
      pool: workerPool,
      pollMs: 100,
      surveyExportSink: async () => ({ exportRef: "unused" }),
      ...overrides,
    });

  it("deletes survey answers, views and hosted submissions older than 13 months for every store", async () => {
    const { tenantId: other } = await provisionTenant(db.pool, {
      tenantKey: "shop:shopify:shopify:9102",
      host: "shopify",
      deployment: "shopify",
      shopId: "9102",
    });
    const seedSurvey = async (tenant: string, orderId: string, age: string) => {
      await db.pool.query(
        `insert into convert.survey_responses
           (workspace_id, survey_key, order_id, selected_option_key, submitted_at)
         values ($1, 'discovery', $2, 'friend', now() - $3::interval)`,
        [tenant, orderId, age],
      );
      await db.pool.query(
        `insert into convert.survey_impressions (workspace_id, survey_key, order_id, impressed_at)
         values ($1, 'discovery', $2, now() - $3::interval)`,
        [tenant, orderId, age],
      );
      await db.pool.query(
        `insert into convert.hosted_survey_submissions
           (workspace_id, token_jti, survey_key, order_id, status, answer_json, created_at)
         values ($1, $2, 'discovery', $2, 'stored', '{}', now() - $3::interval)`,
        [tenant, orderId, age],
      );
    };
    const left = async () =>
      (
        await db.pool.query<{ order_id: string }>(
          `select order_id from convert.survey_responses
           union all select order_id from convert.survey_impressions
           union all select order_id from convert.hosted_survey_submissions order by 1`,
        )
      ).rows.map((row) => row.order_id);

    await seedSurvey(tenantId, "old-1", "13 months 1 day");
    await seedSurvey(tenantId, "old-2", "2 years");
    await seedSurvey(other, "old-3", "14 months");
    await seedSurvey(tenantId, "recent", "12 months 27 days");
    expect(await runSurveyAnswerRetentionSweep(workerPool, { batchLimit: 1 })).toBe(9);
    expect(await left()).toEqual(["recent", "recent", "recent"]);
    expect(await runSurveyAnswerRetentionSweep(workerPool)).toBe(0);

    const grants = await db.pool.query(
      `select has_function_privilege('convert_app', f, 'execute') as app,
              has_function_privilege('convert_workflow_worker', f, 'execute') as worker,
              (select proowner::regrole::text from pg_proc where oid = f::regprocedure) as owner
         from (values ('convert.purge_expired_survey_answers(integer)')) as v(f)`,
    );
    expect(grants.rows).toEqual([{ app: false, worker: true, owner: "convert_retention_owner" }]);

    await seedSurvey(other, "old-4", "14 months");
    const handle = worker({ postPurchaseSweepIntervalMs: 1_000 });
    try {
      await handle.start();
      await vi.waitFor(async () => expect(await left()).toEqual(["recent", "recent", "recent"]), {
        timeout: 5_000,
      });
    } finally {
      await handle.stop();
    }
  });

  it("loops bounded batches until one comes back short, as convert_workflow_worker", async () => {
    for (let i = 0; i < 5; i++) await seed(`${31 + i} days`, i % 2 === 0);
    const live = await seed("2 hours", true);
    expect(await runPostPurchaseRetentionSweep(workerPool, { batchLimit: 2 })).toEqual({
      deletedFunnelRows: 5,
      deletedLedgerRows: 5,
      batches: 3,
      skipped: false,
    });
    expect(await remaining()).toEqual({ funnel: [live], ledger: [live] });

    for (let i = 0; i < 3; i++) await seed("40 days", false);
    expect(
      await runPostPurchaseRetentionSweep(workerPool, { batchLimit: 1, maxBatches: 2 }),
    ).toEqual({ deletedFunnelRows: 2, deletedLedgerRows: 2, batches: 2, skipped: false });
  });

  it("stops at once when another replica holds the sweep", async () => {
    await seed("31 days", false);
    const holder = await db.pool.connect();
    try {
      await holder.query("select pg_advisory_lock($1)", [SWEEP_LOCK_KEY]);
      expect(await runPostPurchaseRetentionSweep(workerPool)).toEqual({
        deletedFunnelRows: 0,
        deletedLedgerRows: 0,
        batches: 1,
        skipped: true,
      });
    } finally {
      await holder.query("select pg_advisory_unlock($1)", [SWEEP_LOCK_KEY]);
      holder.release();
    }
    expect((await remaining()).funnel).toHaveLength(1);
  });

  it("validates its bounds", async () => {
    for (const options of [
      { retentionDays: 0 },
      { retentionDays: 366 },
      { retentionDays: 1.5 },
      { batchLimit: 0 },
      { batchLimit: 10_001 },
      { maxBatches: 0 },
      { maxBatches: 51 },
    ]) {
      await expect(runPostPurchaseRetentionSweep(workerPool, options)).rejects.toThrow();
    }
    for (const overrides of [
      { postPurchaseRetentionDays: 0 },
      { postPurchaseRetentionDays: 366 },
      { postPurchaseSweepIntervalMs: -1 },
      { postPurchaseSweepIntervalMs: 999 },
      { postPurchaseSweepIntervalMs: 1_500.5 },
      { postPurchaseSweepIntervalMs: 86_400_001 },
    ]) {
      expect(() => worker(overrides)).toThrow();
    }
  });

  it("sweeps expired unlinked and linked rows at start and on every interval, and stops promptly", async () => {
    await seed("31 days", false);
    await seed("31 days", true);
    const live = await seed("2 hours", false);
    const handle = worker({ postPurchaseSweepIntervalMs: 1_000 });
    await handle.start();
    try {
      await vi.waitFor(
        async () => expect(await remaining()).toEqual({ funnel: [live], ledger: [live] }),
        {
          timeout: 5_000,
        },
      );
      // The next interval sweeps rows that expired since.
      const later = [await seed("45 days", true), await seed("45 days", false)];
      expect((await remaining()).funnel).toEqual(expect.arrayContaining(later));
      await vi.waitFor(
        async () => expect(await remaining()).toEqual({ funnel: [live], ledger: [live] }),
        {
          timeout: 5_000,
        },
      );
    } finally {
      const started = Date.now();
      await handle.stop();
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });

  it("aborts a long sweep interval at once on stop", async () => {
    const handle = worker({ postPurchaseSweepIntervalMs: 86_400_000 });
    await handle.start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    await handle.stop();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("never sweeps when postPurchaseSweepIntervalMs is 0", async () => {
    const expired = await seed("31 days", false);
    const handle = worker({ postPurchaseSweepIntervalMs: 0 });
    await handle.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(await remaining()).toEqual({ funnel: [expired], ledger: [expired] });
    } finally {
      await handle.stop();
    }
  });

  it("sweeps and polls workflows as a real LOGIN NOSUPERUSER NOBYPASSRLS role", async () => {
    await seed("31 days", false);
    await seed("31 days", true);
    const live = await seed("2 hours", false);
    const user = {
      name: `wk_${randomBytes(5).toString("hex")}`,
      password: randomBytes(12).toString("hex"),
    };
    await db.pool.query(
      `create role ${user.name} login nosuperuser nobypassrls password '${user.password}'`,
    );
    await db.pool.query(`grant convert_workflow_worker, convert_app to ${user.name}`);
    const url = new URL(db.connectionString);
    url.username = user.name;
    url.password = user.password;
    const loginPool = new TestPool({ connectionString: url.toString(), max: 6 });
    const handle = createConvertWorker({
      pool: loginPool,
      pollMs: 100,
      postPurchaseSweepIntervalMs: 1_000,
      surveyExportSink: async () => ({ exportRef: "unused" }),
    });
    try {
      const attrs = await loginPool.query(
        "select rolsuper, rolbypassrls, rolcanlogin from pg_roles where rolname = current_user",
      );
      expect(attrs.rows).toEqual([{ rolsuper: false, rolbypassrls: false, rolcanlogin: true }]);
      await handle.start();
      await vi.waitFor(
        async () => expect(await remaining()).toEqual({ funnel: [live], ledger: [live] }),
        { timeout: 5_000 },
      );
      const runner = new PostgresWorkflowRunner({ sql: db.pool });
      await seed("40 days", false);
      const { runId } = await startPurgeExpiredPostPurchaseState(runner, {
        tenantId,
        runKey: `login-${user.name}`,
        dryRun: true,
      });
      await vi.waitFor(
        async () => expect(await runner.getRun(runId)).toMatchObject({ status: "completed" }),
        { timeout: 5_000 },
      );
    } finally {
      await handle.stop();
      await loginPool.end();
      await db.pool.query(`drop owned by ${user.name}`);
      await db.pool.query(`drop role if exists ${user.name}`);
    }
  });

  it("counts retentionDays in elapsed hours across a spring-forward change", async () => {
    const recent = await seed("23 hours 30 minutes", false);
    await seed("25 hours", false);
    // A session zone whose spring-forward was two to three hours ago: one calendar day back is 23 elapsed hours,
    // which the database's 24-hour floor refuses.
    const change = new Date(Date.now() - 2 * 3_600_000);
    const day = Math.floor(
      (change.getTime() - Date.UTC(change.getUTCFullYear(), 0, 1)) / 86_400_000,
    );
    const zone = `XST0XDT,${day}/${change.getUTCHours()},${(day + 180) % 365}/${change.getUTCHours()}`;
    const zoned = new TestPool({
      connectionString: db.connectionString,
      max: 2,
      options: `-c role=convert_workflow_worker -c timezone=${zone}`,
    });
    try {
      await expect(
        zoned.query(
          "select * from convert.purge_expired_post_purchase_rows(now() - make_interval(days => 1), 10)",
        ),
      ).rejects.toMatchObject({ code: "22023" });
      expect(await runPostPurchaseRetentionSweep(zoned, { retentionDays: 1 })).toEqual({
        deletedFunnelRows: 1,
        deletedLedgerRows: 1,
        batches: 1,
        skipped: false,
      });
      expect(await remaining()).toEqual({ funnel: [recent], ledger: [recent] });
    } finally {
      await zoned.end();
    }
  });

  it("skips a purchase another session holds, and stops once a batch frees nothing", async () => {
    const busy = await seed("31 days", false);
    await seed("31 days", false);
    const holder = await db.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select convert.lock_post_purchase_references($1, array[$2])", [
        tenantId,
        busy,
      ]);
      const started = Date.now();
      expect(await runPostPurchaseRetentionSweep(workerPool, { batchLimit: 1 })).toEqual({
        deletedFunnelRows: 1,
        deletedLedgerRows: 1,
        batches: 2,
        skipped: false,
      });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(await remaining()).toEqual({ funnel: [busy], ledger: [busy] });
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  });

  it("logs only a static error when a sweep fails", async () => {
    const appPool = new TestPool({
      connectionString: db.connectionString,
      max: 4,
      options: "-c role=convert_app",
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const handle = createConvertWorker({
      pool: appPool,
      pollMs: 100,
      postPurchaseSweepIntervalMs: 1_000,
      surveyExportSink: async () => ({ exportRef: "unused" }),
    });
    try {
      await handle.start();
      await vi.waitFor(() => expect(logged).toHaveBeenCalled(), { timeout: 5_000 });
      const lines = logged.mock.calls.map((call) => call.join(" "));
      expect(lines).toContain(
        JSON.stringify({ service: "convert-worker", error: "retention_sweep_failed" }),
      );
      expect(lines.join("\n")).not.toMatch(/permission|purge_expired|postgres/i);
    } finally {
      await handle.stop();
      logged.mockRestore();
      await appPool.end();
    }
  });
});
