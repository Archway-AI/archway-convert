import { afterAll, beforeAll, expect, it } from "vitest";
import { applyProfile, exportProfile } from "@archwayai/convert-config";
import { withTenantTransaction } from "@archwayai/convert-db";
import { ADMIN_TOKEN, createHarness, loadPilotProfile, type Harness } from "./support/harness.ts";

const experimentKey = "exp_thank_you_monetize_v1";
const winnerVariantKey = "monetize_upsell";
let h: Harness;
let sequence = 0;

beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => h.db.drop());

async function cohort() {
  const tenantId = await h.provisionTenant(String(++sequence), false);
  const profile = loadPilotProfile();
  const experiment = (profile.experiments as Record<string, unknown>[])[0]!;
  experiment.guardrails = {
    minExposuresPerArm: 4,
    minConversionsPerArm: 1,
    minWinProbability: 0.8,
  };
  const { version } = await applyProfile(h.db.pool, tenantId, profile, {
    actor: "operator",
    expectedVersion: 0,
  });
  await h.db.pool.query(
    `with receipts as (
       insert into convert.order_receipts (tenant_id,order_id,lines_json,subtotal_cents,currency_code,ordered_at)
       select $1, 'order-'||i, '[]', 2000, 'USD', now()-interval '3 hours'
         from generate_series(1,20) i where i=1 or i between 5 and 16
       returning order_id,ordered_at
     )
     insert into convert.experiment_exposures
       (tenant_id,experiment_key,variant_key,is_holdout,subject_token_hash,slot,exposed_at,currency_code,
        order_id,converted_at,attributed_currency_code,attributed_revenue_cents)
     select $1,$2,case when i<=4 then 'control' else $3 end,i<=4,'visitor-'||i,'thank_you_after_details',
       now()-interval '4 hours','USD',order_id,ordered_at,'USD',case when ordered_at is not null then 2000 end
       from generate_series(1,20) i left join receipts on order_id='order-'||i`,
    [tenantId, experimentKey, winnerVariantKey],
  );
  await h.db.pool.query(
    "insert into convert.experiment_profit_policies(tenant_id,experiment_key,currency_code,max_age_seconds,min_win_probability) values ($1,$2,'USD',3600,0.8)",
    [tenantId, experimentKey],
  );
  const settle = (refund: number, minutes: number, extra = 0) =>
    h.db.pool.query(
      `insert into convert.order_profit(tenant_id,order_id,currency_code,gross_cents,discount_cents,refunded_cents,cogs_cents,as_of)
     select tenant_id,order_id,'USD',2200,200,case when order_id='order-1' then 0 else $2::int end,800,now()-make_interval(mins=>$3)
     from convert.order_receipts where tenant_id=$1
     on conflict (tenant_id, order_id) do update set refunded_cents=excluded.refunded_cents,as_of=excluded.as_of,
       gross_cents=excluded.gross_cents+$4::int`,
      [tenantId, refund, minutes, extra],
    );
  const headers = {
    authorization: "Bearer " + ADMIN_TOKEN.reveal(),
    "content-type": "application/json",
  };
  const promote = (force = false, variant = winnerVariantKey) =>
    h.app.request("/v1/experiments/promote-winner", {
      method: "POST",
      headers,
      body: JSON.stringify({
        tenantId,
        experimentKey,
        winnerVariantKey: variant,
        expectedVersion: version,
        force,
      }),
    });
  const overview = async () => {
    const response = await h.app.request(
      "/v1/analytics/overview?tenantId=" + tenantId + "&days=30",
      { headers },
    );
    expect(response.status).toBe(200);
    return ((await response.json()) as { experiments: unknown[] }).experiments[0];
  };
  const blocked = async (reason: string) => {
    const expected = {
      guardrailsPassed: false,
      guardrailReasons: expect.arrayContaining([reason]),
    };
    expect(await overview()).toMatchObject(expected);
    for (const force of [false, true]) {
      const result = await promote(force);
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject({ error: "guardrails_pending", ...expected });
    }
    expect((await exportProfile(h.db.pool, tenantId)).version).toBe(version);
  };
  return { tenantId, settle, promote, overview, blocked, headers, version };
}

