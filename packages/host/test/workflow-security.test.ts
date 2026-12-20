import { randomBytes, randomUUID } from "node:crypto";
import { migrate, withTenantTransaction } from "@archwayai/convert-db";
import { PostgresWorkflowRunner, WORKFLOW_KIT_MIGRATION_SQL } from "@archwayai/workflow-kit";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import {
  cancelTenantWorkflowRun,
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
        await blocker.query("select 1 from convert.tenants where tenant_id = $1 for update", [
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
        client.query("update convert.tenants set status = 'uninstalled' where tenant_id = $1", [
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
          `insert into convert.survey_responses (tenant_id, survey_key, order_id, selected_option_key, submitted_at)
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
          `insert into convert.survey_responses (tenant_id, survey_key, order_id, selected_option_key)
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
          `insert into convert.survey_responses (tenant_id, survey_key, order_id, selected_option_key, submitted_at)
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
            `insert into convert.survey_responses (tenant_id, survey_key, order_id, selected_option_key, submitted_at)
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
            client.query("update convert.tenants set status = 'uninstalled' where tenant_id = $1", [
              tenant,
            ]),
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

describe("migration 0015 over workflow tables a worker created first", () => {
  let admin: pg.Client;
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  const name = `s4_legacy_${randomBytes(6).toString("hex")}`;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: inject("pgAdminUrl") });
    await admin.connect();
    await admin.query(`create database ${name}`);
    const url = new URL(inject("pgAdminUrl"));
    url.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: url.toString(), max: 2 });
    workerPool = new pg.Pool({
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
