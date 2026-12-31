import { createHmac, randomUUID } from "node:crypto";
import { withTenantTransaction } from "@archwayai/convert-db";
import { Secret } from "@archwayai/convert-host";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SHOPIFY_EXTENSION_ORIGIN } from "../src/index.ts";
import { createHarness, P, V, type Harness } from "./support/harness.ts";

const API_KEY = "shopify-api-key-" + randomUUID();
const APP_SECRET = "shopify-app-secret-" + randomUUID();
const SHOP = "session-orders.myshopify.com";
const SURVEY = "srv_post_purchase_attribution";
const CUSTOMER = "gid://shopify/Customer/1";
const DAY_MS = 24 * 60 * 60 * 1000;

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function sessionToken(nowMs: number, claims: Record<string, unknown> = {}): string {
  const iat = Math.floor(nowMs / 1000) - 5;
  const input =
    b64({ alg: "HS256", typ: "JWT" }) +
    "." +
    b64({
      iss: `https://${SHOP}/admin`,
      dest: SHOP,
      aud: API_KEY,
      sub: CUSTOMER,
      exp: iat + 300,
      nbf: iat,
      iat,
      jti: randomUUID(),
      ...claims,
    });
  return input + "." + createHmac("sha256", APP_SECRET).update(input).digest("base64url");
}

