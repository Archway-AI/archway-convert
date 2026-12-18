import { withTenantTransaction } from "@archwayai/convert-db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConvertTelemetry } from "../src/telemetry.ts";
import { createHarness, type Harness } from "./support/harness.ts";

const SURVEY = "srv_post_purchase_attribution";
const TRIGGER_SQL = `
  create function convert.test_fail_outcome() returns trigger language plpgsql as
    $$ begin raise exception 'outcome persist blocked'; end $$;
  create trigger test_fail_outcome before update on convert.survey_responses
    for each row when (new.metafield_status = 'written' and old.metafield_status = 'pending'
                       or new.follow_up_metafield_status = 'written' and old.follow_up_metafield_status = 'pending')
    execute function convert.test_fail_outcome();`;

// Swallows the outcome update (zero rows, as when another worker superseded the lease) and counts each attempt.
const LEASE_LOST_SQL = `
  create sequence convert.test_outcome_attempts;
  create function convert.test_lease_lost() returns trigger language plpgsql security definer as
    $$ begin perform nextval('convert.test_outcome_attempts'); return null; end $$;
  create trigger test_lease_lost before update on convert.survey_responses
    for each row when (new.metafield_status = 'written' and old.metafield_status = 'pending'
                       or new.follow_up_metafield_status = 'written' and old.follow_up_metafield_status = 'pending')
    execute function convert.test_lease_lost();`;

