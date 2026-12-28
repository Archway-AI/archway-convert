import { applyProfile } from "@archwayai/convert-config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenantTransaction } from "@archwayai/convert-db";
import { Secret } from "@archwayai/convert-host";
import {
  CLIENT_ID_HEADER,
  CommerceSurveyClarifySchema,
  CommerceSurveySubmitSchema,
  createApp,
  ORG_ID_HEADER,
  SIGNATURE_HEADER,
  signPayload,
  TENANT_HEADER,
  TIMESTAMP_HEADER,
  type ApiDeps,
} from "../src/index.ts";
import {
  adminSessions,
  createHarness,
  nowSeconds,
  PROVIDER_SECRET,
  readSigned,
  SUBJECT_KEY,
  type Harness,
} from "./support/harness.ts";

const SURVEY = "srv_post_purchase_attribution";

describe("POST /v1/surveys/submit (Fairing-parity attribution survey on PG18 FORCE RLS)", () => {
  let h: Harness;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    h = await createHarness();
    tenantA = await h.provisionTenant("5001", true);
    tenantB = await h.provisionTenant("5002", true);
  });

  afterAll(async () => {
    await h.db.drop();
  });

  const submit = (body: Record<string, unknown>): Promise<Response> =>
    h.signedPost("/v1/surveys/submit", { surveyKey: SURVEY, ...body });

  it("records the answer, writes the order metafield, emits survey_submitted, and is idempotent", async () => {
    const first = await submit({
      tenantId: tenantA,
      orderId: "7001",
      selectedOptionKey: "instagram",
    });
    expect(first.status).toBe(200);
    expect(JSON.parse(await readSigned(first))).toEqual({
      status: "recorded",
      alreadySubmitted: false,
      metafield: "written",
    });

    expect(h.hostPort.metafieldWrites).toEqual([
      {
        tenantId: tenantA,
        orderId: "gid://shopify/Order/7001",
        namespace: "archway_convert",
        key: "attribution_source",
        value: "instagram",
        type: "single_line_text_field",
      },
    ]);
    const submitted = h.hostPort.events.filter((e) => e.eventName === "survey_submitted");
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({
      schema: "archway.event.v1",
      tenantId: tenantA,
      properties: {
        surveyKey: SURVEY,
        optionKey: "instagram",
        orderId: "gid://shopify/Order/7001",
        otherProvided: false,
      },
    });

    const duplicate = await submit({
      tenantId: tenantA,
      orderId: "gid://shopify/Order/7001",
      selectedOptionKey: "tiktok",
    });
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({
      status: "recorded",
      alreadySubmitted: true,
      metafield: "written",
    });
    expect(h.hostPort.metafieldWrites).toHaveLength(1);
    expect(h.hostPort.events.filter((e) => e.eventName === "survey_submitted")).toHaveLength(1);

    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      const rows = await client.query<{
        selected_option_key: string;
        survey_linked: boolean;
        metafield_written: boolean;
      }>(
        `select selected_option_key, survey_id is not null as survey_linked,
                metafield_written_at is not null as metafield_written
         from convert.survey_responses`,
      );
      expect(rows.rows).toEqual([
        { selected_option_key: "instagram", survey_linked: true, metafield_written: true },
      ]);
    });
  });

  it("retries a failed metafield write on resubmission without duplicating the response", async () => {
    h.hostPort.failMetafieldWrites("http_error");
    const first = await submit({
      tenantId: tenantA,
      orderId: "gid://shopify/Order/7002",
      selectedOptionKey: "podcast",
    });
    expect(await first.json()).toEqual({
      status: "recorded",
      alreadySubmitted: false,
      metafield: "failed",
    });
    h.hostPort.failMetafieldWrites(undefined);
    const retry = await submit({
      tenantId: tenantA,
      orderId: "gid://shopify/Order/7002",
      selectedOptionKey: "podcast",
    });
    expect(await retry.json()).toEqual({
      status: "recorded",
      alreadySubmitted: true,
      metafield: "written",
    });
    expect(
      h.hostPort.metafieldWrites.filter((w) => w.orderId === "gid://shopify/Order/7002"),
    ).toHaveLength(1);
  });

  it("accepts 'other' with bounded text, and never forwards that text to the host or analytics", async () => {
    const res = await submit({
      tenantId: tenantA,
      orderId: "gid://shopify/Order/7003",
      selectedOptionKey: "other",
      otherText: "  My niece's book club  ",
    });
    expect(res.status).toBe(200);
    expect(h.hostPort.metafieldWrites.at(-1)?.value).toBe("other");
    expect(JSON.stringify(h.hostPort.events)).not.toContain("book club");
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      const row = await client.query<{ other_text: string }>(
        "select other_text from convert.survey_responses where order_id = $1",
        ["gid://shopify/Order/7003"],
      );
      expect(row.rows[0]?.other_text).toBe("My niece's book club");
    });
  });

  it("redacts PII typed into the free-text answer", async () => {
    await submit({
      tenantId: tenantA,
      orderId: "gid://shopify/Order/7004",
      selectedOptionKey: "other",
      otherText: "email me at buyer@example.com",
    });
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      const row = await client.query<{ other_text: string | null }>(
        "select other_text from convert.survey_responses where order_id = $1",
        ["gid://shopify/Order/7004"],
      );
      expect(row.rows[0]?.other_text).toBeNull();
    });
  });

  it("validates the option against the configured survey", async () => {
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [
        { tenantId: tenantA, orderId: "8001", selectedOptionKey: "carrier_pigeon" },
        400,
        "invalid_option",
      ],
      [
        { tenantId: tenantA, orderId: "8002", selectedOptionKey: "instagram", otherText: "x" },
        400,
        "invalid_option",
      ],
      [
        {
          tenantId: tenantA,
          orderId: "8003",
          selectedOptionKey: "other",
          otherText: "x".repeat(281),
        },
        400,
        "invalid_request",
      ],
      [
        {
          tenantId: tenantA,
          orderId: "8004",
          selectedOptionKey: "instagram",
          surveyKey: "srv_missing",
        },
        404,
        "survey_not_found",
      ],
      [
        { tenantId: "nope", orderId: "8005", selectedOptionKey: "instagram" },
        400,
        "invalid_request",
      ],
      // Order ids are canonical numeric ids or order GIDs: never an email, an SSN, or control characters.
      ...[
        "buyer@example.com",
        "123-45-6789",
        "8006\n",
        "8006\u0000",
        "o-7",
        "gid://shopify/Product/1",
      ].map((orderId): [Record<string, unknown>, number, string] => [
        { tenantId: tenantA, orderId, selectedOptionKey: "instagram" },
        400,
        "invalid_request",
      ]),
    ];
    for (const [body, status, error] of cases) {
      const res = await submit(body);
      expect(res.status, JSON.stringify(body)).toBe(status);
      expect(await res.json()).toMatchObject({ error });
    }
  });

  it("rejects unsigned submissions and keeps each tenant's answers isolated", async () => {
    const unsigned = await h.app.request("/v1/surveys/submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenantId: tenantA,
        surveyKey: SURVEY,
        orderId: "8100",
        selectedOptionKey: "instagram",
      }),
    });
    expect(unsigned.status).toBe(401);

    const sameOrderInB = await submit({
      tenantId: tenantB,
      orderId: "gid://shopify/Order/7001",
      selectedOptionKey: "facebook",
    });
    expect(await sameOrderInB.json()).toMatchObject({ alreadySubmitted: false });
    await withTenantTransaction(h.db.pool, tenantB, async (client) => {
      const rows = await client.query<{ order_id: string; selected_option_key: string }>(
        "select order_id, selected_option_key from convert.survey_responses",
      );
      expect(rows.rows).toEqual([
        { order_id: "gid://shopify/Order/7001", selected_option_key: "facebook" },
      ]);
    });
  });

  it("canonicalizes a Thank-You OrderIdentity GID before the metafield write", async () => {
    const first = await submit({
      tenantId: tenantA,
      orderId: "gid://shopify/OrderIdentity/7011",
      selectedOptionKey: "instagram",
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ alreadySubmitted: false, metafield: "written" });
    expect(h.hostPort.metafieldWrites.filter((w) => w.orderId.endsWith("/7011"))).toEqual([
      expect.objectContaining({ tenantId: tenantA, orderId: "gid://shopify/Order/7011" }),
    ]);
    const again = await submit({
      tenantId: tenantA,
      orderId: "gid://shopify/Order/7011",
      selectedOptionKey: "instagram",
    });
    expect(await again.json()).toMatchObject({ alreadySubmitted: true, metafield: "written" });
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      const rows = await client.query<{ order_id: string }>(
        "select order_id from convert.survey_responses where order_id like '%/7011'",
      );
      expect(rows.rows).toEqual([{ order_id: "gid://shopify/Order/7011" }]);
    });
  });

  it("treats a numeric order id and its GID as the same order", async () => {
    const res = await submit({
      tenantId: tenantA,
      orderId: "gid://shopify/Order/7001",
      selectedOptionKey: "podcast",
    });
    expect(await res.json()).toMatchObject({ alreadySubmitted: true, metafield: "written" });
  });

  it("never resends a metafield write that is awaiting Commerce approval", async () => {
    h.hostPort.holdMetafieldWritesForApproval("req_approval_1");
    try {
      const first = await submit({
        tenantId: tenantA,
        orderId: "7101",
        selectedOptionKey: "tiktok",
      });
      expect(await first.json()).toEqual({
        status: "recorded",
        alreadySubmitted: false,
        metafield: "pending_approval",
        approvalRequestId: "req_approval_1",
      });
    } finally {
      h.hostPort.holdMetafieldWritesForApproval(undefined);
    }
    const again = await submit({ tenantId: tenantA, orderId: "7101", selectedOptionKey: "tiktok" });
    expect(await again.json()).toEqual({
      status: "recorded",
      alreadySubmitted: true,
      metafield: "pending_approval",
      approvalRequestId: "req_approval_1",
    });
    expect(
      h.hostPort.metafieldWrites.filter((w) => w.orderId === "gid://shopify/Order/7101"),
    ).toHaveLength(1);
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      const row = await client.query<{ metafield_status: string; approval_request_id: string }>(
        `select metafield_status, approval_request_id from convert.survey_responses
         where order_id = 'gid://shopify/Order/7101'`,
      );
      expect(row.rows).toEqual([
        { metafield_status: "pending_approval", approval_request_id: "req_approval_1" },
      ]);
    });
  });

  it("sends exactly one metafield write when the same answer is double-submitted concurrently", async () => {
    h.hostPort.delayMetafieldWrites(150);
    try {
      const body = { tenantId: tenantA, orderId: "7201", selectedOptionKey: "facebook" };
      const responses = await Promise.all([submit(body), submit(body), submit(body)]);
      const results = (await Promise.all(responses.map((r) => r.json()))) as Array<{
        alreadySubmitted: boolean;
        metafield: string;
      }>;
      expect(results.filter((r) => !r.alreadySubmitted)).toEqual([
        { status: "recorded", alreadySubmitted: false, metafield: "written" },
      ]);
      for (const duplicate of results.filter((r) => r.alreadySubmitted)) {
        expect(["pending", "written"]).toContain(duplicate.metafield);
      }
    } finally {
      h.hostPort.delayMetafieldWrites(0);
    }
    expect(
      h.hostPort.metafieldWrites.filter((w) => w.orderId === "gid://shopify/Order/7201"),
    ).toHaveLength(1);
    expect(
      h.hostPort.events.filter(
        (e) =>
          e.eventName === "survey_submitted" &&
          e.properties["orderId"] === "gid://shopify/Order/7201",
      ),
    ).toHaveLength(1);
  });

  it("settles a concurrent submission behind the first claim and writes one metafield", async () => {
    const orderId = "gid://shopify/Order/7202";
    const body = { tenantId: tenantA, orderId, selectedOptionKey: "tiktok" };
    const claimant = await h.db.pool.connect();
    let duplicate: Promise<Response> | undefined;
    try {
      await claimant.query("begin; set local role convert_app");
      await claimant.query("select set_config('app.workspace_id', $1, true)", [tenantA]);
      const claim = await claimant.query(
        `insert into convert.survey_responses
           (workspace_id, survey_id, survey_key, order_id, selected_option_key,
            metafield_status, metafield_claimed_at)
         select workspace_id, survey_id, key, $3, 'facebook', 'pending', now()
         from convert.survey_questions where workspace_id = $1 and key = $2 and enabled
         on conflict (workspace_id, survey_key, order_id) do nothing`,
        [tenantA, SURVEY, orderId],
      );
      expect(claim.rowCount).toBe(1);
      duplicate = submit(body);
      await expect
        .poll(
          async () => {
            const wait = await claimant.query(
              `select pid from pg_locks
             where locktype = 'advisory' and objsubid = 2 and not granted
               and pg_backend_pid() = any(pg_blocking_pids(pid))`,
            );
            return wait.rowCount;
          },
          { timeout: 2000 },
        )
        .toBe(1);
      await claimant.query("commit");

      const pending = await duplicate;
      expect(pending.status).toBe(200);
      expect(await pending.json()).toEqual({
        status: "recorded",
        alreadySubmitted: true,
        metafield: "pending",
      });
      const writes = () => h.hostPort.metafieldWrites.filter((w) => w.orderId === orderId);
      expect(writes()).toHaveLength(0);

      // The claimant records the outcome after committing the claim and calling the host.
      const outcome = await h.hostPort.writeOrderMetafield({
        tenantId: tenantA,
        orderId,
        namespace: "archway_convert",
        key: "attribution_source",
        value: "facebook",
        type: "single_line_text_field",
      });
      expect(outcome.status).toBe("written");
      await claimant.query("begin; set local role convert_app");
      await claimant.query("select set_config('app.workspace_id', $1, true)", [tenantA]);
      const persisted = await claimant.query(
        `update convert.survey_responses
         set metafield_status = $4, metafield_claimed_at = null, metafield_written_at = now()
         where workspace_id = $1 and survey_key = $2 and order_id = $3 and metafield_status = 'pending'
         returning selected_option_key`,
        [tenantA, SURVEY, orderId, outcome.status],
      );
      expect(persisted.rows).toEqual([{ selected_option_key: "facebook" }]);
      await claimant.query("commit");

      const settled = await submit(body);
      expect(settled.status).toBe(200);
      expect(await settled.json()).toEqual({
        status: "recorded",
        alreadySubmitted: true,
        metafield: "written",
      });
      expect(writes()).toEqual([expect.objectContaining({ tenantId: tenantA, value: "facebook" })]);
      expect(h.hostPort.events.filter((e) => e.properties["orderId"] === orderId)).toHaveLength(0);
    } finally {
      await claimant.query("rollback").finally(() => claimant.release());
      await duplicate?.catch(() => undefined);
    }
  });

  it("retries a failed write even after its question was disabled, and only a failed one", async () => {
    h.hostPort.failMetafieldWrites("http_error");
    await submit({ tenantId: tenantA, orderId: "7301", selectedOptionKey: "google_search" });
    h.hostPort.failMetafieldWrites(undefined);
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      await client.query("update convert.survey_questions set enabled = false where key = $1", [
        SURVEY,
      ]);
    });
    try {
      const retry = await submit({
        tenantId: tenantA,
        orderId: "7301",
        selectedOptionKey: "google_search",
      });
      expect(await retry.json()).toEqual({
        status: "recorded",
        alreadySubmitted: true,
        metafield: "written",
      });
      const fresh = await submit({
        tenantId: tenantA,
        orderId: "7302",
        selectedOptionKey: "tiktok",
      });
      expect(fresh.status).toBe(404);
    } finally {
      await withTenantTransaction(h.db.pool, tenantA, async (client) => {
        await client.query("update convert.survey_questions set enabled = true where key = $1", [
          SURVEY,
        ]);
      });
    }
    expect(
      h.hostPort.metafieldWrites.filter((w) => w.orderId === "gid://shopify/Order/7301"),
    ).toHaveLength(1);
  });

  it("never answers 500 after the answer is stored, even when the analytics event fails its guard", async () => {
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      await client.query(
        `update convert.survey_questions
         set options_json = options_json || '[{"key":"sk_live_abcdefghijklmnop1234","label":"Odd"}]'::jsonb
         where key = $1`,
        [SURVEY],
      );
    });
    const res = await submit({
      tenantId: tenantA,
      orderId: "7401",
      selectedOptionKey: "sk_live_abcdefghijklmnop1234",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ alreadySubmitted: false, metafield: "written" });

    h.hostPort.failAnalytics(true);
    try {
      const sinkDown = await submit({
        tenantId: tenantA,
        orderId: "7402",
        selectedOptionKey: "tiktok",
      });
      expect(sinkDown.status).toBe(200);
    } finally {
      h.hostPort.failAnalytics(false);
    }
  });

  it("scrubs phone and card numbers from free text and reports otherProvided truthfully", async () => {
    const cases: Array<[string, string, string | null]> = [
      ["7501", "call me on +1 (415) 555-0134", null],
      ["7502", "my card 4111 1111 1111 1111", null],
      ["7503", "card 4111-1111-1111-1111 thanks", null],
      ["7504", "Season 2 episode 14 of a podcast", "Season 2 episode 14 of a podcast"],
    ];
    for (const [orderId, otherText, stored] of cases) {
      await submit({ tenantId: tenantA, orderId, selectedOptionKey: "other", otherText });
      await withTenantTransaction(h.db.pool, tenantA, async (client) => {
        const row = await client.query<{ other_text: string | null }>(
          "select other_text from convert.survey_responses where order_id = $1",
          [`gid://shopify/Order/${orderId}`],
        );
        expect(row.rows[0]?.other_text, otherText).toBe(stored);
      });
      const event = h.hostPort.events.find(
        (e) =>
          e.eventName === "survey_submitted" &&
          e.properties["orderId"] === `gid://shopify/Order/${orderId}`,
      );
      expect(event?.properties["otherProvided"], otherText).toBe(stored !== null);
    }
  });

  it("accepts an explicit 'other' option even when free text is off, but never free text with it", async () => {
    await withTenantTransaction(h.db.pool, tenantB, async (client) => {
      await client.query(
        `update convert.survey_questions set allow_other = false,
           options_json = options_json || '[{"key":"other","label":"Something else"}]'::jsonb
         where key = $1`,
        [SURVEY],
      );
    });
    const listed = await submit({ tenantId: tenantB, orderId: "7601", selectedOptionKey: "other" });
    expect(listed.status).toBe(200);
    const withText = await submit({
      tenantId: tenantB,
      orderId: "7602",
      selectedOptionKey: "other",
      otherText: "a friend",
    });
    expect(withText.status).toBe(400);
    expect(await withText.json()).toEqual({ error: "invalid_option" });
  });

  it("refuses submissions for a tenant that is not active", async () => {
    await h.db.pool.query("update convert.tenants set status = 'paused' where workspace_id = $1", [
      tenantB,
    ]);
    try {
      const res = await submit({ tenantId: tenantB, orderId: "7701", selectedOptionKey: "tiktok" });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "tenant_inactive" });
    } finally {
      await h.db.pool.query(
        "update convert.tenants set status = 'active' where workspace_id = $1",
        [tenantB],
      );
    }
  });
  it("reveals safe incentives only on persisted answers, including repeat submissions", async () => {
    const tenantId = await h.provisionTenant("5090", false);
    const incentive = { couponCode: "THANKS", label: "Your reward", autoApply: true };
    const slot = "thank_you_after_details";
    await applyProfile(
      h.db.pool,
      tenantId,
      {
        schemaVersion: "1.0.0",
        host: { adapter: "shopify", deployment: "shopify" },
        surveys: [
          {
            key: SURVEY,
            prompt: "Helpful?",
            options: [
              { key: "yes", label: "Yes" },
              { key: "no", label: "No" },
            ],
            incentive,
          },
        ],
        blocks: [
          { key: "card", surface: "thank_you", slot, blockType: "survey_card", surveyKey: SURVEY },
        ],
      },
      { actor: "test", expectedVersion: 0 },
    );
    const answer = { tenantId, orderId: "7290", selectedOptionKey: "yes" };
    const render = await h.signedPost("/v1/checkout-blocks/render", {
      tenantId,
      slot,
      orderId: answer.orderId,
      cartToken: "incentive",
      cartLines: [],
      subtotalCents: 0,
      countryCode: "US",
      currencyCode: "USD",
    });
    const card = await render.json();
    expect(card).toMatchObject({ blocks: [{ type: "survey_card", surveyKey: SURVEY }] });
    expect(JSON.stringify(card)).not.toContain(incentive.couponCode);
    expect(JSON.stringify(card)).not.toContain('"incentive"');
    for (const [body, status] of [
      [{ ...answer, selectedOptionKey: "unknown" }, 400],
      [{ ...answer, surveyKey: "unknown" }, 404],
    ] as const) {
      const invalid = await submit(body);
      expect(invalid.status).toBe(status);
      expect(await invalid.json()).not.toHaveProperty("incentive");
    }
    for (const alreadySubmitted of [false, true]) {
      const res = await submit(answer);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ alreadySubmitted, incentive });
    }
    for (const invalid of [
      { ...incentive, label: "unsafe\nlabel" },
      { ...incentive, extra: true },
      { ...incentive, couponCode: "user@example.com" },
    ]) {
      await withTenantTransaction(h.db.pool, tenantId, async (client) => {
        await client.query(
          "update convert.survey_questions set incentive_json=$2 where workspace_id=$1",
          [tenantId, invalid],
        );
      });
      const res = await submit(answer);
      expect(res.status).toBe(200);
      expect(await res.json()).not.toHaveProperty("incentive");
    }
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query(
        "update convert.survey_questions set incentive_json=$2, enabled=false where workspace_id=$1",
        [tenantId, incentive],
      );
    });
    const disabledRes = await submit(answer);
    expect(disabledRes.status).toBe(200);
    expect(await disabledRes.json()).not.toHaveProperty("incentive");

    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query("update convert.survey_questions set enabled=true where workspace_id=$1", [
        tenantId,
      ]);
      await client.query("update convert.tenants set status='paused' where workspace_id=$1", [
        tenantId,
      ]);
    });
    const paused = await submit(answer);
    expect(paused.status).toBe(403);
    expect(await paused.json()).not.toHaveProperty("incentive");
  });
});

