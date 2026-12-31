import {
  loadConvertKernelWasm,
  computeExperimentLiftWasm,
  getSharedConvertKernelWasm,
} from "@archwayai/convert-rules-engine";
import { withTenantTransaction } from "@archwayai/convert-db";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  getSurveysSummary,
  loadAnalyticsOverview,
  presentAnalyticsOverview,
} from "../src/growth-reads.ts";
import { ADMIN_TOKEN, createHarness, type Harness } from "./support/harness.ts";

let h: Harness;
let tenantId: string;
let other: string;
const headers = { authorization: "Bearer " + ADMIN_TOKEN.reveal() };
const get = (path: string, id = tenantId, days = 30) =>
  h.app.request("/v1/" + path + "?tenantId=" + id + "&days=" + days, { headers });

beforeAll(async () => {
  h = await createHarness({
    resolveAdminSession: (token) =>
      token === ADMIN_TOKEN.reveal() ? { actor: "reader", allowedTenantIds: [tenantId] } : null,
  });
  tenantId = await h.provisionTenant("shop", false);
  other = await h.provisionTenant("second", false);
  for (const id of [tenantId, other]) {
    await withTenantTransaction(h.db.pool, id, async (client) => {
      await client.query(
        `insert into convert.experiments(workspace_id,key,name,surface,slot,status,variants_json)
 values ($1,'cart','Cart','cart','top','running','[{"variantKey":"b","weight":75,"isHoldout":false},{"variantKey":"a","weight":25,"isHoldout":true}]')`,
        [id],
      );
      await client.query(
        `insert into convert.experiment_exposures(workspace_id,experiment_key,variant_key,subject_token_hash,slot,currency_code,converted_at,attributed_revenue_cents,exposed_at)
 select $1,'cart',case when n<=100 then 'a' else 'b' end,n::text,'top','CAD',
 case when n<=10 or n between 101 and 160 then now() end,
 case when n<=10 then 100+n when n between 101 and 160 then 200+n end,
 case when n>400 then now()-interval '31 days' else now() end from generate_series(1,401) n`,
        [id],
      );
      await client.query(
        `insert into convert.survey_questions(workspace_id,key,prompt,options_json,allow_other) values ($1,'source','Source?','[{"key":"one","label":"One"},{"key":"two","label":"Two"}]',false)`,
        [id],
      );
      await client.query(
        `insert into convert.survey_impressions(workspace_id,survey_key,order_id,impressed_at)
 values ($1,'source','1',now()),($1,'source','2',now()),($1,'source','3',now()-interval '31 days')`,
        [id],
      );
      await client.query(
        `insert into convert.survey_responses(workspace_id,survey_key,order_id,selected_option_key,submitted_at,follow_up_submitted_at)
 values ($1,'source','1','one',now(),now()),($1,'source','3','two',now()-interval '31 days',null)`,
        [id],
      );
    });
  }
});
afterAll(async () => h.db.drop());