describe("survey delivery outcome persistence", () => {
  let h: Harness;
  let tenantId: string;
  const telemetry = new ConvertTelemetry();
  const post = (path: "submit" | "clarify", orderId: string, extra: Record<string, unknown> = {}) =>
    h.signedPost(`/v1/surveys/${path}`, { tenantId, surveyKey: SURVEY, orderId, ...extra });
  const row = async (orderId: string) =>
    withTenantTransaction(h.db.pool, tenantId, async (client) => {
      const res = await client.query(
        `select metafield_status, metafield_claimed_at, metafield_written_at,
                follow_up_metafield_status, follow_up_metafield_claimed_at, follow_up_metafield_written_at
         from convert.survey_responses where order_id = $1`,
        [`gid://shopify/Order/${orderId}`],
      );
      return res.rows[0];
    });
  const persistFailures = () =>
    telemetry
      .snapshot()
      .failOpenCounters.filter(
        (c) => c.component === "host_port" && c.reason === "survey_outcome_persist_failed",
      )
      .reduce((sum, c) => sum + c.count, 0);

  beforeAll(async () => {
    h = await createHarness({ telemetry });
    tenantId = await h.provisionTenant("5601", true);
    await withTenantTransaction(h.db.pool, tenantId, (client) =>
      client.query("update convert.survey_questions set follow_up_json = $1 where key = $2", [
        JSON.stringify([
          {
            parentOptionKey: "podcast",
            prompt: "Which series?",
            options: [{ key: "weekly", label: "Weekly" }],
            allowFreeText: true,
            metafieldKey: "series",
          },
        ]),
        SURVEY,
      ]),
    );
  });
  afterAll(async () => h.db.drop());

  it("clears the lease and stamps the follow-up write time when the outcome is saved", async () => {
    await post("submit", "9001", { selectedOptionKey: "podcast" });
    await post("clarify", "9001", { selectedOptionKey: "weekly" });
    expect(await row("9001")).toMatchObject({
      metafield_status: "written",
      metafield_claimed_at: null,
      metafield_written_at: expect.any(Date),
      follow_up_metafield_status: "written",
      follow_up_metafield_claimed_at: null,
      follow_up_metafield_written_at: expect.any(Date),
    });
  });

  it("leaves a failed follow-up claim-free for the backfill, and a retry re-leases it", async () => {
    await post("submit", "9002", { selectedOptionKey: "podcast" });
    h.hostPort.failMetafieldWrites("http_error");
    await post("clarify", "9002", { selectedOptionKey: "weekly" });
    expect(await row("9002")).toMatchObject({
      follow_up_metafield_status: "failed",
      follow_up_metafield_claimed_at: null,
      follow_up_metafield_written_at: null,
    });
    h.hostPort.failMetafieldWrites(undefined);
    await post("clarify", "9002", { selectedOptionKey: "weekly" });
    expect(await row("9002")).toMatchObject({
      follow_up_metafield_status: "written",
      follow_up_metafield_claimed_at: null,
      follow_up_metafield_written_at: expect.any(Date),
    });
  });

  it("reports an outcome that cannot be persisted instead of swallowing it", async () => {
    await h.db.pool.query(TRIGGER_SQL);
    try {
      const before = persistFailures();
      await post("submit", "9003", { selectedOptionKey: "podcast" });
      expect(persistFailures()).toBe(before + 1);
      const submitted = await row("9003");
      expect(submitted).toMatchObject({ metafield_status: "pending" });
      expect(submitted.metafield_claimed_at).toBeInstanceOf(Date);

      await post("clarify", "9003", { selectedOptionKey: "weekly" });
      expect(persistFailures()).toBe(before + 2);
      expect(await row("9003")).toMatchObject({ follow_up_metafield_status: "pending" });
    } finally {
      await h.db.pool.query(
        "drop trigger test_fail_outcome on convert.survey_responses; drop function convert.test_fail_outcome()",
      );
    }
  });

  it("records a lost lease once, without retrying, on submit and clarify", async () => {
    const leaseLost = () =>
      telemetry
        .snapshot()
        .failOpenCounters.filter(
          (c) => c.component === "host_port" && c.reason === "survey_outcome_lease_lost",
        )
        .reduce((sum, c) => sum + c.count, 0);
    const attempts = async () => {
      const { last_value, is_called } = (
        await h.db.pool.query("select last_value, is_called from convert.test_outcome_attempts")
      ).rows[0];
      return is_called ? Number(last_value) : 0;
    };
    await post("submit", "9004", { selectedOptionKey: "podcast" });
    await h.db.pool.query(LEASE_LOST_SQL);
    try {
      const before = leaseLost();
      const failedBefore = persistFailures();
      await post("clarify", "9004", { selectedOptionKey: "weekly" });
      expect(await attempts()).toBe(1);
      expect(leaseLost()).toBe(before + 1);

      await post("submit", "9005", { selectedOptionKey: "podcast" });
      expect(await attempts()).toBe(2);
      expect(leaseLost()).toBe(before + 2);
      expect(persistFailures()).toBe(failedBefore);
    } finally {
      await h.db.pool.query(
        "drop trigger test_lease_lost on convert.survey_responses; drop function convert.test_lease_lost(); drop sequence convert.test_outcome_attempts",
      );
    }
  });
  const gid = (orderId: string) => `gid://shopify/Order/${orderId}`;
  const writesFor = (orderId: string) =>
    h.hostPort.metafieldWrites.filter((w) => w.orderId === gid(orderId));
  const replaceSurvey = () =>
    withTenantTransaction(h.db.pool, tenantId, (client) =>
      client.query(
        `with old as (delete from convert.survey_questions where key = $1 returning *)
         insert into convert.survey_questions
         select (jsonb_populate_record(null::convert.survey_questions,
                 to_jsonb(old) || jsonb_build_object('survey_id', uuidv7()::text))).* from old`,
        [SURVEY],
      ),
    );

  it.each([
    ["an email", "reach me at jane.doe@example.com"],
    ["a phone number", "call me on +1 (415) 555-0132"],
    ["a 16-digit card number", "card 4111 1111 1111 1111"],
  ])("never forwards stored clarification text containing %s on retry", async (_label, text) => {
    const orderId = `91${Math.floor(Math.random() * 9000 + 1000)}`;
    await post("submit", orderId, { selectedOptionKey: "podcast" });
    await withTenantTransaction(h.db.pool, tenantId, (client) =>
      client.query(
        `update convert.survey_responses
         set follow_up_text = $2, follow_up_option_key = null, follow_up_submitted_at = now(),
             follow_up_metafield_status = 'failed'
         where order_id = $1`,
        [gid(orderId), text],
      ),
    );
    const before = writesFor(orderId).length;
    const res = await post("clarify", orderId, { freeText: "ignored" });
    expect(res.status).toBe(200);
    expect(writesFor(orderId)).toHaveLength(before);
    expect(writesFor(orderId).some((w) => w.key === "series")).toBe(false);
  });

  it("stops primary and clarification retries from writing into a replacement survey", async () => {
    await post("submit", "9201", { selectedOptionKey: "podcast" });
    h.hostPort.failMetafieldWrites("http_error");
    await post("submit", "9202", { selectedOptionKey: "podcast" });
    await post("submit", "9203", { selectedOptionKey: "podcast" });
    await post("clarify", "9203", { selectedOptionKey: "weekly" });
    h.hostPort.failMetafieldWrites(undefined);
    expect((await row("9202")).metafield_status).toBe("failed");
    expect((await row("9203")).follow_up_metafield_status).toBe("failed");

    await replaceSurvey();
    const baseline = h.hostPort.metafieldWrites.length;

    expect((await post("submit", "9202", { selectedOptionKey: "podcast" })).status).toBeLessThan(
      500,
    );
    expect((await post("clarify", "9203", { selectedOptionKey: "weekly" })).status).toBeLessThan(
      500,
    );
    expect((await post("clarify", "9201", { selectedOptionKey: "weekly" })).status).toBeLessThan(
      500,
    );
    expect(h.hostPort.metafieldWrites).toHaveLength(baseline);
  });
});