describe("Signed survey impressions and clarifications", () => {
  let h: Harness;
  let tenantId: string;
  let second: string;
  const question = {
    parentOptionKey: "podcast",
    prompt: "Which series?",
    options: [{ key: "weekly", label: "Weekly" }],
    allowFreeText: true,
  };
  beforeAll(async () => {
    h = await createHarness();
    tenantId = await h.provisionTenant("5501", true);
    second = await h.provisionTenant("5502", true);
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query("update convert.survey_questions set follow_up_json=$1 where key=$2", [
        JSON.stringify([
          { ...question, metafieldKey: "series" },
          { parentOptionKey: "other", prompt: "Tell us more", allowFreeText: true },
          { ...question, parentOptionKey: "instagram", allowFreeText: false },
        ]),
        SURVEY,
      ]);
    });
  });
  afterAll(async () => {
    await h.db.drop();
  });
  const post = (
    path: "submit" | "impression" | "clarify",
    orderId: string,
    extra: Record<string, unknown> = {},
  ) => h.signedPost(`/v1/surveys/${path}`, { tenantId, surveyKey: SURVEY, orderId, ...extra });
  it("requires signatures and active tenants on both writes", async () => {
    await h.db.pool.query("update convert.tenants set status='paused' where workspace_id=$1", [
      second,
    ]);
    try {
      for (const path of ["impression", "clarify"] as const) {
        expect((await h.app.request(`/v1/surveys/${path}`, { method: "POST" })).status).toBe(401);
        expect(
          (
            await post(path, "106", {
              tenantId: second,
              ...(path === "clarify" ? { freeText: "answer" } : {}),
            })
          ).status,
        ).toBe(403);
      }
    } finally {
      await h.db.pool.query("update convert.tenants set status='active' where workspace_id=$1", [
        second,
      ]);
    }
  });
  it("deduplicates impressions by tenant, survey and canonical order across surfaces", async () => {
    expect((await post("impression", "101", { surface: "checkout" })).status).toBe(400);
    expect((await post("impression", "101", { surveyKey: "missing" })).status).toBe(404);
    expect(JSON.parse(await readSigned(await post("impression", "101")))).toEqual({
      status: "recorded",
    });
    expect(
      await (
        await post("impression", "gid://shopify/Order/101", {
          surface: "order_status",
          slot: "order_status_after_details",
        })
      ).json(),
    ).toEqual({ status: "already_recorded" });
    expect(await (await post("impression", "101", { tenantId: second })).json()).toEqual({
      status: "recorded",
    });
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      expect(
        (
          await client.query(
            "select surface,slot,survey_id is not null as linked from convert.survey_impressions",
          )
        ).rows,
      ).toEqual([{ surface: "thank_you", slot: "thank_you_after_details", linked: true }]);
    });
  });
  it("commits the first answer and exposes only the matching public question", async () => {
    const orderId = "gid://shopify/Order/102";
    expect((await post("clarify", "102")).status).toBe(400);
    const missing = await post("clarify", "102", { freeText: "missing" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "no_parent_response" });
    expect(await (await post("submit", "102", { selectedOptionKey: "podcast" })).json()).toEqual({
      status: "recorded",
      alreadySubmitted: false,
      metafield: "written",
      followUp: question,
    });
    expect(h.hostPort.metafieldWrites.at(-1)).toMatchObject({ orderId, value: "podcast" });
    expect(
      await (await post("submit", "102", { selectedOptionKey: "other" })).json(),
    ).toMatchObject({ alreadySubmitted: true, followUp: question });
    expect((await post("clarify", "102", { tenantId: second, freeText: "unrelated" })).status).toBe(
      404,
    );
    expect((await post("clarify", "102", { selectedOptionKey: "missing" })).status).toBe(400);
    const clarify = () =>
      post("clarify", "102", { selectedOptionKey: "weekly", freeText: "  first episode  " });
    const results = await Promise.all(
      [clarify(), clarify()].map(
        async (response) => JSON.parse(await readSigned(await response)) as unknown,
      ),
    );
    expect(results).toContainEqual({
      status: "recorded",
      orderId,
      surveyKey: SURVEY,
      metafield: "written",
    });
    expect(results).toContainEqual(expect.objectContaining({ status: "already_recorded" }));
    expect(await (await post("clarify", "102", { freeText: "replacement" })).json()).toEqual({
      status: "already_recorded",
      orderId,
      surveyKey: SURVEY,
      metafield: "written",
    });
    expect(h.hostPort.metafieldWrites.filter((w) => w.orderId === orderId)).toMatchObject([
      { key: "attribution_source", value: "podcast" },
      { key: "series", value: "weekly" },
    ]);
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      expect(
        (
          await client.query(
            "select selected_option_key,metafield_status,follow_up_option_key,follow_up_text from convert.survey_responses where order_id=$1",
            [orderId],
          )
        ).rows,
      ).toEqual([
        {
          selected_option_key: "podcast",
          metafield_status: "written",
          follow_up_option_key: "weekly",
          follow_up_text: "first episode",
        },
      ]);
    });
  });
  it("checks free text policy and scrubs sensitive answers before persistence or delivery", async () => {
    await post("submit", "103", { selectedOptionKey: "instagram" });
    expect((await post("clarify", "103", { freeText: "no" })).status).toBe(400);
    await post("submit", "104", { selectedOptionKey: "podcast" });
    const before = h.hostPort.metafieldWrites.length;
    expect(await (await post("clarify", "104", { freeText: "1".repeat(10) })).json()).toMatchObject(
      { status: "recorded", metafield: "skipped" },
    );
    expect(h.hostPort.metafieldWrites).toHaveLength(before);
    await post("submit", "105", { selectedOptionKey: "other" });
    expect(await (await post("clarify", "105", { freeText: "local market" })).json()).toMatchObject(
      { status: "recorded", metafield: "skipped" },
    );
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      expect(
        (
          await client.query(
            "select follow_up_text from convert.survey_responses where follow_up_metafield_status='skipped' order by order_id",
          )
        ).rows,
      ).toEqual([{ follow_up_text: null }, { follow_up_text: "local market" }]);
    });
  });

  it("retries failed follow-up metafield writes and collapses multiline free-text values", async () => {
    await post("submit", "106", { selectedOptionKey: "podcast" });
    h.hostPort.failMetafieldWrites("http_error");
    const first = await post("clarify", "106", { freeText: "Morning\r\nCommute\nShow" });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ status: "recorded", metafield: "failed" });

    h.hostPort.failMetafieldWrites(undefined);
    const retry = await post("clarify", "106", { freeText: "ignored-on-retry" });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ status: "already_recorded", metafield: "written" });
    expect(
      h.hostPort.metafieldWrites.filter(
        (w) => w.orderId === "gid://shopify/Order/106" && w.key === "series",
      ),
    ).toEqual([
      expect.objectContaining({
        key: "series",
        value: "Morning Commute Show",
      }),
    ]);
  });
});

