import { randomBytes, randomUUID } from "node:crypto";
import { migrate, withTenantTransaction } from "@archwayai/convert-db";
import { PostgresWorkflowRunner, WORKFLOW_KIT_MIGRATION_SQL } from "@archwayai/workflow-kit";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createTestDb, TestPool, type TestDb } from "../../db/test/support/db.ts";
import {
  cancelTenantWorkflowRun,
  CONVERT_WORKFLOW_NAMES,
  startPurgeExpiredPostPurchaseState,
  ensureWorkflowSchema,
  getTenantWorkflowRun,
  registerConvertWorkflows,
  safeWorkflowErrorMessage,
  signalTenantWorkflowRun,
  startBackfillSurveyOrderMetafields,
  startExportSurveyResponses,
  startRebuildCopurchaseMatrix,
  startRollupExperimentLiftDaily,
  SURVEY_EXPORT_MAX_ROWS,
  WorkflowFailure,
  type ConvertWorkflowDeps,
  type SurveyExportPage,
  type SurveyExportRow,
} from "../src/index.ts";
import { provisionPilotTenant } from "./support/pg.ts";

const CANARY = "s3cret-canary";

describe("workflow security (H-10, M-13)", () => {
  let db: TestDb;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    db = await createTestDb(6);
    tenantA = (await provisionPilotTenant(db.pool, "7101")).tenantId;
    tenantB = (await provisionPilotTenant(db.pool, "7102")).tenantId;
  });

  afterAll(async () => {
    await db.drop();
  });

  /** A runner whose queue holds only what each test enqueues: every test drains or cancels its own runs. */
  function runnerWith(deps: Partial<ConvertWorkflowDeps> = {}): PostgresWorkflowRunner {
    const runner = new PostgresWorkflowRunner({ sql: db.pool });
    registerConvertWorkflows(runner, {
      pool: db.pool,
      surveyExportSink: async () => ({ exportRef: "unused" }),
      ...deps,
    });
    return runner;
  }

  async function persistedText(runId: string): Promise<string> {
    const res = await db.pool.query<{ j: string }>(
      `select coalesce(r::text, '') || coalesce(string_agg(s::text, ''), '') as j
         from workflow_runs r left join workflow_steps s on s.run_id = r.run_id
        where r.run_id = $1 group by r.*`,
      [runId],
    );
    return res.rows[0]?.j ?? "";
  }

  describe("tenant-scoped run accessors", () => {
    it("never lets one tenant read, signal or cancel another tenant's run", async () => {
      const runner = runnerWith();
      const { runId } = await startRebuildCopurchaseMatrix(runner, {
        tenantId: tenantB,
        requestedOn: "2026-12-01",
      });

      expect(await getTenantWorkflowRun(db.pool, tenantA, runId)).toBeNull();
      expect(await signalTenantWorkflowRun(db.pool, tenantA, runId, "go")).toBe(false);
      expect(await cancelTenantWorkflowRun(db.pool, tenantA, runId)).toBe(false);
      expect(await runner.getRun(runId)).toMatchObject({ status: "queued", errorMessage: null });
      const signals = await db.pool.query("select 1 from workflow_signals where run_id = $1", [
        runId,
      ]);
      expect(signals.rowCount).toBe(0);

      expect(await getTenantWorkflowRun(db.pool, tenantB, runId)).toMatchObject({
        runId,
        workspaceId: tenantB,
        status: "queued",
      });
      expect(await signalTenantWorkflowRun(db.pool, tenantB, runId, "go", { ok: true })).toBe(true);
      expect(await cancelTenantWorkflowRun(db.pool, tenantB, runId, "operator_cancel")).toBe(true);
      expect(await getTenantWorkflowRun(db.pool, tenantB, runId)).toMatchObject({
        status: "cancelled",
        errorMessage: "operator_cancel",
      });
    });

    it("answers a malformed run id with nothing and refuses a free-text cancel reason", async () => {
      expect(await getTenantWorkflowRun(db.pool, tenantA, "not-a-uuid")).toBeNull();
      expect(await signalTenantWorkflowRun(db.pool, tenantA, "1", "go")).toBe(false);
      expect(await cancelTenantWorkflowRun(db.pool, tenantA, "x")).toBe(false);
      await expect(
        cancelTenantWorkflowRun(db.pool, tenantA, randomUUID(), "jane@example.com\nsaid so"),
      ).rejects.toBeInstanceOf(RangeError);
      await expect(getTenantWorkflowRun(db.pool, "nope", randomUUID())).rejects.toThrow(
        /tenant id/,
      );
    });
  });

  describe("stored workflow errors", () => {
    it("maps errors to static messages", () => {
      expect(safeWorkflowErrorMessage(new WorkflowFailure("Survey export failed"))).toBe(
        "Survey export failed",
      );
      expect(
        safeWorkflowErrorMessage(
          Object.assign(new Error(`password ${CANARY} rejected`), { code: "28P01" }),
        ),
      ).toBe("Workflow step failed (database error 28P01)");
      expect(
        safeWorkflowErrorMessage(Object.assign(new Error(CANARY), { code: "ECONNREFUSED" })),
      ).toBe("Workflow step failed");
      expect(safeWorkflowErrorMessage("raw")).toBe("Workflow step failed");
      expect(safeWorkflowErrorMessage(null)).toBe("Workflow step failed");
    });

    it("keeps driver, connection and row details out of every workflow's run and step rows", async () => {
      const leak = Object.assign(
        new Error(`connection to postgres://app:${CANARY}@db.internal failed for (email)=(a@b.co)`),
        { code: "28P01" },
      );
      const leakyPool = {
        connect: async () => {
          throw leak;
        },
      } as unknown as pg.Pool;
      const runner = runnerWith({ pool: leakyPool });
      const runs = await Promise.all([
        startRebuildCopurchaseMatrix(runner, { tenantId: tenantA, requestedOn: "2026-12-02" }),
        startRollupExperimentLiftDaily(runner, { tenantId: tenantA, rollupDate: "2026-12-02" }),
        startBackfillSurveyOrderMetafields(runner, {
          tenantId: tenantA,
          runKey: "leaky",
          dryRun: true,
        }),
        startExportSurveyResponses(runner, {
          tenantId: tenantA,
          surveyKey: "srv",
          exportId: "leaky",
        }),
        startPurgeExpiredPostPurchaseState(runner, { tenantId: tenantA, runKey: "leaky" }),
      ]);
      await runner.runUntilIdle("test-worker");
      for (const { runId } of runs) {
        expect(await runner.getRun(runId)).toMatchObject({
          status: "failed",
          errorMessage: "Workflow step failed (database error 28P01)",
        });
        const text = await persistedText(runId);
        expect(text).not.toContain(CANARY);
        expect(text).not.toContain("a@b.co");
        expect(text).not.toContain("db.internal");
      }
    });

    it("stores a lock timeout as its SQLSTATE after waiting at most 5 seconds", async () => {
      const runner = runnerWith();
      const { runId } = await startRollupExperimentLiftDaily(runner, {
        tenantId: tenantA,
        rollupDate: "2026-12-03",
      });
      const blocker = await db.pool.connect();
      try {
        await blocker.query("begin");
        await blocker.query("select 1 from convert.tenants where workspace_id = $1 for update", [
          tenantA,
        ]);
        const started = Date.now();
        await runner.claimAndProcessOne("test-worker");
        expect(Date.now() - started).toBeLessThan(10_000);
      } finally {
        await blocker.query("rollback");
        blocker.release();
      }
      expect(await runner.getRun(runId)).toMatchObject({
        status: "queued",
        errorMessage: "Workflow step failed (database error 55P03)",
      });
      await runner.runUntilIdle("test-worker");
      expect(await runner.getRun(runId)).toMatchObject({ status: "completed" });
    }, 20_000);
  });

  describe("survey export", () => {
    async function exportWith(
      sinkResult: () => Promise<{ exportRef: string }>,
      tenantId = tenantA,
    ): Promise<{ status?: string; errorMessage?: string | null; output?: unknown }> {
      const runner = runnerWith({ surveyExportSink: sinkResult });
      const { runId } = await startExportSurveyResponses(runner, {
        tenantId,
        surveyKey: "srv_ref",
        exportId: `exp-${randomUUID().slice(0, 8)}`,
      });
      await runner.runUntilIdle("test-worker");
      return (await runner.getRun(runId)) ?? {};
    }

    it.each([
      ["empty", ""],
      ["blank", "   "],
      ["over 256 characters", "r".repeat(257)],
      ["a bidi override", "ref‮exe"],
      ["a control character", "ref\u0000"],
      ["URL credentials", "https://user:hunter2@files.example.com/export.csv"],
      ["an email address", "jane.doe@example.com"],
      ["not a string", 42 as unknown as string],
    ])("fails an export whose sink returns a reference with %s", async (_label, exportRef) => {
      expect(await exportWith(async () => ({ exportRef }))).toMatchObject({
        status: "failed",
        errorMessage: "Survey export returned an invalid export reference",
      });
    });

    it("accepts an opaque reference up to 256 characters", async () => {
      const exportRef = `s3://exports/${"k".repeat(243)}`;
      expect(exportRef).toHaveLength(256);
      expect(await exportWith(async () => ({ exportRef }))).toMatchObject({
        status: "completed",
        output: { exported: 0, exportRef },
      });
    });

    it("refuses to export, and no-ops a rollup, for a tenant that is not active", async () => {
      const inactive = (await provisionPilotTenant(db.pool, "7103")).tenantId;
      await withTenantTransaction(db.pool, inactive, (client) =>
        client.query("update convert.tenants set status = 'uninstalled' where workspace_id = $1", [
          inactive,
        ]),
      );
      let called = false;
      expect(
        await exportWith(async () => {
          called = true;
          return { exportRef: "never" };
        }, inactive),
      ).toMatchObject({
        status: "failed",
        errorMessage: "Survey export refused: tenant is not active",
      });
      expect(called).toBe(false);
      const runner = runnerWith();
      const { runId } = await startRollupExperimentLiftDaily(runner, {
        tenantId: inactive,
        rollupDate: "2026-12-04",
      });
      await runner.runUntilIdle("test-worker");
      expect(await runner.getRun(runId)).toMatchObject({
        status: "completed",
        output: { experimentDays: 0 },
      });
    });

    it("exports exactly the cap, refuses one row more, and streams bounded pages to a page sink", async () => {
      const capped = (await provisionPilotTenant(db.pool, "7104")).tenantId;
      await withTenantTransaction(db.pool, capped, (client) =>
        client.query(
          `insert into convert.survey_responses (workspace_id, survey_key, order_id, selected_option_key, submitted_at)
           select $1, 'srv_cap', 'o' || lpad(g::text, 7, '0'), 'a',
                  timestamptz '2026-01-01 00:00:00+00' + ((g / 7) * interval '1 millisecond')
             from generate_series(1, $2::int) g`,
          [capped, SURVEY_EXPORT_MAX_ROWS],
        ),
      );
      const sent: number[] = [];
      const pages: SurveyExportPage[] = [];
      const completions: unknown[] = [];
      const run = async (exportId: string, paged: boolean) => {
        const runner = runnerWith({
          surveyExportSink: async ({ rows }) => {
            sent.push(rows.length);
            return { exportRef: `ref_${exportId}` };
          },
          surveyExportPageSink: paged
            ? {
                writePage: async (page) => {
                  pages.push(page);
                },
                complete: async (summary) => {
                  completions.push(summary);
                  return { exportRef: `paged_${exportId}` };
                },
              }
            : undefined,
        });
        const { runId } = await startExportSurveyResponses(runner, {
          tenantId: capped,
          surveyKey: "srv_cap",
          exportId,
        });
        await runner.runUntilIdle("test-worker");
        return runner.getRun(runId);
      };

      expect(await run("at-cap", false)).toMatchObject({
        status: "completed",
        output: { exported: SURVEY_EXPORT_MAX_ROWS, exportRef: "ref_at-cap" },
      });
      expect(sent).toEqual([SURVEY_EXPORT_MAX_ROWS]);

      expect(await run("paged-at-cap", true)).toMatchObject({
        status: "completed",
        output: { exported: SURVEY_EXPORT_MAX_ROWS, exportRef: "paged_paged-at-cap" },
      });
      expect(pages.map((p) => p.rows.length)).toEqual(Array(20).fill(5_000));
      expect(pages.map((p) => p.pageIndex)).toEqual([...Array(20).keys()]);
      const ordered: SurveyExportRow[] = pages.flatMap((p) => [...p.rows]);
      expect(new Set(ordered.map((r) => r.orderId)).size).toBe(SURVEY_EXPORT_MAX_ROWS);
      expect(ordered.map((r) => r.orderId)).toEqual(
        ordered
          .toSorted(
            (a, b) =>
              a.submittedAt.localeCompare(b.submittedAt) || (a.orderId < b.orderId ? -1 : 1),
          )
          .map((r) => r.orderId),
      );
      expect(completions).toEqual([
        {
          tenantId: capped,
          exportId: "paged-at-cap",
          surveyKey: "srv_cap",
          rowCount: SURVEY_EXPORT_MAX_ROWS,
          pageCount: 20,
        },
      ]);

      await withTenantTransaction(db.pool, capped, (client) =>
        client.query(
          `insert into convert.survey_responses (workspace_id, survey_key, order_id, selected_option_key)
           values ($1, 'srv_cap', 'o-overflow', 'a')`,
          [capped],
        ),
      );
      const tooLarge = `Survey export exceeds ${SURVEY_EXPORT_MAX_ROWS} rows; narrow the export`;
      pages.length = 0;
      expect(await run("over-cap", false)).toMatchObject({
        status: "failed",
        errorMessage: tooLarge,
      });
      expect(await run("paged-over-cap", true)).toMatchObject({
        status: "failed",
        errorMessage: tooLarge,
      });
      expect(sent).toEqual([SURVEY_EXPORT_MAX_ROWS]);
      expect(pages).toEqual([]);
    }, 60_000);

    async function seedResponses(
      tenantId: string,
      surveyKey: string,
      count: number,
    ): Promise<void> {
      await withTenantTransaction(db.pool, tenantId, (client) =>
        client.query(
          `insert into convert.survey_responses (workspace_id, survey_key, order_id, selected_option_key, submitted_at)
           select $1, $2, 'o' || lpad(g::text, 7, '0'), 'a',
                  timestamptz '2026-01-01 00:00:00+00' + ((g / 7) * interval '1 millisecond')
             from generate_series(1, $3::int) g`,
          [tenantId, surveyKey, count],
        ),
      );
    }

    async function pagedExport(
      tenantId: string,
      surveyKey: string,
      onPage: (page: SurveyExportPage) => Promise<void>,
    ) {
      const pages: SurveyExportPage[] = [];
      const completions: unknown[] = [];
      const runner = runnerWith({
        surveyExportPageSink: {
          writePage: async (page) => {
            pages.push(page);
            await onPage(page);
          },
          complete: async (summary) => {
            completions.push(summary);
            return { exportRef: "paged_ref" };
          },
        },
      });
      const { runId } = await startExportSurveyResponses(runner, {
        tenantId,
        surveyKey,
        exportId: `exp-${randomUUID().slice(0, 8)}`,
      });
      await runner.runUntilIdle("test-worker");
      return { run: await runner.getRun(runId), pages, completions };
    }

    it("fixes a paged export's rows up front, so a row committed mid-export neither breaks the cap nor shifts pages", async () => {
      const tenant = (await provisionPilotTenant(db.pool, "7105")).tenantId;
      await seedResponses(tenant, "srv_race", SURVEY_EXPORT_MAX_ROWS);
      let late = 0;
      const { run, pages, completions } = await pagedExport(tenant, "srv_race", async (page) => {
        if (page.pageIndex > 1) return;
        // Committed while the export runs, inside the exported window and past the pages already sent, where a
        // keyset page read would pick it up and push the export over the cap after pages had gone out.
        late++;
        await withTenantTransaction(db.pool, tenant, (client) =>
          client.query(
            `insert into convert.survey_responses (workspace_id, survey_key, order_id, selected_option_key, submitted_at)
             values ($1, 'srv_race', $2, 'a', timestamptz '2026-01-01 00:00:07+00')`,
            [tenant, `late-${late}`],
          ),
        );
      });
      expect(run).toMatchObject({
        status: "completed",
        output: { exported: SURVEY_EXPORT_MAX_ROWS, exportRef: "paged_ref" },
      });
      expect(late).toBe(2);
      expect(pages.map((p) => p.rows.length)).toEqual(Array(20).fill(5_000));
      const orderIds = pages.flatMap((p) => p.rows.map((r) => r.orderId));
      expect(new Set(orderIds).size).toBe(SURVEY_EXPORT_MAX_ROWS);
      expect(orderIds.some((id) => id.startsWith("late-"))).toBe(false);
      expect(completions).toMatchObject([{ rowCount: SURVEY_EXPORT_MAX_ROWS, pageCount: 20 }]);

      // Now over the cap: refused before the first page, however the rows arrived.
      const over = await pagedExport(tenant, "srv_race", async () => {});
      expect(over.run).toMatchObject({
        status: "failed",
        errorMessage: `Survey export exceeds ${SURVEY_EXPORT_MAX_ROWS} rows; narrow the export`,
      });
      expect(over.pages).toEqual([]);
      expect(over.completions).toEqual([]);
    }, 60_000);

    it.each([
      ["between pages", 5_001, 1],
      ["after the last page", 3, 1],
    ])(
      "stops a paged export when the tenant stops being active %s",
      async (_label, rows, pagesSent) => {
        const tenant = (await provisionPilotTenant(db.pool, `71${rows === 3 ? "06" : "07"}`))
          .tenantId;
        await seedResponses(tenant, "srv_stop", rows);
        const { run, pages, completions } = await pagedExport(tenant, "srv_stop", async () => {
          await withTenantTransaction(db.pool, tenant, (client) =>
            client.query(
              "update convert.tenants set status = 'uninstalled' where workspace_id = $1",
              [tenant],
            ),
          );
        });
        expect(run).toMatchObject({
          status: "failed",
          errorMessage: "Survey export refused: tenant is not active",
        });
        expect(pages.map((p) => p.pageIndex)).toEqual([...Array(pagesSent).keys()]);
        expect(completions).toEqual([]);
      },
      30_000,
    );

    it("leaves out a row erased mid-export", async () => {
      const tenant = (await provisionPilotTenant(db.pool, "7108")).tenantId;
      await seedResponses(tenant, "srv_erase", 5_002);
      const { run, pages, completions } = await pagedExport(tenant, "srv_erase", async (page) => {
        if (page.pageIndex !== 0) return;
        await withTenantTransaction(db.pool, tenant, (client) =>
          client.query("select convert.redact_customer_orders($1, $2)", [tenant, ["o0005002"]]),
        );
      });
      expect(run).toMatchObject({ status: "completed", output: { exported: 5_001 } });
      expect(pages.map((p) => p.rows.length)).toEqual([5_000, 1]);
      expect(pages[1]!.rows[0]!.orderId).toBe("o0005001");
      expect(completions).toMatchObject([{ rowCount: 5_001, pageCount: 2 }]);
    }, 30_000);
  });
});

