import { withTenantTransaction } from "@archwayai/convert-db";
import { consumeOrderCreated, hashCartToken } from "@archwayai/convert-host";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ADMIN_TOKEN, SUBJECT_KEY, createHarness, type Harness } from "./support/harness.ts";

let h: Harness;
let tenantId: string;
const headers = { authorization: "Bearer " + ADMIN_TOKEN.reveal() };

const variants = (control: string, treatment: string) =>
  JSON.stringify([
    { variantKey: control, weight: 50, isHoldout: true },
    { variantKey: treatment, weight: 50, isHoldout: false },
  ]);

let orderSeq = 0;
async function seedExposures(experiment: string, variant: string, count: number, currency: string) {
  const tokens: string[] = [];
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    for (let n = 0; n < count; n += 1) {
      const token = `${experiment}-${variant}-${n}`;
      tokens.push(token);
      await client.query(
        `insert into convert.experiment_exposures(workspace_id,experiment_key,variant_key,subject_token_hash,cart_token_hash,slot,currency_code)
         values ($1,$2,$3,$4,$5,'top',$6)`,
        [
          tenantId,
          experiment,
          variant,
          token,
          hashCartToken(SUBJECT_KEY, tenantId, token),
          currency,
        ],
      );
    }
  });
  return tokens;
}
async function convert(tokens: readonly string[], subtotalCents: number, currencyCode: string) {
  for (const cartToken of tokens) {
    orderSeq += 1;
    await consumeOrderCreated(
      { pool: h.db.pool, hostPort: h.hostPort, subjectHashKey: SUBJECT_KEY },
      tenantId,
      {
        orderId: `gid://shopify/Order/${orderSeq}`,
        cartToken,
        subtotalCents,
        currencyCode,
        orderedAt: new Date(),
        lines: [],
        checkoutExperiments: {},
      },
    );
  }
}
const overview = async () => {
  const res = await h.app.request(`/v1/analytics/overview?tenantId=${tenantId}&days=30`, {
    headers,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    incrementalRevenueCents: number | null;
    currencyCode?: string;
    experiments: { experimentKey: string; aovLiftCents: number | null; aovPValue: number | null }[];
  };
};

beforeAll(async () => {
  h = await createHarness({
    resolveAdminSession: (token) =>
      token === ADMIN_TOKEN.reveal() ? { actor: "reader", allowedTenantIds: "all" } : null,
  });
  tenantId = await h.provisionTenant("currency", false);
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    for (const [key, control, treatment] of [
      ["mixed", "ctl", "trt"],
      ["clean", "base", "offer"],
    ] as const) {
      await client.query(
        `insert into convert.experiments(workspace_id,key,name,surface,slot,status,variants_json)
         values ($1,$2,$2,'checkout','top','running',$3::jsonb)`,
        [tenantId, key, variants(control, treatment)],
      );
    }
  });
});
afterAll(async () => h.db.drop());

it("stores the order currency on the converted exposure", async () => {
  const [token] = await seedExposures("stored", "ctl", 1, "USD");
  await convert([token!], 1234, "CAD");
  const { rows } = await h.db.pool.query<{
    attributed_currency_code: string;
    currency_code: string;
  }>(
    `select attributed_currency_code, currency_code from convert.experiment_exposures
     where experiment_key = 'stored' and workspace_id = $1`,
    [tenantId],
  );
  expect(rows).toEqual([{ attributed_currency_code: "CAD", currency_code: "USD" }]);
});

it("keeps CAD order revenue out of USD revenue and AOV lift, while a USD to USD conversion stays exact", async () => {
  const mixedControl = await seedExposures("mixed", "ctl", 10, "USD");
  const mixedTreatment = await seedExposures("mixed", "trt", 10, "USD");
  await convert(mixedControl.slice(0, 5), 4000, "USD");
  await convert(mixedTreatment.slice(0, 4), 5000, "USD");
  await convert(mixedTreatment.slice(4, 5), 900_000, "CAD");
  // The only comparison with orders mixes currencies, so there is no figure. Zero would claim "no gain".
  expect((await overview()).incrementalRevenueCents).toBeNull();

  const cleanControl = await seedExposures("clean", "base", 10, "USD");
  const cleanTreatment = await seedExposures("clean", "offer", 10, "USD");
  await convert(cleanControl.slice(0, 5), 4000, "USD");
  await convert(cleanTreatment.slice(0, 5), 5000, "USD");

  const body = await overview();
  const mixed = body.experiments.find((e) => e.experimentKey === "mixed")!;
  const clean = body.experiments.find((e) => e.experimentKey === "clean")!;
  expect(mixed.aovLiftCents).toBeNull();
  expect(mixed.aovPValue).toBeNull();
  expect(clean.aovLiftCents).toBe(1000);
  // Only the clean experiment contributes: (5*5000/10 - 5*4000/10) per exposure over 10 treatment exposures.
  expect(body.incrementalRevenueCents).toBe(5000);
});

it("excludes legacy unverified JPY conversions as mixed currency while new JPY conversions stay exact", async () => {
  const jpyTenant = await h.provisionTenant("currency-jpy", false);
  const outer = tenantId;
  tenantId = jpyTenant;
  try {
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      for (const [key, control, treatment] of [
        ["legacy", "old_a", "old_b"],
        ["fresh", "new_a", "new_b"],
      ] as const) {
        await client.query(
          `insert into convert.experiments(workspace_id,key,name,surface,slot,status,variants_json)
           values ($1,$2,$2,'checkout','top','running',$3::jsonb)`,
          [tenantId, key, variants(control, treatment)],
        );
      }
    });
    for (const [experiment, control, treatment] of [
      ["legacy", "old_a", "old_b"],
      ["fresh", "new_a", "new_b"],
    ] as const) {
      const controlTokens = await seedExposures(experiment, control, 10, "JPY");
      const treatmentTokens = await seedExposures(experiment, treatment, 10, "JPY");
      await convert(controlTokens.slice(0, 5), 4000, "JPY");
      await convert(treatmentTokens.slice(0, 5), 5000, "JPY");
    }
    // What migration 0007 does to a pre-existing JPY conversion that was scaled by a fixed 100.
    await withTenantTransaction(h.db.pool, tenantId, (client) =>
      client.query(
        `update convert.experiment_exposures set monetary_unit_verified = false
         where workspace_id = $1 and experiment_key = 'legacy' and converted_at is not null`,
        [tenantId],
      ),
    );

    const body = await overview();
    const legacy = body.experiments.find((e) => e.experimentKey === "legacy")!;
    const fresh = body.experiments.find((e) => e.experimentKey === "fresh")!;
    expect(body.currencyCode).toBe("JPY");
    expect(legacy.aovLiftCents).toBeNull();
    expect(legacy.aovPValue).toBeNull();
    expect(fresh.aovLiftCents).toBe(1000);
    expect(body.incrementalRevenueCents).toBe(5000);
  } finally {
    tenantId = outer;
  }
});