it("rechecks complete, fresh and receipt-matched profit at promotion, even on a forced request", async () => {
  const c = await cohort();
  await c.blocked("profit_incomplete");
  expect((await c.promote(true, "control")).status).toBe(409);
  await c.settle(0, 90);
  await c.blocked("profit_stale");
  await c.settle(0, 30, 1);
  await c.blocked("profit_mismatch");
  await c.settle(0, 20);
  expect(await c.overview()).toMatchObject({
    guardrailsPassed: true,
    profit: { incrementalCents: 9600 },
  });
  await c.settle(1000, 10);
  await expect(c.settle(0, 20)).rejects.toMatchObject({ code: "22023" });
  await expect(c.settle(0, 5)).rejects.toMatchObject({ code: "22023" });
  await c.blocked("profit_not_positive");
  expect(await c.overview()).toMatchObject({
    profit: { currencyCode: "USD", incrementalCents: -2400 },
  });
  const { profile } = await exportProfile(h.db.pool, c.tenantId);
  const declared = {
    ...profile,
    experiments: profile.experiments.map((e) => ({ ...e, status: "concluded", winnerVariantKey })),
  };
  const preview = await h.app.request("/v1/config/plan", {
    method: "POST",
    headers: c.headers,
    body: JSON.stringify({ tenantId: c.tenantId, profile: declared }),
  });
  expect(await preview.json()).toMatchObject({
    plan: { valid: false, validationErrors: [expect.stringContaining("verify profit")] },
  });
  const imported = await h.app.request("/v1/config/apply", {
    method: "PUT",
    headers: c.headers,
    body: JSON.stringify({ tenantId: c.tenantId, expectedVersion: c.version, profile: declared }),
  });
  expect(imported.status).toBe(400);
  expect((await exportProfile(h.db.pool, c.tenantId)).version).toBe(c.version);
});

it("allows a profitable arm and keeps evidence scoped and read-only for application roles", async () => {
  const c = await cohort();
  const other = await cohort();
  await c.settle(0, 10);
  await other.blocked("profit_incomplete");
  await withTenantTransaction(h.db.pool, c.tenantId, async (client) => {
    const rights =
      await client.query(`select has_table_privilege('convert.order_profit','INSERT') as costs,
      has_table_privilege('convert.experiment_profit_policies','UPDATE') as policy,
      (select count(*)::int from convert.experiment_profit_policies) as policies`);
    expect(rights.rows).toEqual([{ costs: false, policy: false, policies: 1 }]);
  });
  expect((await c.promote()).status).toBe(200);
  expect((await exportProfile(h.db.pool, c.tenantId)).profile.experiments[0]).toMatchObject({
    status: "concluded",
    winnerVariantKey,
  });
});

it("rejects a partly settled cohort, changed holdouts and uncertain profit", async () => {
  const c = await cohort();
  await h.db.pool.query(
    `insert into convert.order_profit(tenant_id,order_id,currency_code,gross_cents,discount_cents,refunded_cents,cogs_cents,as_of)
     select tenant_id,order_id,'USD',2200,200,0,800,now()-interval '30 minutes'
     from convert.order_receipts where tenant_id=$1 and order_id <> 'order-1'`,
    [c.tenantId],
  );
  await c.blocked("profit_incomplete");
  await c.settle(0, 20);
  await h.db.pool.query(
    "update convert.experiment_profit_policies set min_win_probability=1 where tenant_id=$1",
    [c.tenantId],
  );
  await c.blocked("profit_uncertain");
  await h.db.pool.query(
    "update convert.experiment_exposures set is_holdout=false where tenant_id=$1 and is_holdout",
    [c.tenantId],
  );
  await c.blocked("profit_mismatch");
});

it("purges profit records with their owner and refuses delayed policy imports after erasure", async () => {
  const c = await cohort();
  await c.settle(0, 10);
  await withTenantTransaction(h.db.pool, c.tenantId, async (client) => {
    await client.query("select convert.redact_customer_orders($1,array['order-1'])", [c.tenantId]);
    const cost = await client.query("select count(*)::int as n from convert.order_profit");
    expect(cost.rows[0].n).toBe(12);
    await client.query("update convert.tenants set status='uninstalled' where tenant_id=$1", [
      c.tenantId,
    ]);
    await client.query("select convert.redact_tenant_order_receipts($1)", [c.tenantId]);
    await client.query("select convert.redact_tenant_shop_data($1)", [c.tenantId]);
    expect((await client.query("select * from convert.order_profit")).rows).toHaveLength(0);
    expect(
      (await client.query("select * from convert.experiment_profit_policies")).rows,
    ).toHaveLength(0);
  });
  await expect(
    h.db.pool.query(
      "insert into convert.experiment_profit_policies values ($1,$2,'USD',3600,0.8)",
      [c.tenantId, experimentKey],
    ),
  ).rejects.toMatchObject({ code: "22023" });
});

it("blocks a withdrawn cost and a positive lift when both variants lose money", async () => {
  const c = await cohort();
  await c.settle(0, 30);
  await h.db.pool.query(
    `update convert.order_profit set cogs_cents=null, as_of=now()-interval '20 minutes'
     where tenant_id=$1 and order_id='order-1'`,
    [c.tenantId],
  );
  await c.blocked("profit_incomplete");
  await h.db.pool.query(
    `update convert.order_profit set cogs_cents=case when order_id='order-1' then 10000 else 2800 end,as_of=now()
      where tenant_id=$1`,
    [c.tenantId],
  );
  expect(await c.overview()).toMatchObject({ profit: { incrementalCents: 22400 } });
  await c.blocked("profit_not_positive");
});
