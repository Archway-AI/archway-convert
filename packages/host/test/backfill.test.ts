import { provisionTenant, withTenantTransaction } from "@archwayai/convert-db";
import { PostgresWorkflowRunner } from "@archwayai/workflow-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb, type TestDb } from "../../db/test/support/db.ts";
import {
  ensureWorkflowSchema,
  registerConvertWorkflows,
  startBackfillSurveyOrderMetafields,
  type BackfillSurveyMetafieldsInput,
  type ConvertHostPort,
} from "../src/index.ts";
import { createInMemoryHostPort } from "../src/testing.ts";

describe("survey order metafield backfill (workflow-kit PG18)", () => {
  let db: TestDb;
  let tenantId: string;
  let runner: PostgresWorkflowRunner;
  const write = vi.fn<ConvertHostPort["writeOrderMetafield"]>();

  function makeRunner(hostPort?: ConvertHostPort) {
    const worker = new PostgresWorkflowRunner({ sql: db.pool });
    registerConvertWorkflows(worker, {
      pool: db.pool,
      hostPort,
      surveyExportSink: async () => ({ exportRef: "unused" }),
    });
    return worker;
  }

  async function provision(shopId: string) {
    const { tenantId: id } = await provisionTenant(db.pool, {
      tenantKey: `shop:shopify:shopify:${shopId}`,
      host: "shopify",
      deployment: "shopify",
      shopId,
    });
    await withTenantTransaction(db.pool, id, (client) =>
      client.query(
        `insert into convert.survey_questions
       (tenant_id, key, prompt, options_json, metafield_namespace, metafield_key)
       values ($1, 'survey', 'Source?', '[]', 'example', 'source'),
              ($1, 'second', 'Other?', '[]', 'example', 'other')`,
        [id],
      ),
    );
    return id;
  }

  beforeEach(async () => {
    db = await createTestDb();
    await ensureWorkflowSchema(db.pool);
    tenantId = await provision("101");
    write.mockReset().mockResolvedValue({ status: "written" });
    runner = makeRunner({ ...createInMemoryHostPort(), writeOrderMetafield: write });
  });

  afterEach(async () => db.drop());

  async function seed(
    orderId: string,
    status: string,
    { tenant = tenantId, survey = "survey", answer = "other", at = "2020-01-01T00:00:00Z" } = {},
  ) {
    await withTenantTransaction(db.pool, tenant, (client) =>
      client.query(
        `insert into convert.survey_responses
       (tenant_id, survey_key, order_id, selected_option_key, other_text, metafield_status, submitted_at)
       values ($1, $2, $3, $4, 'private answer', $5, $6)`,
        [tenant, survey, orderId, answer, status, at],
      ),
    );
  }

  async function rows(tenant = tenantId) {
    return withTenantTransaction(
      db.pool,
      tenant,
      async (client) =>
        (
          await client.query(
            `select order_id, metafield_status, approval_request_id, metafield_written_at, xmin::text
       from convert.survey_responses order by order_id`,
          )
        ).rows,
    );
  }

  async function run(input: Omit<BackfillSurveyMetafieldsInput, "tenantId">, worker = runner) {
    const { runId } = await startBackfillSurveyOrderMetafields(worker, { tenantId, ...input });
    await worker.runUntilIdle(input.runKey);
    const record = await worker.getRun(runId);
    expect(record?.status, record?.errorMessage ?? "").toBe("completed");
    return record?.output;
  }

  it("does a read-only dry run and stores only aggregate results", async () => {
    await seed("101", "failed");
    await seed("102", "pending");
    await seed("103", "written");
    const before = await rows();
    const input = { tenantId, runKey: "preview", dryRun: true };
    const started = await startBackfillSurveyOrderMetafields(runner, input);
    const output = await run(input);
    expect(output).toEqual({
      dryRun: true,
      scanned: 2,
      claimed: 0,
      written: 0,
      pendingApproval: 0,
      failed: 0,
      skipped: 0,
    });
    expect(await startBackfillSurveyOrderMetafields(runner, input)).toEqual({
      created: false,
      runId: started.runId,
    });
    expect(await run({ ...input, runKey: "offline" }, makeRunner())).toEqual(output);
    expect(await rows()).toEqual(before);
    expect(write).not.toHaveBeenCalled();
    const step = await db.pool.query(
      "select side_effect, output_json from workflow_steps where run_id = $1",
      [started.runId],
    );
    expect(step.rows).toEqual([{ side_effect: true, output_json: output }]);
  });

  it("recovers only stale or failed submissions for the tenant and never retries settled writes", async () => {
    const other = await provision("102");
    await seed("101", "failed", { tenant: other });
    const foreign = await rows(other);
    await seed("101", "failed");
    await seed("102", "pending");
    await seed("103", "pending", { at: new Date().toISOString() });
    await seed("104", "written");
    await seed("105", "pending_approval");
    await seed("106", "failed", { survey: "removed" });
    write
      .mockResolvedValueOnce({ status: "written" })
      .mockResolvedValueOnce({ status: "pending_approval", requestId: "approval" });
    expect(await run({ runKey: "first" })).toEqual({
      dryRun: false,
      scanned: 2,
      claimed: 2,
      written: 1,
      pendingApproval: 1,
      failed: 0,
      skipped: 0,
    });
    expect(await run({ runKey: "second" })).toMatchObject({ scanned: 0, written: 0 });
    expect(write.mock.calls).toEqual(
      ["101", "102"].map((orderId) => [
        {
          tenantId,
          orderId,
          namespace: "example",
          key: "source",
          value: "other",
          type: "single_line_text_field",
        },
      ]),
    );
    expect((await rows()).slice(0, 2)).toMatchObject([
      {
        order_id: "101",
        metafield_status: "written",
        metafield_written_at: expect.any(Date),
        approval_request_id: null,
      },
      {
        order_id: "102",
        metafield_status: "pending_approval",
        metafield_written_at: null,
        approval_request_id: "approval",
      },
    ]);
    expect(await rows(other)).toEqual(foreign);
  });

  it("persists host failures and refuses malformed or sensitive keys without forwarding free text", async () => {
    await seed("101", "failed");
    await seed("102", "failed");
    await seed("103", "failed", { answer: "other\nprivate" });
    await seed("104", "failed", { answer: "123-45-6789" });
    write
      .mockResolvedValueOnce({ status: "failed", reason: "refused" })
      .mockRejectedValueOnce(new Error("offline"));
    expect(await run({ runKey: "errors" })).toMatchObject({ claimed: 4, failed: 4, written: 0 });
    expect(write).toHaveBeenCalledTimes(2);
    expect((await rows()).map((row) => row.metafield_status)).toEqual(Array(4).fill("failed"));
    expect(await run({ runKey: "retry" })).toMatchObject({ claimed: 4, failed: 2, written: 2 });
  });

  it("applies inclusive date and survey filters before limiting in submission and order ID order", async () => {
    await seed("100", "failed", { at: "2019-12-31T23:59:59Z" });
    await seed("101", "failed", { survey: "second" });
    await seed("103", "failed");
    await seed("102", "failed");
    await seed("104", "failed", { at: "2020-01-02T00:00:00Z" });
    await seed("105", "failed", { at: "2020-01-02T00:00:01Z" });
    const range = {
      surveyKey: "survey",
      sinceIso: "2020-01-01T01:00:00+01:00",
      untilIso: "2020-01-02T00:00:00Z",
    };
    expect(await run({ runKey: "one", ...range, limit: 1 })).toMatchObject({
      scanned: 1,
      written: 1,
    });
    expect(await run({ runKey: "rest", ...range })).toMatchObject({ scanned: 2, written: 2 });
    expect(write.mock.calls.map(([arg]) => arg.orderId)).toEqual(["102", "103", "104"]);
  });

  it("skips a locked response and continues to the next one", async () => {
    await seed("101", "failed");
    await seed("102", "failed");
    await withTenantTransaction(db.pool, tenantId, async (client) => {
      await client.query(
        "select 1 from convert.survey_responses where order_id = '101' for update",
      );
      expect(await run({ runKey: "locked" })).toMatchObject({
        scanned: 2,
        claimed: 1,
        written: 1,
        skipped: 1,
      });
    });
    expect(write.mock.calls.map(([arg]) => arg.orderId)).toEqual(["102"]);
  });

  it("commits before the host call and fences competing or expired claims", async () => {
    await seed("101", "failed");
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    write.mockImplementationOnce(async () => {
      await paused;
      return { status: "written" };
    });
    const first = run({ runKey: "first" });
    try {
      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
      expect(await rows()).toMatchObject([{ metafield_status: "pending" }]);
      expect(await run({ runKey: "competing" })).toMatchObject({ scanned: 0 });
      await withTenantTransaction(db.pool, tenantId, (client) =>
        client.query(
          "update convert.survey_responses set metafield_claimed_at = now() - interval '5 minutes'",
        ),
      );
      expect(await run({ runKey: "default" })).toMatchObject({ scanned: 0 });
      write.mockResolvedValueOnce({ status: "pending_approval", requestId: "newer" });
      expect(await run({ runKey: "recover", stalePendingMinutes: 1 })).toMatchObject({
        pendingApproval: 1,
      });
    } finally {
      release();
    }
    expect(await first).toMatchObject({ claimed: 1, skipped: 1, written: 0 });
    expect(await rows()).toMatchObject([
      { metafield_status: "pending_approval", approval_request_id: "newer" },
    ]);
  });

  it("rejects invalid requests and requires a host for live runs", async () => {
    for (const invalid of [
      { limit: 0 },
      { limit: 501 },
      { stalePendingMinutes: 0 },
      { stalePendingMinutes: 1441 },
      { sinceIso: "2020-01-01T12:00:00" },
      { sinceIso: "0000-01-01T00:00:00Z" },
      { sinceIso: "2020-01-02T00:00:00Z", untilIso: "2020-01-01T00:00:00Z" },
      { runKey: "bad key" },
      { extra: true },
    ]) {
      await expect(
        startBackfillSurveyOrderMetafields(runner, { tenantId, runKey: "invalid", ...invalid }),
      ).rejects.toThrow(/Invalid workflow input/);
    }
    const offline = makeRunner();
    await startBackfillSurveyOrderMetafields(offline, { tenantId, runKey: "offline" });
    expect(await offline.claimAndProcessOne("worker")).toMatchObject({
      status: "failed",
      errorMessage: expect.stringContaining("hostPort"),
    });
  });

  it("skips paused tenants and bounds poison-pill retries via maxAttempts", async () => {
    await seed("101", "failed", { answer: "123-45-6789" });
    await seed("102", "failed");
    await db.pool.query("update convert.tenants set status = 'paused' where tenant_id = $1", [
      tenantId,
    ]);
    expect(await run({ runKey: "paused" })).toMatchObject({ scanned: 0, claimed: 0, written: 0 });
    expect(write).not.toHaveBeenCalled();

    await db.pool.query("update convert.tenants set status = 'active' where tenant_id = $1", [
      tenantId,
    ]);
    // Poison pill fails on attempt 1 with limit=1, then recoverable row 102 runs ahead on next run!
    expect(await run({ runKey: "pill1", limit: 1, maxAttempts: 1 })).toMatchObject({
      scanned: 1,
      claimed: 1,
      failed: 1,
      written: 0,
    });
    expect(await run({ runKey: "pill2", limit: 1, maxAttempts: 1 })).toMatchObject({
      scanned: 1,
      claimed: 1,
      failed: 0,
      written: 1,
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]?.[0]).toMatchObject({ orderId: "102" });
  });
});
