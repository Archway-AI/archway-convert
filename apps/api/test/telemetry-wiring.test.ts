import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { assignExperimentBucket } from "@archwayai/convert-rules-engine";
import { ADMIN_TOKEN, SUBJECT_KEY, createHarness, P, V, type Harness } from "./support/harness.ts";

const EXPERIMENT = "exp_thank_you_monetize_v1";
const THANK_YOU = "thank_you_after_details";

let h: Harness;
let tenantId: string;

function findCart(tenant: string, prefix = "telemetry-cart"): string {
  for (let i = 0; i < 1000; i++) {
    const token = `${prefix}-${i}`;
    const assignment = assignExperimentBucket({
      tenantSecret: SUBJECT_KEY.reveal(),
      tenantId: tenant,
      subjectToken: token,
      experiment: {
        experimentId: EXPERIMENT,
        status: "running",
        variants: [
          { variantKey: "control", weight: 20, isHoldout: true },
          { variantKey: "monetize_upsell", weight: 80, isHoldout: false },
        ],
      },
    });
    if (assignment.assigned && assignment.variantKey === "monetize_upsell") return token;
  }
  throw new Error("no treatment cart");
}

const render = (cartToken: string) =>
  h.signedPost("/v1/checkout-blocks/render", {
    tenantId,
    slot: THANK_YOU,
    cartToken,
    cartLines: [
      {
        lineId: "line-4",
        productId: P(4),
        variantId: V(4),
        quantity: 1,
        unitPriceCents: 3000,
        attributes: [{ key: "Character", value: "Hero" }],
      },
    ],
    subtotalCents: 3000,
    countryCode: "US",
    currencyCode: "USD",
  });

async function metric(name: string, labels: Record<string, string>): Promise<number> {
  const res = await h.app.request("/v1/metrics", {
    headers: { authorization: "Bearer " + ADMIN_TOKEN.reveal() },
  });
  expect(res.status).toBe(200);
  const wanted = Object.entries(labels).map(([k, v]) => `${k}="${v}"`);
  const line = (await res.text())
    .split("\n")
    .find((l) => l.startsWith(name + "{") && wanted.every((w) => l.includes(w)));
  return line === undefined ? 0 : Number(line.slice(line.lastIndexOf(" ") + 1));
}

beforeAll(async () => {
  h = await createHarness({ renderTimeoutMs: 150 });
  tenantId = await h.provisionTenant("4301", true);
});
afterAll(async () => h.db.drop());

it("exports snapshot cache lookups and fail-open counters on /v1/metrics", async () => {
  const cache = (result: string) =>
    metric("convert_cache_lookups_total", { cache: "workspace_snapshot", result });
  const timeouts = () =>
    metric("convert_fail_open_total", { component: "checkout_render", reason: "timeout" });
  expect(await cache("miss")).toBe(0);
  expect(await cache("hit")).toBe(0);
  expect(await timeouts()).toBe(0);

  const cart = findCart(tenantId);
  expect((await render(cart)).status).toBe(200);
  expect(await cache("miss")).toBeGreaterThanOrEqual(1);
  expect((await render(cart)).status).toBe(200);
  expect(await cache("hit")).toBeGreaterThanOrEqual(1);

  h.hostPort.delayCatalog(600);
  const slow = await render(cart);
  expect(slow.status).toBe(200);
  expect(JSON.parse(await slow.text())).toMatchObject({ failOpen: true, blocks: [] });
  h.hostPort.delayCatalog(0);
  expect(await timeouts()).toBeGreaterThanOrEqual(1);
});

it("counts a clock-detected render deadline as a timeout, not an error", async () => {
  const counter = (reason: string) =>
    metric("convert_fail_open_total", { component: "checkout_render", reason });
  const timeoutsBefore = await counter("timeout");
  const errorsBefore = await counter("error");
  // The host answers, then the clock jumps past the budget before the real timer (150ms) can fire.
  const resolve = h.hostPort.resolveCatalogVariants.bind(h.hostPort);
  let skewMs = 0;
  const realNow = Date.now.bind(Date);
  const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skewMs);
  h.hostPort.resolveCatalogVariants = async (input) => {
    const result = await resolve(input);
    skewMs = 1_000;
    return result;
  };
  try {
    const res = await render(findCart(tenantId));
    expect(res.status).toBe(200);
    expect(JSON.parse(await res.text())).toMatchObject({ failOpen: true, blocks: [] });
  } finally {
    now.mockRestore();
    h.hostPort.resolveCatalogVariants = resolve;
  }
  expect(await counter("timeout")).toBe(timeoutsBefore + 1);
  expect(await counter("error")).toBe(errorsBefore);
});

it("records a failure during the exposure commit as one fail-open error", async () => {
  const counter = (reason: string) =>
    metric("convert_fail_open_total", { component: "checkout_render", reason });
  const timeoutsBefore = await counter("timeout");
  const errorsBefore = await counter("error");
  // The latch has already entered its committing state when this deferred trigger rejects the COMMIT itself.
  await h.db.pool.query(`
    create function convert.test_commit_fails() returns trigger language plpgsql as
      $$ begin raise exception 'commit blocked'; end $$;
    create constraint trigger test_commit_fails after insert on convert.experiment_exposures
      deferrable initially deferred for each row execute function convert.test_commit_fails();`);
  try {
    const res = await render(findCart(tenantId, "commit-failure-cart"));
    expect(res.status).toBe(200);
    expect(JSON.parse(await res.text())).toMatchObject({ failOpen: true, blocks: [] });
  } finally {
    await h.db.pool.query(
      "drop trigger test_commit_fails on convert.experiment_exposures; drop function convert.test_commit_fails()",
    );
  }
  expect(await counter("error")).toBe(errorsBefore + 1);
  expect(await counter("timeout")).toBe(timeoutsBefore);
});