it("uses admin authorization on every read and retains signed survey writes", async () => {
  for (const path of ["surveys/summary", "analytics/surveys", "analytics/overview"]) {
    expect((await h.app.request("/v1/" + path)).status).toBe(401);
    expect((await get(path, other)).status).toBe(403);
    expect((await get(path, tenantId, -1)).status).toBe(400);
  }
  for (const path of ["submit", "clarify", "impression"]) {
    expect((await h.app.request("/v1/surveys/" + path, { method: "POST", headers })).status).toBe(
      401,
    );
  }
});
it("uses weighted Rust lift and order-level Welch moments in the selected exposure window", async () => {
  const res = await get("analytics/overview");
  expect(res.status).toBe(200);
  const result = computeExperimentLiftWasm(await loadConvertKernelWasm(undefined, "wasm"), {
    control: {
      variantKey: "a",
      exposures: 100,
      orders: 10,
      accepts: 0,
      revenueCents: 1055,
      weight: 25,
      orderTotalsCents: Array.from({ length: 10 }, (_, i) => 101 + i),
    },
    treatments: [
      {
        variantKey: "b",
        exposures: 300,
        orders: 60,
        accepts: 0,
        revenueCents: 19830,
        weight: 75,
        orderTotalsCents: Array.from({ length: 60 }, (_, i) => 301 + i),
      },
    ],
  });
  const treatment = result.treatments[0]!;
  expect(treatment.aovLiftPValue).not.toBeNull();
  expect(await res.json()).toEqual({
    tenantId,
    days: 30,
    currencyCode: "CAD",
    activeExperimentsCount: 1,
    incrementalRevenueCents: 16665,
    surveyImpressions: 2,
    surveyResponses: 1,
    // Provisioned tenants start at config version 0 with no digest or store connection.
    configVersion: 0,
    surveyResponseRate: 0.5,
    experiments: [
      {
        experimentKey: "cart",
        name: "Cart",
        surface: "cart",
        status: "running",
        controlVariantKey: "a",
        treatmentVariantKey: "b",
        controlExposures: 100,
        controlConversions: 10,
        treatmentExposures: 300,
        treatmentConversions: 60,
        expectedWeights: [25, 75],
        controlRatePct: 10,
        treatmentRatePct: 20,
        liftPp: 10,
        ciLowPp: 100 * treatment.conversionLiftCI95[0],
        ciHighPp: 100 * treatment.conversionLiftCI95[1],
        pValue: treatment.pValue,
        srmPValue: 1,
        srmWarning: false,
        bayesianWinProbability: treatment.bayesianWinProbability,
        guardrailsPassed: true,
        guardrailReasons: [],
        significant: true,
        statusLabel: "Significant",
        aovLiftCents: 225,
        aovPValue: treatment.aovLiftPValue,
      },
    ],
  });
});
it("does not multiply responses across impressions or suppress zero-count options", async () => {
  for (const path of ["surveys/summary", "analytics/surveys"]) {
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      tenantId,
      days: 30,
      surveys: [
        {
          surveyKey: "source",
          questionType: "single_choice",
          medianSubmitDeltaMs: null,
          prompt: "Source?",
          slot: "thank_you_after_details",
          enabled: true,
          impressions: 2,
          responses: 1,
          responseRatePct: 50,
          clarificationsCount: 1,
          currencyCode: null,
          options: [
            {
              key: "one",
              label: "One",
              count: 1,
              sharePct: 100,
              clarificationsCount: 1,
              attributedRevenueCents: 0,
            },
            {
              key: "two",
              label: "Two",
              count: 0,
              sharePct: 0,
              clarificationsCount: 0,
              attributedRevenueCents: 0,
            },
          ],
        },
      ],
    });
  }
});

it("names the connected store in the survey summary, with or without surveys", async () => {
  const id = await h.provisionTenant("survey-store", false);
  const summary = () =>
    withTenantTransaction(h.db.pool, id, (client) =>
      getSurveysSummary(client, { tenantId: id, days: 30 }),
    );
  expect(await summary()).toEqual({ tenantId: id, days: 30, surveys: [] });
  await withTenantTransaction(h.db.pool, id, async (client) => {
    await client.query(
      `insert into convert.host_connections(workspace_id,host,deployment,shop_domain,api_version)
 select workspace_id,host,deployment,'survey-store.myshopify.com','2026-10' from convert.tenants where workspace_id=$1
 on conflict (workspace_id,host,deployment) do update set shop_domain=excluded.shop_domain`,
      [id],
    );
  });
  const shopDomain = "survey-store.myshopify.com";
  expect(await summary()).toEqual({ tenantId: id, days: 30, shopDomain, surveys: [] });
  await withTenantTransaction(h.db.pool, id, (client) =>
    client.query(
      `insert into convert.survey_questions(workspace_id,key,prompt,options_json,allow_other)
 values ($1,'a','A?','[]',false),($1,'b','B?','[]',false)`,
      [id],
    ),
  );
  const filled = await summary();
  expect(filled.shopDomain).toBe(shopDomain);
  expect(filled.surveys.map((survey) => survey.surveyKey)).toEqual(["a", "b"]);
});