describe("checkout-session order verification (H-4)", () => {
  let h: Harness;
  let tenantId: string;
  let clock: number;
  let seq = 0;
  const nextOrder = () => `gid://shopify/Order/${700_000 + ++seq}`;

  const bearer = (path: string, body: unknown, token = sessionToken(clock)) =>
    h.app.request(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        origin: SHOPIFY_EXTENSION_ORIGIN,
      },
      body: JSON.stringify(body),
    });
  const owned = (orderId: string, order: Record<string, unknown> = {}) =>
    h.hostPort.setOrderSummary(orderId, {
      status: "found",
      order: { orderId, createdAtMs: clock - DAY_MS, customerId: CUSTOMER, ...order },
    });
  const count = async (table: string, orderId: string) =>
    Number(
      (
        await h.db.pool.query(
          `select count(*)::int as n from convert.${table} where workspace_id = $1 and order_id = $2`,
          [tenantId, orderId],
        )
      ).rows[0].n,
    );
  const response = async (orderId: string) =>
    (
      await h.db.pool.query(
        `select attributed_revenue_cents, currency_code from convert.survey_responses
         where workspace_id = $1 and order_id = $2`,
        [tenantId, orderId],
      )
    ).rows[0] as { attributed_revenue_cents: string | null; currency_code: string | null };

  const impression = (orderId: string) => ({ tenantId, surveyKey: SURVEY, orderId });
  const submit = (orderId: string, extra: Record<string, unknown> = {}) => ({
    tenantId,
    surveyKey: SURVEY,
    orderId,
    selectedOptionKey: "instagram",
    ...extra,
  });
  const clarify = (orderId: string) => ({ tenantId, surveyKey: SURVEY, orderId, freeText: "x" });

  beforeAll(async () => {
    clock = Date.now();
    h = await createHarness({
      shopifyApiKey: API_KEY,
      shopifyAppSecret: new Secret(APP_SECRET),
      now: () => new Date(clock),
    });
    tenantId = await h.provisionTenant("9901", true);
    await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      await client.query(
        `insert into convert.host_connections (workspace_id, host, deployment, shop_domain, api_version, status)
         values ($1, 'shopify', 'shopify', $2, '2026-10', 'active')
         on conflict (workspace_id, host, deployment)
         do update set shop_domain = excluded.shop_domain, status = excluded.status`,
        [tenantId, SHOP],
      );
    });
  });
  afterAll(async () => {
    await h.db.drop();
  });

  describe("surveys", () => {
    it("refuses every survey write for an order the host does not know, before writing", async () => {
      const orderId = nextOrder();
      h.hostPort.setOrderSummary(orderId, { status: "not_found" });
      for (const [path, body] of [
        ["/v1/surveys/impression", impression(orderId)],
        ["/v1/surveys/submit", submit(orderId)],
        ["/v1/surveys/clarify", clarify(orderId)],
      ] as const) {
        const res = await bearer(path, body);
        expect([path, res.status]).toEqual([path, 403]);
        expect(await res.json()).toEqual({ error: "order_not_verified" });
      }
      expect(await count("survey_impressions", orderId)).toBe(0);
      expect(await count("survey_responses", orderId)).toBe(0);
    });

    it("answers 503 when the host cannot confirm the order now", async () => {
      const orderId = nextOrder();
      h.hostPort.setOrderSummary(orderId, { status: "unavailable" });
      for (const [path, body] of [
        ["/v1/surveys/impression", impression(orderId)],
        ["/v1/surveys/submit", submit(orderId)],
        ["/v1/surveys/clarify", clarify(orderId)],
      ] as const) {
        const res = await bearer(path, body);
        expect([path, res.status]).toEqual([path, 503]);
        expect(await res.json()).toEqual({ error: "order_verification_unavailable" });
      }
      expect(await count("survey_responses", orderId)).toBe(0);
    });

    it("refuses another customer's order and orders over 30 days old", async () => {
      const foreign = nextOrder();
      owned(foreign, { customerId: "gid://shopify/Customer/2" });
      const guestOrder = nextOrder();
      owned(guestOrder, { customerId: undefined });
      const old = nextOrder();
      owned(old, { createdAtMs: clock - 31 * DAY_MS });
      for (const [orderId, error] of [
        [foreign, "order_not_verified"],
        [guestOrder, "order_not_verified"],
        [old, "order_too_old"],
      ] as const) {
        const res = await bearer("/v1/surveys/submit", submit(orderId));
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error });
      }
      const recent = nextOrder();
      owned(recent, { createdAtMs: clock - 29 * DAY_MS });
      expect((await bearer("/v1/surveys/submit", submit(recent))).status).toBe(200);
    });

    it("matches the session customer to the order's whether either side is numeric or a GID", async () => {
      for (const [sub, orderCustomer, status] of [
        ["77", "gid://shopify/Customer/77", 200],
        ["gid://shopify/Customer/77", "77", 200],
        ["gid://shopify/Customer/77", "gid://shopify/Customer/77", 200],
        ["77", "gid://shopify/Customer/78", 403],
      ] as const) {
        const orderId = nextOrder();
        owned(orderId, { customerId: orderCustomer });
        const res = await bearer(
          "/v1/surveys/submit",
          submit(orderId),
          sessionToken(clock, { sub }),
        );
        expect([sub, orderCustomer, res.status]).toEqual([sub, orderCustomer, status]);
      }
    });

    it("lets a guest session (no sub) answer for a verified order", async () => {
      const orderId = nextOrder();
      owned(orderId);
      const token = sessionToken(clock, { sub: undefined });
      expect((await bearer("/v1/surveys/impression", impression(orderId), token)).status).toBe(200);
      expect((await bearer("/v1/surveys/submit", submit(orderId), token)).status).toBe(200);
    });

    it("stores the host's subtotal, never the caller's, and bounds the lookup with a signal", async () => {
      const orderId = nextOrder();
      owned(orderId, { subtotalCents: 4250, currencyCode: "EUR" });
      const before = h.hostPort.orderLookups.length;
      const res = await bearer(
        "/v1/surveys/submit",
        submit(orderId, { orderSubtotalCents: 999_999, currencyCode: "USD" }),
      );
      expect(res.status).toBe(200);
      expect(await response(orderId)).toEqual({
        attributed_revenue_cents: "4250",
        currency_code: "EUR",
      });
      const lookup = h.hostPort.orderLookups.slice(before);
      expect(lookup).toHaveLength(1);
      expect(lookup[0]).toMatchObject({ kind: "summary", tenantId, orderId });
      expect(lookup[0]?.signal).toBeInstanceOf(AbortSignal);
    });

    it("drops the caller's subtotal when the host reports none", async () => {
      const orderId = nextOrder();
      owned(orderId);
      await bearer(
        "/v1/surveys/submit",
        submit(orderId, { orderSubtotalCents: 999_999, currencyCode: "USD" }),
      );
      expect((await response(orderId)).attributed_revenue_cents).toBeNull();
    });

    it("leaves HMAC callers unchanged", async () => {
      const orderId = nextOrder();
      h.hostPort.setOrderSummary(orderId, { status: "not_found" });
      const before = h.hostPort.orderLookups.length;
      const res = await h.signedPost(
        "/v1/surveys/submit",
        submit(orderId, { orderSubtotalCents: 1234, currencyCode: "USD" }),
      );
      expect(res.status).toBe(200);
      expect(await response(orderId)).toEqual({
        attributed_revenue_cents: "1234",
        currency_code: "USD",
      });
      expect(h.hostPort.orderLookups.length).toBe(before);
    });

    describe("without getOrderSummary", () => {
      beforeEach(() => {
        const port = h.hostPort as { getOrderSummary?: unknown };
        const summary = port.getOrderSummary;
        delete port.getOrderSummary;
        return () => {
          port.getOrderSummary = summary;
          h.hostPort.setOrderOwnership(undefined);
        };
      });

      it("confirms ownership and takes the subtotal from Convert's order receipt", async () => {
        const orderId = nextOrder();
        await withTenantTransaction(h.db.pool, tenantId, (client) =>
          client.query(
            `insert into convert.order_receipts (workspace_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
             values ($1, $2, '[]', 3100, 'CAD', now())`,
            [tenantId, orderId],
          ),
        );
        const res = await bearer(
          "/v1/surveys/submit",
          submit(orderId, { orderSubtotalCents: 999_999, currencyCode: "USD" }),
        );
        expect(res.status).toBe(200);
        expect(await response(orderId)).toEqual({
          attributed_revenue_cents: "3100",
          currency_code: "CAD",
        });
        expect(h.hostPort.orderLookups.at(-1)).toMatchObject({ kind: "ownership", orderId });
      });

      it("ignores the caller's subtotal without a receipt and maps ownership failures", async () => {
        const orderId = nextOrder();
        await bearer(
          "/v1/surveys/submit",
          submit(orderId, { orderSubtotalCents: 999_999, currencyCode: "USD" }),
        );
        expect((await response(orderId)).attributed_revenue_cents).toBeNull();
        for (const [outcome, status] of [
          ["not_found", 403],
          ["unavailable", 503],
        ] as const) {
          h.hostPort.setOrderOwnership(outcome);
          expect((await bearer("/v1/surveys/submit", submit(nextOrder()))).status).toBe(status);
        }
      });
    });
  });

  describe("checkout-blocks render", () => {
    const render = (orderId: string | undefined, token?: string, lines?: unknown[]) =>
      bearer(
        "/v1/checkout-blocks/render",
        {
          tenantId,
          slot: "thank_you_after_details",
          cartToken: "cart-" + randomUUID(),
          cartLines: lines ?? [
            { lineId: "l1", productId: P(1), variantId: V(1), quantity: 1, unitPriceCents: 3000 },
          ],
          subtotalCents: 3000,
          currencyCode: "USD",
          countryCode: "US",
          ...(orderId !== undefined && { orderId }),
        },
        token,
      );

    it("keeps only a verified orderId and caches the verification", async () => {
      const verified = nextOrder();
      owned(verified);
      const unknown = nextOrder();
      h.hostPort.setOrderSummary(unknown, { status: "not_found" });
      const before = h.hostPort.orderLookups.length;
      expect((await render(unknown)).status).toBe(200);
      expect((await render(verified)).status).toBe(200);
      expect(await count("survey_impressions", unknown)).toBe(0);
      expect(await count("survey_impressions", verified)).toBe(1);
      expect((await render(unknown)).status).toBe(200);
      expect((await render(verified)).status).toBe(200);
      const lookups = h.hostPort.orderLookups.slice(before);
      expect(lookups.map((l) => l.orderId)).toEqual([unknown, verified]);
      expect(lookups[0]?.signal).toBeInstanceOf(AbortSignal);
    });

    it("never caches an unavailable verification", async () => {
      const orderId = nextOrder();
      h.hostPort.setOrderSummary(orderId, { status: "unavailable" });
      await render(orderId);
      expect(await count("survey_impressions", orderId)).toBe(0);
      owned(orderId);
      await render(orderId);
      expect(await count("survey_impressions", orderId)).toBe(1);
    });

    it("records writes for at most 16 renders per session token, then still renders", async () => {
      const token = sessionToken(clock, { sub: undefined });
      const orders = Array.from({ length: 17 }, () => nextOrder());
      for (const orderId of orders) {
        owned(orderId, { customerId: undefined });
        const res = await render(orderId, token);
        expect(res.status).toBe(200);
        expect(((await res.json()) as { blocks: unknown[] }).blocks.length).toBeGreaterThan(0);
      }
      for (const orderId of orders.slice(0, 16))
        expect(await count("survey_impressions", orderId), orderId).toBe(1);
      expect(await count("survey_impressions", orders[16]!)).toBe(0);
      const fresh = nextOrder();
      owned(fresh, { customerId: undefined });
      await render(fresh, sessionToken(clock, { sub: undefined }));
      expect(await count("survey_impressions", fresh)).toBe(1);
    });

    it("ignores caller inventory on session renders but not HMAC renders", async () => {
      await withTenantTransaction(h.db.pool, tenantId, async (client) => {
        const { rows } = await client.query<{
          definition_json: { rules: { conditions: unknown[] }[] };
        }>(
          "select definition_json from convert.rulesets where workspace_id = $1 and key = 'rs_checkout_hardcover_upgrade'",
          [tenantId],
        );
        const definition = rows[0]!.definition_json;
        definition.rules[0]!.conditions.push({ type: "inventory_level", max: 5 });
        await client.query(
          "update convert.rulesets set definition_json = $2 where workspace_id = $1 and key = 'rs_checkout_hardcover_upgrade'",
          [tenantId, definition],
        );
      });
      const body = {
        tenantId,
        slot: "after_order_summary",
        cartToken: "cart-" + randomUUID(),
        cartLines: [
          {
            lineId: "l2",
            productId: P(2),
            variantId: V(2),
            quantity: 1,
            unitPriceCents: 2000,
            tags: ["softcover"],
            inventoryQuantity: 2,
          },
        ],
        subtotalCents: 2000,
        currencyCode: "USD",
        countryCode: "US",
      };
      const blocks = async (res: Response) =>
        ((await res.json()) as { blocks: unknown[] }).blocks.length;
      const hmac = await h.signedPost("/v1/checkout-blocks/render", body);
      expect(hmac.status).toBe(200);
      expect(await blocks(hmac)).toBe(1);
      const session = await bearer("/v1/checkout-blocks/render", body);
      expect(session.status).toBe(200);
      expect(await blocks(session)).toBe(0);
    });
  });
});
