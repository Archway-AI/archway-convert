import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenantTransaction } from "@archwayai/convert-db";
import { createHarness, readSigned, type Harness } from "./support/harness.ts";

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
    await h.db.pool.query("update convert.tenants set status = 'paused' where tenant_id = $1", [
      tenantB,
    ]);
    try {
      const res = await submit({ tenantId: tenantB, orderId: "7701", selectedOptionKey: "tiktok" });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "tenant_inactive" });
    } finally {
      await h.db.pool.query("update convert.tenants set status = 'active' where tenant_id = $1", [
        tenantB,
      ]);
    }
  });
});
