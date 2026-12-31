import { withTenantTransaction } from "@archwayai/convert-db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ADMIN_TOKEN, createHarness, type Harness } from "./support/harness.ts";

let h: Harness;
let tenantId: string;
beforeAll(async () => {
  h = await createHarness();
  tenantId = await h.provisionTenant("survey-types", false);
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    await client.query(
      `insert into convert.survey_questions(workspace_id,key,prompt,question_type,options_json,allow_other)
       values ($1,'channels','Channels?','multi_response','[{"key":"a","label":"A"},{"key":"b","label":"B"}]',false),
              ($1,'rating','Rating?','nps','[]',false),
              ($1,'comment','Feedback?','open_ended','[]',false),
              ($1,'delivery','Delivery?','date','[]',false)`,
      [tenantId],
    );
  });
});
afterAll(async () => h.db.drop());

const submit = (surveyKey: string, orderId: string, answer: Record<string, unknown>) =>
  h.signedPost("/v1/surveys/submit", { tenantId, surveyKey, orderId, ...answer });

async function summary() {
  const result = await h.app.request("/v1/surveys/summary?tenantId=" + tenantId, {
    headers: { authorization: "Bearer " + ADMIN_TOKEN.reveal() },
  });
  expect(result.status).toBe(200);
  return result.json() as Promise<unknown>;
}

it("rejects mismatched types, out-of-domain answers and malformed telemetry", async () => {
  const cases: [string, Record<string, unknown>][] = [
    ["channels", { selectedOptionKey: "a" }],
    ["channels", { selectedOptionKeys: ["a", "a"] }],
    ["channels", { selectedOptionKeys: ["a", "c"] }],
    ["channels", { selectedOptionKeys: [] }],
    ["rating", { npsScore: 11 }],
    ["rating", { npsScore: 1.5 }],
    ["rating", { npsScore: 0, freeText: "x" }],
    ["rating", { npsScore: 8, submitDeltaMs: 2 ** 31 }],
    ["rating", { npsScore: 8, responsePosition: -1 }],
    ["comment", { freeText: " " }],
    ["comment", { freeText: "bad\u001b[31m" }],
    ["channels", { selectedOptionKeys: ["a"], orderSubtotalCents: 100 }],
    ["delivery", { dateAnswer: "2025-02-29" }],
    ["delivery", { dateAnswer: "0000-01-01" }],
  ];
  for (const [key, answer] of cases) expect((await submit(key, "999", answer)).status).toBe(400);
});

it("enforces maxSelections and matches follow-up questions on multi_response surveys", async () => {
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    await client.query(
      `insert into convert.survey_questions
        (workspace_id,key,prompt,question_type,max_selections,options_json,allow_other,follow_up_json)
       values ($1,'multi_fu','Pick up to 2','multi_response',2,
         '[{"key":"a","label":"A"},{"key":"b","label":"B"},{"key":"c","label":"C"}]',false,
         '[{"parentOptionKey":"b","prompt":"Why B?","allowFreeText":true}]'::jsonb)`,
      [tenantId],
    );
  });
  expect((await submit("multi_fu", "701", { selectedOptionKeys: ["a", "b", "c"] })).status).toBe(
    400,
  );
  const res = await submit("multi_fu", "702", { selectedOptionKeys: ["a", "b"] });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    status: "recorded",
    followUp: { parentOptionKey: "b", prompt: "Why B?" },
  });
  const clarify = await h.signedPost("/v1/surveys/clarify", {
    tenantId,
    surveyKey: "multi_fu",
    orderId: "702",
    freeText: "Great fit",
  });
  expect(clarify.status).toBe(200);
});

it("counts one respondent per order, retaining full attribution per selected option", async () => {
  expect(
    (
      await submit("channels", "1", {
        selectedOptionKeys: ["a", "b"],
        submitDeltaMs: 100,
        responsePosition: 0,
        orderSubtotalCents: 110,
        currencyCode: "USD",
        utmSource: "source",
        utmCampaign: "campaign",
        couponCode: "promo",
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await submit("channels", "2", {
        selectedOptionKeys: ["a"],
        submitDeltaMs: 501,
        orderSubtotalCents: 50,
        currencyCode: "USD",
      })
    ).status,
  ).toBe(200);
  expect(await (await submit("channels", "2", { selectedOptionKeys: ["b"] })).json()).toMatchObject(
    { alreadySubmitted: true },
  );
  expect(await summary()).toMatchObject({
    surveys: expect.arrayContaining([
      expect.objectContaining({
        questionType: "multi_response",
        responses: 2,
        medianSubmitDeltaMs: 300.5,
        currencyCode: "USD",
        options: [
          expect.objectContaining({
            key: "a",
            count: 2,
            sharePct: 100,
            attributedRevenueCents: 160,
          }),
          expect.objectContaining({
            key: "b",
            count: 1,
            sharePct: 50,
            attributedRevenueCents: 110,
          }),
        ],
      }),
    ]),
  });
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    const rows = await client.query(
      "select response_position,currency_code,utm_source,utm_campaign,coupon_code from convert.survey_responses where survey_key='channels' and response_position=0",
    );
    expect(rows.rows).toEqual([
      {
        response_position: 0,
        currency_code: "USD",
        utm_source: "source",
        utm_campaign: "campaign",
        coupon_code: "promo",
      },
    ]);
  });
});