describe("Commerce-authenticated survey submit and clarify (CHECKOUTBLOCKS1B v1.1)", () => {
  let h: Harness;
  let tenantA: string;
  let tenantB: string;
  const CLIENT = "app_convert_pilot";
  const NO_STORE = "private, no-store";

  let tenantC: string;

  beforeAll(async () => {
    h = await createHarness();
    tenantA = await h.provisionTenant("5801", true);
    tenantB = await h.provisionTenant("5802", true);
    tenantC = await h.provisionTenant("5803", true);
    await withTenantTransaction(h.db.pool, tenantC, async (client) => {
      await client.query("update convert.survey_questions set follow_up_json=$1 where key=$2", [
        JSON.stringify([
          {
            parentOptionKey: "podcast",
            prompt: "Which show?",
            allowFreeText: true,
            metafieldKey: "attribution_detail",
          },
        ]),
        SURVEY,
      ]);
    });
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      await client.query("update convert.survey_questions set follow_up_json=$1 where key=$2", [
        JSON.stringify([
          { parentOptionKey: "podcast", prompt: "Which show?", allowFreeText: true },
        ]),
        SURVEY,
      ]);
    });
  });
  afterAll(async () => {
    await h.db.drop();
  });

  interface PostInit {
    readonly app?: Harness["app"];
    readonly secret?: Secret;
    readonly orgId?: string;
    readonly clientId?: string;
    readonly timestamp?: string;
    readonly signature?: string;
    readonly tenantHeader?: string;
    readonly unsigned?: boolean;
  }
  function commercePost(
    path: "commerce-submit" | "commerce-clarify",
    body: Record<string, unknown>,
    init: PostInit = {},
  ): Promise<Response> {
    const raw = JSON.stringify(body);
    const timestamp = init.timestamp ?? nowSeconds();
    return Promise.resolve(
      (init.app ?? h.app).request(`/v1/surveys/${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(init.unsigned
            ? {}
            : {
                [TIMESTAMP_HEADER]: timestamp,
                [SIGNATURE_HEADER]:
                  init.signature ?? signPayload(init.secret ?? PROVIDER_SECRET, raw, timestamp),
              }),
          [ORG_ID_HEADER]: init.orgId ?? (body["orgId"] as string),
          [CLIENT_ID_HEADER]: init.clientId ?? CLIENT,
          ...(init.tenantHeader !== undefined ? { [TENANT_HEADER]: init.tenantHeader } : {}),
        },
        body: raw,
      }),
    );
  }
  const answer = (orgId: string, orderId: string, extra: Record<string, unknown> = {}) => ({
    orgId,
    clientId: CLIENT,
    surveyKey: SURVEY,
    orderId,
    selectedOptionKey: "podcast",
    ...extra,
  });
  let baseTs: number | undefined;
  let tsOffset = 0;
  /**
   * With replay dedup on, a retry of the same body is a new request only under a fresh timestamp.
   * One baseline per suite, stepped back per call, so two calls never share a timestamp across a second boundary.
   */
  const freshTs = () => {
    baseTs ??= Math.floor(Date.now() / 1000);
    if (tsOffset >= 240) throw new Error("freshTs exhausted the replay tolerance window");
    return String(baseTs - tsOffset++);
  };
  const clarification = (orgId: string, orderId: string, extra: Record<string, unknown>) => ({
    orgId,
    clientId: CLIENT,
    surveyKey: SURVEY,
    orderId,
    ...extra,
  });
  const appWith = (overrides: Partial<ApiDeps>) =>
    createApp({
      pool: h.db.pool,
      hostPort: h.hostPort,
      subjectHashKey: SUBJECT_KEY,
      resolveAdminSession: adminSessions,
      providerSecret: PROVIDER_SECRET,
      rateLimits: false,
      ...overrides,
    });

  it("parses the strict v1.1 submit and clarify contracts", () => {
    const base = { orgId: tenantA ?? "00000000-0000-4000-8000-000000000001", clientId: CLIENT };
    const order = { ...base, surveyKey: SURVEY, orderId: "1" };
    expect(CommerceSurveySubmitSchema.safeParse({ ...order, npsScore: 9 }).success).toBe(true);
    expect(
      CommerceSurveySubmitSchema.safeParse({ ...order, npsScore: 9, freeText: "x" }).success,
    ).toBe(false);
    expect(
      CommerceSurveySubmitSchema.safeParse({ ...order, npsScore: 9, subtotal: "1.00" }).success,
    ).toBe(false);
    expect(
      CommerceSurveySubmitSchema.safeParse({ ...order, npsScore: 9, tenantId: base.orgId }).success,
    ).toBe(false);
    expect(
      CommerceSurveySubmitSchema.safeParse({ ...order, npsScore: 9, orderSubtotalCents: 100 })
        .success,
    ).toBe(false);
    expect(CommerceSurveyClarifySchema.safeParse(order).success).toBe(false);
    expect(CommerceSurveyClarifySchema.safeParse({ ...order, freeText: "Daily" }).success).toBe(
      true,
    );
  });

  it("refuses unsigned, badly signed, and replayed requests without caching any response", async () => {
    const body = answer(tenantA, "9100");
    for (const path of ["commerce-submit", "commerce-clarify"] as const) {
      const unsigned = await h.app.request(`/v1/surveys/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(unsigned.status).toBe(401);
      expect(unsigned.headers.get("cache-control")).toBe(NO_STORE);
      const forged = await commercePost(path, body, {
        secret: new Secret("not-the-provider-secret-0123456789"),
      });
      expect(forged.status).toBe(401);
      expect(forged.headers.get("cache-control")).toBe(NO_STORE);
      // The plain CHECKOUTBLOCKS1 signature scheme never authenticates a Commerce route.
      expect((await h.signedPost(`/v1/surveys/${path}`, body)).status).toBe(401);
    }

    const replaying = appWith({ dedupeReplays: true });
    const timestamp = nowSeconds();
    const first = await commercePost("commerce-submit", answer(tenantA, "9101"), {
      app: replaying,
      timestamp,
    });
    expect(first.status).toBe(200);
    const replay = await commercePost("commerce-submit", answer(tenantA, "9101"), {
      app: replaying,
      timestamp,
    });
    expect(replay.status).toBe(401);
    expect(replay.headers.get("cache-control")).toBe(NO_STORE);
    expect(await replay.json()).toEqual({ error: "replayed_request" });
  });

  it("refuses orgId and clientId mismatches and invalid payloads", async () => {
    const orgMismatch = await commercePost("commerce-submit", answer(tenantB, "9102"), {
      orgId: tenantA,
    });
    expect(orgMismatch.status).toBe(403);
    expect(orgMismatch.headers.get("cache-control")).toBe(NO_STORE);
    expect(await orgMismatch.json()).toEqual({ error: "tenant_mismatch" });
    const clientMismatch = await commercePost(
      "commerce-clarify",
      { ...answer(tenantA, "9102"), clientId: "other_client", selectedOptionKey: undefined },
      { clientId: CLIENT },
    );
    expect(clientMismatch.status).toBe(403);

    const jpy = await commercePost(
      "commerce-submit",
      answer(tenantA, "9103", { subtotal: "10.5", currencyCode: "JPY" }),
    );
    expect(jpy.status).toBe(400);
    expect(jpy.headers.get("cache-control")).toBe(NO_STORE);
    expect(await jpy.json()).toEqual({
      error: "invalid_request",
      issues: ["subtotal: invalid decimal amount"],
    });
    const noCurrency = await commercePost(
      "commerce-submit",
      answer(tenantA, "9103", { subtotal: "10.50" }),
    );
    expect(noCurrency.status).toBe(400);
    const twoAnswers = await commercePost(
      "commerce-submit",
      answer(tenantA, "9103", { npsScore: 9 }),
    );
    expect(twoAnswers.status).toBe(400);
    expect(twoAnswers.headers.get("cache-control")).toBe(NO_STORE);
    const emptyClarify = await commercePost("commerce-clarify", {
      orgId: tenantA,
      clientId: CLIENT,
      surveyKey: SURVEY,
      orderId: "9103",
    });
    expect(emptyClarify.status).toBe(400);
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      expect(
        (await client.query("select 1 from convert.survey_responses where order_id like '%9103'"))
          .rowCount,
      ).toBe(0);
    });
  });

  it("stores minor-unit revenue and keeps each tenant's answers isolated under FORCE RLS", async () => {
    const zeroDecimal = await commercePost(
      "commerce-submit",
      answer(tenantA, "9104", { subtotal: "3500.0", currencyCode: "JPY" }),
    );
    expect(zeroDecimal.status).toBe(200);
    expect(await zeroDecimal.json()).toMatchObject({ status: "recorded", alreadySubmitted: false });

    const other = await commercePost(
      "commerce-submit",
      answer(tenantB, "9104", { selectedOptionKey: "tiktok" }),
    );
    expect(await other.json()).toMatchObject({ alreadySubmitted: false });
    const crossClarify = await commercePost("commerce-clarify", {
      orgId: tenantB,
      clientId: CLIENT,
      surveyKey: SURVEY,
      orderId: "9104",
      freeText: "Daily Story",
    });
    // Tenant B answered tiktok, which has no follow-up; tenant A's podcast follow-up is invisible to it.
    expect(crossClarify.status).toBe(400);
    expect(
      (
        await commercePost("commerce-clarify", {
          orgId: tenantB,
          clientId: CLIENT,
          surveyKey: SURVEY,
          orderId: "9199",
          freeText: "Daily Story",
        })
      ).status,
    ).toBe(404);

    for (const [tenant, expected] of [
      [
        tenantA,
        { selected_option_key: "podcast", attributed_revenue_cents: "3500", currency_code: "JPY" },
      ],
      [
        tenantB,
        { selected_option_key: "tiktok", attributed_revenue_cents: null, currency_code: null },
      ],
    ] as const) {
      await withTenantTransaction(h.db.pool, tenant, async (client) => {
        const rows = await client.query(
          `select selected_option_key, attributed_revenue_cents::text as attributed_revenue_cents, currency_code
           from convert.survey_responses where order_id = 'gid://shopify/Order/9104'`,
        );
        expect(rows.rows).toEqual([expected]);
      });
    }

    const clarified = await commercePost("commerce-clarify", {
      orgId: tenantA,
      clientId: CLIENT,
      surveyKey: SURVEY,
      orderId: "gid://shopify/Order/9104",
      freeText: "Daily Story",
    });
    expect(clarified.status).toBe(200);
    expect(await clarified.json()).toMatchObject({ status: "recorded", metafield: "skipped" });
  });

  it("writes to the resolved tenant when a custom Commerce resolver maps orgId to a different tenant", async () => {
    const orgId = "00000000-0000-4000-8000-0000000000aa";
    const secret = new Secret("commerce-survey-client-secret-32b!");
    const custom = appWith({
      resolveCommerceTenant: ({ clientId, orgId: org }) =>
        clientId === CLIENT && org === orgId ? { tenantId: tenantA, secret } : null,
    });
    const res = await commercePost("commerce-submit", answer(orgId, "9105"), {
      app: custom,
      secret,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe(NO_STORE);
    expect(await readSigned(res, secret)).toContain('"alreadySubmitted":false');
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      expect(
        (
          await client.query(
            "select 1 from convert.survey_responses where order_id = 'gid://shopify/Order/9105'",
          )
        ).rowCount,
      ).toBe(1);
    });
    const unknownOrg = await commercePost(
      "commerce-submit",
      answer("00000000-0000-4000-8000-0000000000bb", "9105"),
      { app: custom, secret },
    );
    expect(unknownOrg.status).toBe(401);
  });

  it("applies the per-tenant survey bucket and answers 429 privately", async () => {
    const limited = appWith({ rateLimits: { surveys: { capacity: 1, refillPerSecond: 0.001 } } });
    const first = await commercePost("commerce-submit", answer(tenantB, "9106"), {
      app: limited,
    });
    expect(first.status).toBe(200);
    const second = await commercePost(
      "commerce-clarify",
      { orgId: tenantB, clientId: CLIENT, surveyKey: SURVEY, orderId: "9106", freeText: "x" },
      { app: limited },
    );
    expect(second.status).toBe(429);
    expect(second.headers.get("cache-control")).toBe(NO_STORE);
    expect(await readSigned(second)).toBe('{"error":"rate_limited"}');
  });

  it("accepts an upper-case body orgId equal to the lower-case header org on submit and clarify", async () => {
    const replaying = appWith({ dedupeReplays: true });
    const upper = tenantA.toUpperCase();
    const submitted = await commercePost("commerce-submit", answer(upper, "9201"), {
      app: replaying,
      orgId: tenantA,
      timestamp: freshTs(),
    });
    expect(submitted.status).toBe(200);
    expect(await submitted.json()).toMatchObject({ status: "recorded", alreadySubmitted: false });
    const clarified = await commercePost(
      "commerce-clarify",
      clarification(upper, "9201", { freeText: "Daily Story" }),
      { app: replaying, orgId: tenantA, timestamp: freshTs() },
    );
    expect(clarified.status).toBe(200);
    expect(await clarified.json()).toMatchObject({ status: "recorded" });
    const otherOrg = await commercePost(
      "commerce-submit",
      answer("00000000-0000-4000-8000-0000000000AB", "9201"),
      { app: replaying, orgId: tenantA, timestamp: freshTs() },
    );
    expect(otherOrg.status).toBe(403);
  });

  it("clarifies through a custom Commerce resolver that maps orgId to a different tenant", async () => {
    const orgId = "00000000-0000-4000-8000-0000000000cc";
    const secret = new Secret("commerce-clarify-client-secret-32!");
    const custom = appWith({
      dedupeReplays: true,
      resolveCommerceTenant: ({ clientId, orgId: org }) =>
        clientId === CLIENT && org === orgId ? { tenantId: tenantA, secret } : null,
    });
    const init = () => ({ app: custom, secret, timestamp: freshTs() });
    expect((await commercePost("commerce-submit", answer(orgId, "9202"), init())).status).toBe(200);
    const clarified = await commercePost(
      "commerce-clarify",
      clarification(orgId, "9202", { freeText: "Daily Story" }),
      init(),
    );
    expect(clarified.status).toBe(200);
    expect(JSON.parse(await readSigned(clarified, secret))).toEqual({
      status: "recorded",
      orderId: "gid://shopify/Order/9202",
      surveyKey: SURVEY,
      metafield: "skipped",
    });
    await withTenantTransaction(h.db.pool, tenantA, async (client) => {
      const rows = await client.query(
        "select follow_up_text from convert.survey_responses where order_id = 'gid://shopify/Order/9202'",
      );
      expect(rows.rows).toEqual([{ follow_up_text: "Daily Story" }]);
    });
    // The body names the resolved tenant, not the signed org: refused.
    const mismatch = await commercePost(
      "commerce-clarify",
      clarification(tenantA, "9202", { freeText: "Daily Story" }),
      { ...init(), orgId },
    );
    expect(mismatch.status).toBe(403);
  });

  it("keeps the replay slot of a submit or clarify refused with 403 tenant_mismatch", async () => {
    const replaying = appWith({ dedupeReplays: true });
    const cases = [
      ["commerce-submit", answer(tenantB, "9203"), { clientId: "intruder_client" }],
      [
        "commerce-submit",
        answer(tenantB, "9204"),
        { tenantHeader: "00000000-0000-4000-8000-0000000000ad" },
      ],
      [
        "commerce-clarify",
        clarification(tenantB, "9203", { freeText: "x" }),
        { clientId: "intruder_client" },
      ],
    ] as const;
    for (const [path, body, mismatch] of cases) {
      const timestamp = freshTs();
      const refused = await commercePost(path, body, { app: replaying, timestamp, ...mismatch });
      expect(refused.status).toBe(403);
      expect(refused.headers.get("cache-control")).toBe(NO_STORE);
      expect(refused.headers.get(SIGNATURE_HEADER)).toBeNull();
      const accepted = await commercePost(path, body, { app: replaying, timestamp });
      // tiktok has no follow-up on tenant B, so the clarify reaches the handler and answers 400 there.
      expect(accepted.status).toBe(path === "commerce-submit" ? 200 : 400);
      const replay = await commercePost(path, body, { app: replaying, timestamp });
      expect(replay.status).toBe(401);
      expect(await replay.json()).toEqual({ error: "replayed_request" });
    }
  });

  it("answers early 401, 403, 413 and pre-auth 429 unsigned and uncached", async () => {
    const limited = appWith({ rateLimits: { surveys: { capacity: 1, refillPerSecond: 0.001 } } });
    const early: Response[] = [
      await commercePost("commerce-submit", answer(tenantA, "9205"), {
        timestamp: String(Number(nowSeconds()) - 3_600),
      }),
      await commercePost("commerce-submit", answer(tenantA, "9205"), {
        tenantHeader: tenantB,
      }),
      await commercePost("commerce-clarify", {
        ...clarification(tenantA, "9205", { freeText: "x" }),
        padding: "x".repeat(300 * 1024),
      }),
    ];
    expect(early.map((res) => res.status)).toEqual([401, 403, 413]);
    // The pre-auth bucket is keyed by client IP and allows PRE_AUTH_BURST_MULTIPLIER times the tenant budget.
    let preAuth: Response | undefined;
    for (let i = 0; i < 11; i++) {
      preAuth = await commercePost("commerce-submit", answer(tenantA, "9205"), {
        app: limited,
        unsigned: true,
      });
    }
    expect(preAuth!.status).toBe(429);
    early.push(preAuth!);
    for (const res of early) {
      expect(res.headers.get("cache-control")).toBe(NO_STORE);
      expect(res.headers.get(SIGNATURE_HEADER)).toBeNull();
    }
  });

  it("scrubs PII from Commerce otherText and clarify freeText and checks the other option", async () => {
    const storedOther = (orderId: string) =>
      withTenantTransaction(h.db.pool, tenantC, async (client) => {
        const row = await client.query<{
          other_text: string | null;
          follow_up_text: string | null;
        }>("select other_text, follow_up_text from convert.survey_responses where order_id = $1", [
          `gid://shopify/Order/${orderId}`,
        ]);
        return row.rows[0];
      });
    for (const [orderId, otherText, stored] of [
      ["9301", "email me at buyer@example.com", null],
      ["9302", "call me on +1 (415) 555-0134", null],
      ["9303", "  A local book fair  ", "A local book fair"],
    ] as const) {
      const res = await commercePost(
        "commerce-submit",
        answer(tenantC, orderId, { selectedOptionKey: "other", otherText }),
      );
      expect(res.status).toBe(200);
      expect((await storedOther(orderId))?.other_text).toBe(stored);
    }
    expect(JSON.stringify(h.hostPort.events)).not.toContain("buyer@example.com");
    expect(JSON.stringify(h.hostPort.events)).not.toContain("book fair");
    const notOther = await commercePost(
      "commerce-submit",
      answer(tenantC, "9304", { otherText: "stray text" }),
    );
    expect(notOther.status).toBe(400);
    expect(await notOther.json()).toEqual({ error: "invalid_option" });

    await commercePost("commerce-submit", answer(tenantC, "9305"));
    const scrubbed = await commercePost(
      "commerce-clarify",
      clarification(tenantC, "9305", { freeText: "card 4111 1111 1111 1111" }),
    );
    expect(scrubbed.status).toBe(200);
    expect((await storedOther("9305"))?.follow_up_text).toBeNull();
    expect(h.hostPort.metafieldWrites.filter((w) => w.value.includes("4111"))).toEqual([]);
  });

  it("retries only a failed metafield write on Commerce submit and clarify retries", async () => {
    const replaying = appWith({ dedupeReplays: true });
    const send = (path: "commerce-submit" | "commerce-clarify", body: Record<string, unknown>) =>
      commercePost(path, body, { app: replaying, timestamp: freshTs() });
    const orderId = "gid://shopify/Order/9306";
    const writes = (key: string) =>
      h.hostPort.metafieldWrites.filter((w) => w.orderId === orderId && w.key === key);

    h.hostPort.failMetafieldWrites("http_error");
    try {
      const failed = await send("commerce-submit", answer(tenantC, "9306"));
      expect(await failed.json()).toMatchObject({
        status: "recorded",
        alreadySubmitted: false,
        metafield: "failed",
      });
    } finally {
      h.hostPort.failMetafieldWrites(undefined);
    }
    const retried = await send("commerce-submit", answer(tenantC, "9306"));
    expect(await retried.json()).toMatchObject({ alreadySubmitted: true, metafield: "written" });
    const settled = await send("commerce-submit", answer(tenantC, "9306"));
    expect(await settled.json()).toMatchObject({ alreadySubmitted: true, metafield: "written" });
    expect(writes("attribution_source")).toHaveLength(1);

    h.hostPort.failMetafieldWrites("http_error");
    try {
      const failed = await send(
        "commerce-clarify",
        clarification(tenantC, "9306", { freeText: "Daily Story" }),
      );
      expect(await failed.json()).toEqual({
        status: "recorded",
        orderId,
        surveyKey: SURVEY,
        metafield: "failed",
      });
    } finally {
      h.hostPort.failMetafieldWrites(undefined);
    }
    const retry = await send(
      "commerce-clarify",
      clarification(tenantC, "9306", { freeText: "ignored on retry" }),
    );
    expect(await retry.json()).toEqual({
      status: "already_recorded",
      orderId,
      surveyKey: SURVEY,
      metafield: "written",
    });
    expect(writes("attribution_detail")).toEqual([
      expect.objectContaining({ value: "Daily Story" }),
    ]);
  });
});