it("flags a weighted sample mismatch and handles a treatment without conversions", async () => {
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    await client.query(
      `insert into convert.experiments(workspace_id,key,name,surface,slot,status,variants_json)
 values ($1,'uneven','Uneven','checkout','bottom','paused','[{"variantKey":"baseline","weight":50,"isHoldout":true},{"variantKey":"offer","weight":50}]')`,
      [tenantId],
    );
    await client.query(
      `insert into convert.experiment_exposures(workspace_id,experiment_key,variant_key,subject_token_hash,slot,currency_code)
 select $1,'uneven','baseline',n::text,'bottom','CAD' from generate_series(1,100) n`,
      [tenantId],
    );
  });
  const res = await get("analytics/overview");
  expect(await res.json()).toMatchObject({
    activeExperimentsCount: 1,
    experiments: expect.arrayContaining([
      expect.objectContaining({
        experimentKey: "uneven",
        treatmentExposures: 0,
        srmWarning: true,
        guardrailsPassed: false,
        guardrailReasons: expect.arrayContaining(["srm_detected", "missing_exposures"]),
        significant: false,
        aovPValue: null,
      }),
    ]),
  });
});

it("keeps analytics overview 200 when extreme revenue overflows JS safe sum-of-squares", async () => {
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    await client.query(
      `insert into convert.experiments(workspace_id,key,name,surface,slot,status,variants_json)
 values ($1,'whale','Whale','checkout','top','running','[{"variantKey":"a","weight":50,"isHoldout":true},{"variantKey":"b","weight":50}]')`,
      [tenantId],
    );
    await client.query(
      `insert into convert.experiment_exposures(workspace_id,experiment_key,variant_key,subject_token_hash,slot,currency_code,converted_at,attributed_revenue_cents,exposed_at)
 values ($1,'whale','a','s1','top','CAD',now(),1000000000,now()),
        ($1,'whale','a','s2','top','CAD',now(),1000000001,now()),
        ($1,'whale','b','s3','top','CAD',now(),2000000000,now()),
        ($1,'whale','b','s4','top','CAD',now(),2000000001,now())`,
      [tenantId],
    );
  });
  const res = await get("analytics/overview");
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    experiments: expect.arrayContaining([
      expect.objectContaining({
        experimentKey: "whale",
        controlConversions: 2,
        treatmentConversions: 2,
        aovPValue: null,
      }),
    ]),
  });
});

const readOverview = async (id: string) =>
  presentAnalyticsOverview(
    await getSharedConvertKernelWasm(),
    { tenantId: id, days: 30 },
    await withTenantTransaction(h.db.pool, id, (client) =>
      loadAnalyticsOverview(client, { tenantId: id, days: 30 }),
    ),
  );

it("reports the config version, digest and configured store the overview was read at", async () => {
  const id = await h.provisionTenant("bound", false);
  const digest = "d".repeat(64);
  await withTenantTransaction(h.db.pool, id, async (client) => {
    await client.query(
      "update convert.tenants set config_version = 7, config_digest = $2 where workspace_id = $1",
      [id, digest],
    );
    await client.query("delete from convert.host_connections where workspace_id = $1", [id]);
    await client.query(
      `insert into convert.host_connections(workspace_id,host,deployment,shop_domain,api_version,status,created_at)
 select t.workspace_id, t.host, d.deployment, d.shop_domain, '2026-10', 'active', d.created_at
   from convert.tenants t,
        lateral (values ('older', 'older.myshopify.com', now() - interval '1 year'),
                        (t.deployment, 'current.myshopify.com', now())) d(deployment, shop_domain, created_at)
  where t.workspace_id = $1`,
      [id],
    );
  });
  const app = await readOverview(id);
  expect(app).toMatchObject({
    configVersion: 7,
    configDigest: digest,
    shopDomain: "current.myshopify.com",
  });
  await withTenantTransaction(h.db.pool, id, async (client) => {
    await client.query("update convert.tenants set config_digest = null where workspace_id = $1", [
      id,
    ]);
    await client.query("delete from convert.host_connections where workspace_id = $1", [id]);
  });
  const bare = await readOverview(id);
  expect(bare).not.toHaveProperty("configDigest");
  expect(bare).not.toHaveProperty("shopDomain");
  expect(bare.incrementalRevenueCents).toBeNull();
});