it("computes NPS with the endpoint ratings and both passive scores", async () => {
  for (const [i, npsScore] of [0, 6, 7, 8, 9, 10, 10].entries()) {
    expect((await submit("rating", String(i + 1), { npsScore })).status).toBe(200);
  }
  expect(await summary()).toMatchObject({
    surveys: expect.arrayContaining([
      expect.objectContaining({
        questionType: "nps",
        responses: 7,
        options: [],
        nps: { score: 14, promoters: 3, passives: 2, detractors: 2 },
      }),
    ]),
  });
});

it("keeps dates and scrubbed comments private and drops phone, email and card text", async () => {
  for (const [i, freeText] of [
    "Good packaging",
    "call (555) 555-1212",
    "buyer@example.com",
    "4111 1111 1111 1111",
  ].entries()) {
    expect((await submit("comment", String(i + 1), { freeText })).status).toBe(200);
  }
  expect((await submit("delivery", "5", { dateAnswer: "2024-02-29" })).status).toBe(200);
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    const rows = await client.query(
      "select other_text,date_answer::text from convert.survey_responses where survey_key in ('comment','delivery') order by order_id",
    );
    expect(rows.rows).toEqual([
      { other_text: "Good packaging", date_answer: null },
      ...Array.from({ length: 3 }, () => ({ other_text: null, date_answer: null })),
      { other_text: null, date_answer: "2024-02-29" },
    ]);
  });
  const exported = JSON.stringify([h.hostPort.events, h.hostPort.metafieldWrites, await summary()]);
  expect(exported).not.toMatch(/packaging|555-1212|buyer@|4111 1111|2024-02-29/);
});

it("does not add different currencies together or round unsafe revenue totals", async () => {
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    await client.query(
      `insert into convert.survey_questions(workspace_id,key,prompt,options_json,allow_other)
       values ($1,'amounts','Amount?','[{"key":"a","label":"A"},{"key":"b","label":"B"}]',false)`,
      [tenantId],
    );
  });
  for (const [i, currencyCode] of ["USD", "CAD", "USD", "USD"].entries()) {
    expect(
      (
        await submit("amounts", String(i + 1), {
          selectedOptionKey: i < 2 ? "a" : "b",
          currencyCode,
          orderSubtotalCents: i < 2 ? 200 : Number.MAX_SAFE_INTEGER,
        })
      ).status,
    ).toBe(200);
  }
  expect(await summary()).toMatchObject({
    surveys: expect.arrayContaining([
      expect.objectContaining({
        surveyKey: "amounts",
        currencyCode: null,
        options: ["a", "b"].map((key) =>
          expect.objectContaining({ key, count: 2, attributedRevenueCents: null }),
        ),
      }),
    ]),
  });
});

it("names a survey currency only when every response with revenue shares it", async () => {
  const cases: [string, string | null, [string, string | null, number | null][]][] = [
    // Mixed across options: each option keeps a total, but the survey has no single currency.
    [
      "across",
      null,
      [
        ["a", "USD", 200],
        ["b", "CAD", 300],
      ],
    ],
    [
      "missing",
      null,
      [
        ["a", "USD", 200],
        ["b", null, 300],
      ],
    ],
    // Responses without revenue never decide the currency of the ones that have it.
    [
      "zeros",
      "EUR",
      [
        ["a", "EUR", 200],
        ["b", "CAD", 0],
        ["b", null, null],
      ],
    ],
    [
      "unpaid",
      "GBP",
      [
        ["a", "GBP", 0],
        ["b", null, null],
      ],
    ],
    [
      "unpaid-mixed",
      null,
      [
        ["a", "GBP", 0],
        ["b", "USD", 0],
      ],
    ],
  ];
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    for (const [key, , rows] of cases) {
      await client.query(
        `insert into convert.survey_questions(workspace_id,key,prompt,options_json,allow_other)
         values ($1,$2,'Currency?','[{"key":"a","label":"A"},{"key":"b","label":"B"}]',false)`,
        [tenantId, key],
      );
      for (const [i, [option, currency, cents]] of rows.entries())
        await client.query(
          `insert into convert.survey_responses
             (workspace_id,survey_key,order_id,selected_option_key,currency_code,attributed_revenue_cents)
           values ($1,$2,$3,$4,$5,$6)`,
          [tenantId, key, String(i + 1), option, currency, cents],
        );
    }
  });
  const { surveys } = (await summary()) as {
    surveys: {
      surveyKey: string;
      currencyCode: string | null;
      options: { attributedRevenueCents: number | null }[];
    }[];
  };
  const found = new Map(surveys.map((survey) => [survey.surveyKey, survey]));
  for (const [key, currency] of cases) expect(found.get(key)?.currencyCode, key).toBe(currency);
  expect(found.get("across")?.options.map((o) => o.attributedRevenueCents)).toEqual([200, 300]);
  expect(found.get("missing")?.options.map((o) => o.attributedRevenueCents)).toEqual([200, null]);
});