/** The API's `lockPurchase`, then its row lock, a refreshed funnel row and a new step: an advancing purchase. */
async function advance(client: pg.PoolClient, tenantId: string, referenceId: string) {
  await client.query(
    "select pg_advisory_xact_lock(hashtextextended($1::uuid::text || ':' || $2, 0))",
    [tenantId, referenceId],
  );
  await client.query(
    "select 1 from convert.post_purchase_funnel_state where workspace_id = $1 and reference_id = $2 for update",
    [tenantId, referenceId],
  );
  await client.query(
    `update convert.post_purchase_funnel_state set current_step_key = 'step_2', updated_at = now()
      where workspace_id = $1 and reference_id = $2`,
    [tenantId, referenceId],
  );
  await client.query(
    `insert into convert.post_purchase_changeset_ledger (workspace_id, reference_id, funnel_key, step_key)
     values ($1, $2, 'funnel', 'step_2')`,
    [tenantId, referenceId],
  );
}

describe("post-purchase retention workflow", () => {
  let db: TestDb;
  let runner: PostgresWorkflowRunner;
  let shop = 7200;

  beforeAll(async () => {
    db = await createTestDb(6);
    runner = new PostgresWorkflowRunner({ sql: db.pool });
    registerConvertWorkflows(runner, {
      pool: db.pool,
      surveyExportSink: async () => ({ exportRef: "unused" }),
    });
  });

  afterAll(async () => {
    await db.drop();
  });

  async function tenant(status: "active" | "paused" | "uninstalled" = "active"): Promise<string> {
    const { tenantId } = await provisionPilotTenant(db.pool, String(shop++));
    if (status !== "active") {
      await db.pool.query("update convert.tenants set status = $2 where workspace_id = $1", [
        tenantId,
        status,
      ]);
    }
    return tenantId;
  }

  /** Seeds one purchase reference (the admin connection bypasses RLS). Ages are SQL intervals or null. */
  async function seed(
    tenantId: string,
    referenceId: string,
    funnelAge: string | null,
    ledgerAge: string | null,
    orderId: string | null = null,
  ): Promise<void> {
    if (funnelAge !== null) {
      await db.pool.query(
        `insert into convert.post_purchase_funnel_state
           (workspace_id, reference_id, funnel_key, current_step_key, step_started_at, order_id, created_at, updated_at)
         values ($1, $2, 'funnel', 'step_1', now() - $3::interval, $4, now() - $3::interval, now() - $3::interval)`,
        [tenantId, referenceId, funnelAge, orderId],
      );
    }
    if (ledgerAge !== null) {
      await db.pool.query(
        `insert into convert.post_purchase_changeset_ledger
           (workspace_id, reference_id, funnel_key, step_key, order_id, signed_at)
         values ($1, $2, 'funnel', 'step_1', $4, now() - $3::interval)`,
        [tenantId, referenceId, ledgerAge, orderId],
      );
    }
  }

  /** The five references every isolation test starts from: two expire, three keep a recent row. */
  async function seedMixed(tenantId: string): Promise<void> {
    await seed(tenantId, "expired-unlinked", "31 days", "31 days");
    await seed(tenantId, "expired-linked", "31 days", "31 days", "1001");
    await seed(tenantId, "recent", "2 hours", "2 hours");
    await seed(tenantId, "old-ledger-recent-funnel", "2 hours", "31 days");
    await seed(tenantId, "old-funnel-recent-ledger", "31 days", "2 hours");
  }

  async function refs(tenantId: string) {
    const res = await db.pool.query<{ funnel: string[] | null; ledger: string[] | null }>(
      `select (select array_agg(reference_id order by reference_id)
                 from convert.post_purchase_funnel_state where workspace_id = $1) as funnel,
              (select array_agg(reference_id order by reference_id)
                 from convert.post_purchase_changeset_ledger where workspace_id = $1) as ledger`,
      [tenantId],
    );
    return { funnel: res.rows[0]!.funnel ?? [], ledger: res.rows[0]!.ledger ?? [] };
  }

  const KEPT = ["old-funnel-recent-ledger", "old-ledger-recent-funnel", "recent"];
  const ALL = ["expired-linked", "expired-unlinked", ...KEPT];

  async function purge(input: Parameters<typeof startPurgeExpiredPostPurchaseState>[1]) {
    const { runId } = await startPurgeExpiredPostPurchaseState(runner, input);
    await runner.runUntilIdle("test-worker");
    return runner.getRun(runId);
  }

  /** One more ledger step for a purchase, signed `age` ago. */
  async function seedStep(tenantId: string, referenceId: string, stepKey: string, age: string) {
    await db.pool.query(
      `insert into convert.post_purchase_changeset_ledger (workspace_id, reference_id, funnel_key, step_key, signed_at)
       values ($1, $2, 'funnel', $3, now() - $4::interval)`,
      [tenantId, referenceId, stepKey, age],
    );
  }

  async function steps(tenantId: string): Promise<string[]> {
    const res = await db.pool.query<{ step: string }>(
      `select reference_id || ':' || step_key as step from convert.post_purchase_changeset_ledger
        where workspace_id = $1 order by reference_id, step_key`,
      [tenantId],
    );
    return res.rows.map((r) => r.step);
  }

  /** Session 1: an open tenant transaction that ran `work`, held until `release` commits it. */
  async function holdTenant(
    tenantId: string,
    work: (client: pg.PoolClient) => Promise<void>,
  ): Promise<{ release: () => Promise<void> }> {
    let entered!: () => void;
    let failed!: (error: unknown) => void;
    const inside = new Promise<void>((resolve, reject) => {
      entered = resolve;
      failed = reject;
    });
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const done = withTenantTransaction(db.pool, tenantId, async (client) => {
      await work(client);
      entered();
      await gate;
    }).catch((error: unknown) => {
      failed(error);
      throw error;
    });
    await inside;
    return {
      release: async () => {
        open();
        await done;
      },
    };
  }

  it("deletes only the caller's expired unlinked and linked rows, keeping recent references and other tenants", async () => {
    const [a, b] = [await tenant(), await tenant()];
    await seedMixed(a);
    await seedMixed(b);
    const before = Date.now();
    const run = await purge({ tenantId: a, runKey: "isolation" });
    expect(run).toMatchObject({
      workflowName: CONVERT_WORKFLOW_NAMES.purgeExpiredPostPurchaseState,
      status: "completed",
      output: {
        dryRun: false,
        retentionDays: 30,
        deletedFunnelRows: 2,
        deletedLedgerRows: 2,
        hasMore: false,
      },
    });
    const cutoff = Date.parse((run!.output as { cutoffIso: string }).cutoffIso);
    expect(Math.abs(cutoff - (before - 30 * 86_400_000))).toBeLessThan(60_000);
    expect(await refs(a)).toEqual({ funnel: KEPT, ledger: KEPT });
    expect(await refs(b)).toEqual({ funnel: ALL, ledger: ALL });
  });

  it("counts without deleting on a dry run", async () => {
    const t = await tenant();
    await seedMixed(t);
    expect(await purge({ tenantId: t, runKey: "dry", dryRun: true })).toMatchObject({
      status: "completed",
      output: { dryRun: true, deletedFunnelRows: 2, deletedLedgerRows: 2, hasMore: false },
    });
    expect(await refs(t)).toEqual({ funnel: ALL, ledger: ALL });
  });

  it("cleans up paused and uninstalled tenants too", async () => {
    for (const status of ["paused", "uninstalled"] as const) {
      const t = await tenant(status);
      await seedMixed(t);
      expect(await purge({ tenantId: t, runKey: `status-${status}` })).toMatchObject({
        status: "completed",
        output: { deletedFunnelRows: 2, deletedLedgerRows: 2 },
      });
      expect(await refs(t)).toEqual({ funnel: KEPT, ledger: KEPT });
    }
  });

  it("deletes at most batchLimit per table, oldest first, and reports hasMore", async () => {
    const t = await tenant();
    for (const days of [31, 32, 33]) await seed(t, `batch-${days}`, `${days} days`, `${days} days`);
    expect(
      await purge({ tenantId: t, runKey: "batch-dry", batchLimit: 2, dryRun: true }),
    ).toMatchObject({ output: { deletedFunnelRows: 2, deletedLedgerRows: 2, hasMore: true } });
    expect(await purge({ tenantId: t, runKey: "batch-1", batchLimit: 2 })).toMatchObject({
      output: { deletedFunnelRows: 2, deletedLedgerRows: 2, hasMore: true },
    });
    expect(await refs(t)).toEqual({ funnel: ["batch-31"], ledger: ["batch-31"] });
    expect(await purge({ tenantId: t, runKey: "batch-2", batchLimit: 2 })).toMatchObject({
      output: { deletedFunnelRows: 1, deletedLedgerRows: 1, hasMore: false },
    });
    expect(await refs(t)).toEqual({ funnel: [], ledger: [] });
  });

  it("honors retentionDays from the database clock", async () => {
    const t = await tenant();
    await seed(t, "ten-days", "10 days", "10 days");
    expect(await purge({ tenantId: t, runKey: "keep-10", retentionDays: 30 })).toMatchObject({
      output: { deletedFunnelRows: 0, deletedLedgerRows: 0 },
    });
    expect(await purge({ tenantId: t, runKey: "drop-10", retentionDays: 7 })).toMatchObject({
      output: { retentionDays: 7, deletedFunnelRows: 1, deletedLedgerRows: 1 },
    });
  });

  it("skips a purchase the API is advancing, on a dry run too, and never deletes its ledger", async () => {
    const t = await tenant();
    await seed(t, "busy", "31 days", "31 days");
    await seed(t, "free", "31 days", "31 days");
    const session = await holdTenant(t, (client) => advance(client, t, "busy"));
    try {
      const started = Date.now();
      expect(await purge({ tenantId: t, runKey: "busy-dry", dryRun: true })).toMatchObject({
        status: "completed",
        output: { deletedFunnelRows: 1, deletedLedgerRows: 1, hasMore: true },
      });
      expect(await purge({ tenantId: t, runKey: "busy" })).toMatchObject({
        status: "completed",
        output: { deletedFunnelRows: 1, deletedLedgerRows: 1, hasMore: true },
      });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await refs(t)).toEqual({ funnel: ["busy"], ledger: ["busy"] });
    } finally {
      await session.release();
    }
    expect(await purge({ tenantId: t, runKey: "busy-after" })).toMatchObject({
      output: { deletedFunnelRows: 0, deletedLedgerRows: 0, hasMore: false },
    });
    expect(await steps(t)).toEqual(["busy:step_1", "busy:step_2"]);
  });

  it("returns at once with hasMore while shop/redact holds the tenant, dry run or not", async () => {
    const t = await tenant();
    await seed(t, "expired", "31 days", "31 days");
    const session = await holdTenant(t, async (client) => {
      await client.query("select 1 from convert.tenants where workspace_id = $1 for update", [t]);
      await client.query(
        "select pg_advisory_xact_lock(hashtextextended('convert.post_purchase_tenant:' || $1::uuid::text, 0))",
        [t],
      );
    });
    try {
      const started = Date.now();
      for (const dryRun of [true, false]) {
        const run = await purge({ tenantId: t, runKey: `redacting-${dryRun}`, dryRun });
        expect(run).toMatchObject({ status: "completed" });
        expect(run!.output).toEqual({
          dryRun,
          retentionDays: 30,
          cutoffIso: expect.any(String),
          deletedFunnelRows: 0,
          deletedLedgerRows: 0,
          hasMore: true,
        });
      }
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(await refs(t)).toEqual({ funnel: ["expired"], ledger: ["expired"] });
    } finally {
      await session.release();
    }
    expect(await purge({ tenantId: t, runKey: "redacting-after" })).toMatchObject({
      output: { deletedFunnelRows: 1, deletedLedgerRows: 1, hasMore: false },
    });
  });

  it("skips a purchase while orders/create links it or customers/redact holds it, without a deadlock", async () => {
    const t = await tenant();
    for (const ref of ["linking", "redacting", "free"]) await seed(t, ref, "31 days", "31 days");
    await db.pool.query(
      `insert into convert.order_receipts
         (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at, checkout_token)
       values ($1, '7001', '[]', 100, 'USD', now(), 'redacting')`,
      [t],
    );
    const linking = await holdTenant(t, async (client) => {
      await client.query(
        "select convert.link_post_purchase_orders($1, array['linking'], array['9001'])",
        [t],
      );
    });
    const redacting = await holdTenant(t, async (client) => {
      await client.query("select convert.redact_customer_orders($1, array['7001'])", [t]);
    });
    try {
      expect(await purge({ tenantId: t, runKey: "held" })).toMatchObject({
        status: "completed",
        output: { deletedFunnelRows: 1, deletedLedgerRows: 1, hasMore: true },
      });
      expect(await refs(t)).toEqual({
        funnel: ["linking", "redacting"],
        ledger: ["linking", "redacting"],
      });
    } finally {
      await linking.release();
      await redacting.release();
    }
    // Linking refreshed its funnel row, so that purchase is live again; the redaction removed the other.
    expect(await purge({ tenantId: t, runKey: "held-after" })).toMatchObject({
      output: { deletedFunnelRows: 0, deletedLedgerRows: 0, hasMore: false },
    });
    expect(await refs(t)).toEqual({ funnel: ["linking"], ledger: ["linking"] });
  });

  it("checks a purchase again under its lock, so a step the API commits after the scan keeps it", async () => {
    const t = await tenant();
    await seed(t, "raced", "31 days", "31 days");
    // The API commits an advance after the scan read the purchase as expired, just before the purge locks it.
    let fired = false;
    const racingPool = new Proxy(db.pool, {
      get(target, prop) {
        if (prop === "connect") {
          return async () => {
            const client = await target.connect();
            const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
            return new Proxy(client, {
              get(inner, key) {
                if (key === "query") {
                  return async (...args: unknown[]) => {
                    if (!fired && String(args[0]).includes("pg_try_advisory_xact_lock")) {
                      fired = true;
                      await withTenantTransaction(db.pool, t, (other) =>
                        advance(other, t, "raced"),
                      );
                    }
                    return query(...args);
                  };
                }
                const value: unknown = Reflect.get(inner, key);
                return typeof value === "function" ? value.bind(inner) : value;
              },
            });
          };
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const racing = new PostgresWorkflowRunner({ sql: db.pool });
    registerConvertWorkflows(racing, {
      pool: racingPool,
      surveyExportSink: async () => ({ exportRef: "unused" }),
    });
    const { runId } = await startPurgeExpiredPostPurchaseState(racing, {
      tenantId: t,
      runKey: "raced",
    });
    await racing.runUntilIdle("test-worker");
    expect(fired).toBe(true);
    expect(await racing.getRun(runId)).toMatchObject({
      status: "completed",
      output: { deletedFunnelRows: 0, deletedLedgerRows: 0, hasMore: false },
    });
    expect(await steps(t)).toEqual(["raced:step_1", "raced:step_2"]);
  });

  /**
   * A runner whose purge transaction calls `beforeLock(reference)` just before it tries each purchase's lock, after
   * the scan read the purchase as expired.
   */
  function racingRunner(
    beforeLock: (referenceId: string) => Promise<void>,
  ): PostgresWorkflowRunner {
    const racingPool = new Proxy(db.pool, {
      get(target, prop) {
        if (prop === "connect") {
          return async () => {
            const client = await target.connect();
            const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
            return new Proxy(client, {
              get(inner, key) {
                if (key === "query") {
                  return async (...args: unknown[]) => {
                    if (String(args[0]).includes("pg_try_advisory_xact_lock")) {
                      await beforeLock(String((args[1] as unknown[])[1]));
                    }
                    return query(...args);
                  };
                }
                const value: unknown = Reflect.get(inner, key);
                return typeof value === "function" ? value.bind(inner) : value;
              },
            });
          };
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const racing = new PostgresWorkflowRunner({ sql: db.pool });
    registerConvertWorkflows(racing, {
      pool: racingPool,
      surveyExportSink: async () => ({ exportRef: "unused" }),
    });
    return racing;
  }

  /** Commits a refresh of `refreshed` the first time the purge reaches it, as the API would after the scan. */
  async function purgeRacing(
    t: string,
    refreshed: string,
    input: { runKey: string; batchLimit: number; dryRun: boolean },
  ) {
    let fired = false;
    const racing = racingRunner(async (referenceId) => {
      if (fired || referenceId !== refreshed) return;
      fired = true;
      await db.pool.query(
        `update convert.post_purchase_funnel_state set updated_at = now()
          where workspace_id = $1 and reference_id = $2`,
        [t, refreshed],
      );
    });
    const { runId } = await startPurgeExpiredPostPurchaseState(racing, { tenantId: t, ...input });
    await racing.runUntilIdle("test-worker");
    expect(fired).toBe(true);
    return racing.getRun(runId);
  }

  for (const dryRun of [true, false]) {
    it(`with batchLimit 1 takes A and reports hasMore = false when B is refreshed after the scan (dryRun ${dryRun})`, async () => {
      const t = await tenant();
      await seed(t, "a", "40 days", "40 days");
      await seed(t, "b", "35 days", "35 days");
      expect(
        await purgeRacing(t, "b", { runKey: `refresh-1-${dryRun}`, batchLimit: 1, dryRun }),
      ).toMatchObject({
        status: "completed",
        output: { dryRun, deletedFunnelRows: 1, deletedLedgerRows: 1, hasMore: false },
      });
      expect(await refs(t)).toEqual(
        dryRun ? { funnel: ["a", "b"], ledger: ["a", "b"] } : { funnel: ["b"], ledger: ["b"] },
      );
    });

    it(`with batchLimit 2 takes A and C together when B, which would overflow, is refreshed after the scan (dryRun ${dryRun})`, async () => {
      const t = await tenant();
      await seed(t, "a", "40 days", "40 days");
      // B's two ledger steps would end a batch of 2 after A, had the scanned counts decided the boundary.
      await seed(t, "b", "35 days", "35 days");
      await seedStep(t, "b", "step_2", "35 days");
      await seed(t, "c", "32 days", "32 days");
      expect(
        await purgeRacing(t, "b", { runKey: `refresh-2-${dryRun}`, batchLimit: 2, dryRun }),
      ).toMatchObject({
        status: "completed",
        output: { dryRun, deletedFunnelRows: 2, deletedLedgerRows: 2, hasMore: false },
      });
      expect(await steps(t)).toEqual(
        dryRun ? ["a:step_1", "b:step_1", "b:step_2", "c:step_1"] : ["b:step_1", "b:step_2"],
      );
    });
  }

  it("skips a purchase customers/redact holds by its order id alone, with no receipt, dry run or not", async () => {
    const t = await tenant();
    await seed(t, "by-order", "31 days", "31 days", "7001");
    await seed(t, "7001", "31 days", "31 days");
    await seed(t, "free", "31 days", "31 days");
    const redacting = await holdTenant(t, async (client) => {
      await client.query("select convert.redact_customer_orders($1, array['7001'])", [t]);
    });
    try {
      const started = Date.now();
      for (const dryRun of [true, false]) {
        expect(await purge({ tenantId: t, runKey: `order-only-${dryRun}`, dryRun })).toMatchObject({
          status: "completed",
          output: { dryRun, deletedFunnelRows: 1, deletedLedgerRows: 1, hasMore: true },
        });
      }
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await refs(t)).toEqual({ funnel: ["7001", "by-order"], ledger: ["7001", "by-order"] });
    } finally {
      await redacting.release();
    }
    expect(await refs(t)).toEqual({ funnel: [], ledger: [] });
  });

  it("runs alongside overlapping customers/redact calls without a deadlock and erases each purchase once", async () => {
    const t = await tenant();
    await db.pool.query(
      `insert into convert.order_receipts
         (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at, checkout_token, order_token)
       values ($1, '7001', '[]', 100, 'USD', now(), 'tok-1', 'otok-1'),
              ($1, '7002', '[]', 100, 'USD', now(), 'tok-2', null)`,
      [t],
    );
    await seed(t, "tok-1", "40 days", "40 days");
    await seed(t, "otok-1", null, "40 days");
    await seed(t, "tok-2", "40 days", "40 days", "7001");
    await seed(t, "7002", "40 days", "40 days");
    await seed(t, "by-7003", "40 days", "40 days", "7003");
    await seed(t, "free", "40 days", "40 days");
    await seed(t, "live", "1 hour", "1 hour");
    const first = await holdTenant(t, async (client) => {
      await client.query("select convert.redact_customer_orders($1, array['7001', '7002'])", [t]);
    });
    const second = withTenantTransaction(
      db.pool,
      t,
      (client) =>
        client.query("select convert.redact_customer_orders($1, array['7002', '7003'])", [t]),
      { lockTimeoutMs: 10_000 },
    );
    try {
      const started = Date.now();
      // The second redaction still waits behind the first, so only by-7003 and free are free to purge.
      expect(await purge({ tenantId: t, runKey: "overlap" })).toMatchObject({
        status: "completed",
        output: { deletedFunnelRows: 2, deletedLedgerRows: 2, hasMore: true },
      });
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await first.release();
    }
    await second;
    expect(await refs(t)).toEqual({ funnel: ["live"], ledger: ["live"] });
    expect(await purge({ tenantId: t, runKey: "overlap-after" })).toMatchObject({
      output: { deletedFunnelRows: 0, deletedLedgerRows: 0, hasMore: false },
    });
  });

  it("keeps a purchase whole when one of its ledger steps is recent", async () => {
    const t = await tenant();
    await seed(t, "no-funnel", null, "40 days");
    await seedStep(t, "no-funnel", "step_2", "2 hours");
    await seed(t, "old-funnel", "40 days", "40 days");
    await seedStep(t, "old-funnel", "step_2", "2 hours");
    expect(await purge({ tenantId: t, runKey: "mixed-steps" })).toMatchObject({
      output: { deletedFunnelRows: 0, deletedLedgerRows: 0, hasMore: false },
    });
    expect(await steps(t)).toEqual([
      "no-funnel:step_1",
      "no-funnel:step_2",
      "old-funnel:step_1",
      "old-funnel:step_2",
    ]);
  });

  it("never splits a purchase when its funnel row and ledger rows sort differently", async () => {
    const t = await tenant();
    await seed(t, "a", "50 days", "31 days");
    await seed(t, "b", "31 days", "45 days");
    expect(await purge({ tenantId: t, runKey: "order-1", batchLimit: 1 })).toMatchObject({
      output: { deletedFunnelRows: 1, deletedLedgerRows: 1, hasMore: true },
    });
    expect(await refs(t)).toEqual({ funnel: ["b"], ledger: ["b"] });
  });

  it("stops before a multi-step purchase that would overflow the batch", async () => {
    const t = await tenant();
    for (const [ref, age] of [
      ["a", "40 days"],
      ["b", "35 days"],
    ] as const) {
      await seed(t, ref, age, age);
      await seedStep(t, ref, "step_2", age);
    }
    for (const dryRun of [true, false]) {
      expect(
        await purge({ tenantId: t, runKey: `boundary-${dryRun}`, batchLimit: 3, dryRun }),
      ).toMatchObject({
        output: { dryRun, deletedFunnelRows: 1, deletedLedgerRows: 2, hasMore: true },
      });
    }
    expect(await steps(t)).toEqual(["b:step_1", "b:step_2"]);
    expect((await refs(t)).funnel).toEqual(["b"]);
    // The first purchase always goes whole, even past a batch of 1.
    expect(await purge({ tenantId: t, runKey: "boundary-first", batchLimit: 1 })).toMatchObject({
      output: { deletedFunnelRows: 1, deletedLedgerRows: 2, hasMore: false },
    });
  });

  it("reports hasMore = false when a batch exactly empties the expired purchases, dry run or not", async () => {
    const t = await tenant();
    await seed(t, "x", "31 days", "31 days");
    await seed(t, "y", "32 days", "32 days");
    await seed(t, "live", "1 hour", "1 hour");
    for (const dryRun of [true, false]) {
      expect(
        await purge({ tenantId: t, runKey: `exact-${dryRun}`, batchLimit: 2, dryRun }),
      ).toMatchObject({
        output: { dryRun, deletedFunnelRows: 2, deletedLedgerRows: 2, hasMore: false },
      });
    }
    expect(await refs(t)).toEqual({ funnel: ["live"], ledger: ["live"] });
  });

  it("never deletes a second batch when a run is reclaimed after its purge committed", async () => {
    const t = await tenant();
    await seed(t, "first", "40 days", "40 days");
    await seed(t, "second", "35 days", "35 days");
    // Worker A dies after the purge transaction commits, before the step checkpoint is written.
    let crashed = false;
    const crashingSql = {
      query: async (text: string, params?: unknown[]) => {
        if (crashed) throw new Error("worker A is gone");
        if (/update workflow_steps\s+set status = 'completed'/i.test(text)) {
          crashed = true;
          throw new Error("worker A is gone");
        }
        return db.pool.query(text, params);
      },
    } as unknown as pg.Pool;
    const workerA = new PostgresWorkflowRunner({ sql: crashingSql });
    registerConvertWorkflows(workerA, {
      pool: db.pool,
      surveyExportSink: async () => ({ exportRef: "unused" }),
    });
    const { runId } = await startPurgeExpiredPostPurchaseState(runner, {
      tenantId: t,
      runKey: "crash",
      batchLimit: 1,
    });
    await expect(workerA.claimAndProcessOne("worker-a")).rejects.toThrow("worker A is gone");
    expect(await refs(t)).toEqual({ funnel: ["second"], ledger: ["second"] });

    // Its lease expires and worker B reclaims the run.
    await db.pool.query(
      "update workflow_runs set lease_expires_at = now() - interval '1 second' where run_id = $1",
      [runId],
    );
    expect(await runner.reclaimExpiredLeases()).toBe(1);
    await runner.runUntilIdle("worker-b");
    expect(await runner.getRun(runId)).toMatchObject({ status: "unknown_interrupted" });
    expect(await refs(t)).toEqual({ funnel: ["second"], ledger: ["second"] });
  });

  it("stores only a static message for invalid input, never a caller's property name", async () => {
    const t = await tenant();
    const { runId } = await runner.start({
      workspaceId: t,
      workflowName: CONVERT_WORKFLOW_NAMES.purgeExpiredPostPurchaseState,
      idempotencyKey: "unknown-key",
      input: { tenantId: t, runKey: "k", secret_caller_key: 1 },
    });
    await runner.runUntilIdle("test-worker");
    const run = await runner.getRun(runId);
    expect(run).toMatchObject({
      status: "failed",
      errorMessage: "Invalid purge_expired_post_purchase_state input",
    });
    const stored = await db.pool.query<{ error_message: string }>(
      "select error_message from workflow_runs where run_id = $1",
      [runId],
    );
    expect(stored.rows[0]!.error_message).not.toContain("secret_caller_key");
    await expect(
      startPurgeExpiredPostPurchaseState(runner, {
        tenantId: t,
        runKey: "k",
        secret_caller_key: 1,
      } as never),
    ).rejects.toThrow(new WorkflowFailure("Invalid purge_expired_post_purchase_state input"));
  });

  it("counts retentionDays in elapsed hours across a spring-forward change", async () => {
    const t = await tenant();
    await seed(t, "23h30", "23 hours 30 minutes", "23 hours 30 minutes");
    await seed(t, "25h", "25 hours", "25 hours");
    // A session zone whose spring-forward was two to three hours ago: one calendar day back is 23 elapsed hours.
    const change = new Date(Date.now() - 2 * 3_600_000);
    const day = Math.floor(
      (change.getTime() - Date.UTC(change.getUTCFullYear(), 0, 1)) / 86_400_000,
    );
    const zone = `XST0XDT,${day}/${change.getUTCHours()},${(day + 180) % 365}/${change.getUTCHours()}`;
    const zoned = new TestPool({
      connectionString: db.connectionString,
      max: 2,
      options: `-c timezone=${zone}`,
    });
    try {
      const shrunk = await zoned.query<{ hours: number }>(
        "select (extract(epoch from now() - (now() - make_interval(days => 1))) / 3600)::int as hours",
      );
      expect(shrunk.rows[0]!.hours).toBe(23);
      const dst = new PostgresWorkflowRunner({ sql: db.pool });
      registerConvertWorkflows(dst, {
        pool: zoned,
        surveyExportSink: async () => ({ exportRef: "unused" }),
      });
      const before = Date.now();
      const { runId } = await startPurgeExpiredPostPurchaseState(dst, {
        tenantId: t,
        runKey: "dst",
        retentionDays: 1,
      });
      await dst.runUntilIdle("test-worker");
      const run = await dst.getRun(runId);
      expect(run).toMatchObject({
        status: "completed",
        output: { deletedFunnelRows: 1, deletedLedgerRows: 1 },
      });
      const cutoff = Date.parse((run!.output as { cutoffIso: string }).cutoffIso);
      expect(Math.abs(cutoff - (before - 86_400_000))).toBeLessThan(60_000);
      expect(await refs(t)).toEqual({ funnel: ["23h30"], ledger: ["23h30"] });
    } finally {
      await zoned.end();
    }
  });

  it("refuses invalid input, another tenant's rows and an unknown tenant with static messages", async () => {
    for (const bad of [
      { retentionDays: 0 },
      { retentionDays: 366 },
      { batchLimit: 0 },
      { batchLimit: 10_001 },
      { runKey: "Not A Key" },
    ]) {
      await expect(
        startPurgeExpiredPostPurchaseState(runner, {
          tenantId: randomUUID(),
          runKey: "k",
          ...bad,
        }),
      ).rejects.toBeInstanceOf(WorkflowFailure);
    }

    const [a, b] = [await tenant(), await tenant()];
    await seedMixed(b);
    const { runId } = await runner.start({
      workspaceId: a,
      workflowName: CONVERT_WORKFLOW_NAMES.purgeExpiredPostPurchaseState,
      idempotencyKey: "cross-tenant",
      input: { tenantId: b, runKey: "cross" },
    });
    await runner.runUntilIdle("test-worker");
    expect(await runner.getRun(runId)).toMatchObject({
      status: "failed",
      errorMessage: "Invalid workflow input: tenantId does not match the run's workspace",
    });
    expect(await refs(b)).toEqual({ funnel: ALL, ledger: ALL });

    expect(await purge({ tenantId: randomUUID(), runKey: "ghost" })).toMatchObject({
      status: "failed",
      errorMessage: "Post-purchase retention refused: unknown tenant",
    });
  });
});

describe("migration 0015 over workflow tables a worker created first", () => {
  let admin: pg.Client;
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  const name = `s4_legacy_${randomBytes(6).toString("hex")}`;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: inject("pgAdminUrl") });
    // A lost connection still rejects the next admin query; this only stops a close race from being unhandled.
    admin.on("error", () => {});
    await admin.connect();
    await admin.query(`create database ${name}`);
    const url = new URL(inject("pgAdminUrl"));
    url.pathname = `/${name}`;
    pool = new TestPool({ connectionString: url.toString(), max: 2 });
    workerPool = new TestPool({
      connectionString: url.toString(),
      max: 1,
      options: "-c role=convert_workflow_worker",
    });
  });

  afterAll(async () => {
    await workerPool.end();
    await pool.end();
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  });

  it("keeps existing runs, forces RLS, and lets a non-owner worker start afterwards", async () => {
    await ensureWorkflowSchema(pool);
    const runId = randomUUID();
    await pool.query(
      `insert into workflow_runs (run_id, workspace_id, workflow_name, idempotency_key, status)
       values ($1, 'ws', 'probe', 'k', 'queued')`,
      [runId],
    );
    await migrate(pool);
    expect((await pool.query("select run_id from public.workflow_runs")).rows).toEqual([
      { run_id: runId },
    ]);
    const forced = await pool.query<{ relname: string; forced: boolean }>(
      `select relname, relforcerowsecurity as forced from pg_class
        where oid = any(array['public.workflow_runs', 'public.workflow_steps', 'public.workflow_signals']::regclass[])
        order by relname`,
    );
    expect(forced.rows.every((r) => r.forced)).toBe(true);

    // The kit's own DDL needs table ownership, which the worker role does not have.
    await expect(workerPool.query(WORKFLOW_KIT_MIGRATION_SQL)).rejects.toMatchObject({
      code: "42501",
    });
    await expect(ensureWorkflowSchema(workerPool)).resolves.toBeUndefined();
    const seen = await workerPool.query("select run_id from workflow_runs");
    expect(seen.rows).toEqual([{ run_id: runId }]);
  });

  it("skips the kit's DDL only when all three tables exist with RLS enabled and forced", async () => {
    for (const change of [
      "alter table public.workflow_signals no force row level security",
      "alter table public.workflow_steps disable row level security",
    ]) {
      await pool.query(change);
      // Not ready: the kit's DDL runs, and the worker role, which does not own the tables, fails loudly.
      await expect(ensureWorkflowSchema(workerPool)).rejects.toMatchObject({ code: "42501" });
      await pool.query(
        "alter table public.workflow_signals force row level security; alter table public.workflow_steps enable row level security",
      );
      await expect(ensureWorkflowSchema(workerPool)).resolves.toBeUndefined();
    }
  });
});
