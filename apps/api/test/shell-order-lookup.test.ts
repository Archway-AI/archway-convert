import { createHmac, randomUUID } from "node:crypto";
import { withTenantTransaction } from "@archwayai/convert-db";
import {
  createShopifyShellCatalogHostPort,
  Secret,
  type ConvertHostPort,
} from "@archwayai/convert-host";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createShellOrderLookup } from "../src/runtime/shell-order-lookup.ts";
import { createHarness, type Harness } from "./support/harness.ts";

const API_KEY = "shopify-api-key-" + randomUUID();
const APP_SECRET = "shopify-app-secret-" + randomUUID();
const SHELL_SECRET = "shell-secret-" + randomUUID();
const SHOP = "shell-orders.myshopify.com";
const ORDER = "gid://shopify/Order/19094922854766";
const SURVEY = "srv_post_purchase_attribution";

let h: Harness;
let tenantId: string;
let shopId: string;
let lookup: ConvertHostPort["confirmOrderOwnership"];
let reply: () => Response | Promise<Response>;
let sent: { url: string; headers: Headers; body: string }[];

beforeAll(async () => {
  h = await createHarness({
    shopifyApiKey: API_KEY,
    shopifyAppSecret: new Secret(APP_SECRET),
    // Built as the live service builds it. The fallback has no `getOrderSummary` and cannot write order metafields.
    hostPort: createShopifyShellCatalogHostPort({
      bridgeOrigin: "https://app.example.com",
      secret: new Secret(SHELL_SECRET),
      resolveShopDomain: async () => SHOP,
      fallback: {
        writeOrderMetafield: async () => ({ status: "failed", reason: "no_token" }),
        resolveCatalogVariants: async () => [],
        emitAnalyticsEvent: async () => undefined,
        confirmOrderOwnership: (input) => lookup(input),
      },
    }),
  });
  lookup = createShellOrderLookup({
    pool: h.db.pool,
    appOrigin: "https://app.example.com",
    secret: new Secret(SHELL_SECRET),
    fetchImpl: async (url, init) => {
      sent.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: String(init?.body),
      });
      return reply();
    },
  });
  tenantId = await h.provisionTenant("9902", true);
  await withTenantTransaction(h.db.pool, tenantId, async (client) => {
    await client.query(
      `insert into convert.host_connections (workspace_id, host, deployment, shop_domain, api_version, status)
       values ($1, 'shopify', 'shopify', $2, '2026-10', 'active')
       on conflict (workspace_id, host, deployment)
       do update set shop_domain = excluded.shop_domain, status = excluded.status`,
      [tenantId, SHOP],
    );
    const { rows } = await client.query<{ shop_id: string }>(
      "select shop_id from convert.tenants where workspace_id = $1",
      [tenantId],
    );
    shopId = rows[0]!.shop_id;
  });
});
afterAll(async () => {
  await h.db.drop();
});
beforeEach(() => {
  sent = [];
  reply = () => Response.json({ status: "confirmed" });
});

function submitAnswer(orderId: string) {
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000) - 5;
  const claims = { iss: `https://${SHOP}/admin`, dest: SHOP, aud: API_KEY, exp: iat + 300 };
  const input = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ ...claims, nbf: iat, iat, jti: randomUUID() })}`;
  const token = `${input}.${createHmac("sha256", APP_SECRET).update(input).digest("base64url")}`;
  return h.app.request("/v1/surveys/submit", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      tenantId,
      surveyKey: SURVEY,
      orderId,
      selectedOptionKey: "instagram",
    }),
  });
}

it("signs the store and order the way the Shopify app checks them", async () => {
  expect(await lookup({ tenantId, orderId: ORDER })).toBe("confirmed");
  const [call] = sent;
  expect(call?.url).toBe("https://app.example.com/v1/host/convert/order");
  expect(JSON.parse(call!.body)).toEqual({ shopId, orderId: "19094922854766" });
  const signed = [
    "shopify-shell-convert-order-v1",
    "POST",
    "/v1/host/convert/order",
    call?.headers.get("x-archway-timestamp"),
    call?.headers.get("x-archway-nonce"),
    call?.body,
  ].join("\n");
  expect(call?.headers.get("x-archway-signature")).toBe(
    `v2=${createHmac("sha256", SHELL_SECRET).update(signed).digest("hex")}`,
  );
});

it("treats every answer but a clear yes or no as unavailable", async () => {
  reply = () => Response.json({ status: "not_found" });
  expect(await lookup({ tenantId, orderId: ORDER })).toBe("not_found");
  for (const answer of [
    () => Response.json({ status: "something_else" }),
    () => new Response("not json"),
    () => Response.json({ status: "not_found" }, { status: 404 }),
    () => Response.json({ error: "shopify_access_unavailable" }, { status: 503 }),
    () => Promise.reject(new TypeError("fetch failed")),
  ]) {
    reply = answer;
    expect(await lookup({ tenantId, orderId: ORDER })).toBe("unavailable");
  }
  sent = [];
  expect(await lookup({ tenantId: randomUUID(), orderId: ORDER })).toBe("unavailable");
  expect(sent).toEqual([]);
});

it("stores a shopper's thank-you answer once the app confirms the order", async () => {
  reply = () => Response.json({}, { status: 503 });
  expect((await submitAnswer(ORDER)).status).toBe(503);
  reply = () => Response.json({ status: "confirmed" });
  expect((await submitAnswer(ORDER)).status).toBe(200);
  const { rows } = await h.db.pool.query(
    "select selected_option_key from convert.survey_responses where workspace_id = $1 and order_id = $2",
    [tenantId, ORDER],
  );
  expect(rows).toEqual([{ selected_option_key: "instagram" }]);
});
