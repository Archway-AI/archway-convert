import { describe, expect, it, vi } from "vitest";
import {
  ArchwayCommercePostPurchaseChargePort,
  acceptPostPurchaseOffer,
  createArchwayCommercePostPurchaseChargePort,
  listCommercePostPurchaseOffers,
  mapCommerceAcceptResponse,
  mapCommerceOfferStatus,
  renderPostPurchaseOffer,
  type ChargeRequest,
  type CommercePostPurchaseOfferRecord,
  type PostPurchaseSession,
} from "../src/index.ts";
import { InMemoryLedger } from "../src/testing.ts";

const ORG_ID = "0192f5a8-7b2e-7c3d-9a41-5e6f7a8b9c0d";
const ORDER_GID = "gid://shopify/Order/1001";
const ADMIN_BASE = "https://admin.commerce.example";
const CHECKOUT_ORIGIN = "https://checkout.commerce.example";
const ADMIN_TOKEN = "test-admin-token-0123456789";

function sampleChargeRequest(overrides: Partial<ChargeRequest> = {}): ChargeRequest {
  return {
    tenantId: ORG_ID,
    orderId: ORDER_GID,
    idempotencyKey: "a".repeat(64),
    variantId: "gid://shopify/ProductVariant/42",
    quantity: 1,
    discountPercent: 0,
    currencyCode: "USD",
    expectedChargeCents: 2000,
    ...overrides,
  };
}

function sampleOfferRecord(
  overrides: Partial<CommercePostPurchaseOfferRecord> = {},
): CommercePostPurchaseOfferRecord {
  return {
    id: "0192f5a8-0000-7000-8000-000000000001",
    orderId: "0192f5a8-0000-7000-8000-000000000002",
    checkoutId: "0192f5a8-0000-7000-8000-000000000003",
    blockId: "offer",
    variantId: "0192f5a8-0000-7000-8000-000000000004",
    quantity: 1,
    idempotencyKey: "a".repeat(64),
    unitMinor: "2000",
    taxMinor: "260",
    totalMinor: "2260",
    currency: "USD",
    status: "charged",
    provider: "stripe",
    providerPaymentId: "pi_test_123",
    orderLineId: "0192f5a8-0000-7000-8000-000000000005",
    editId: "0192f5a8-0000-7000-8000-000000000006",
    errorCode: null,
    createdAt: "2026-12-23T12:00:00.000Z",
    completedAt: "2026-12-23T12:00:02.000Z",
    ...overrides,
  };
}

describe("Archway Commerce post-purchase charge port", () => {
  it("maps every Commerce POST /checkouts/blocks response status accurately", () => {
    expect(mapCommerceAcceptResponse(200, { status: "charged", message: "Added" })).toBe(
      "succeeded",
    );
    expect(
      mapCommerceAcceptResponse(200, {
        status: "requires_action",
        checkoutUrl: "https://checkout.commerce.example/c/1",
      }),
    ).toBe("requires_action");
    expect(
      mapCommerceAcceptResponse(200, {
        status: "new_checkout",
        ineligible_reason: "no_saved_payment_method",
        checkoutUrl: "https://checkout.commerce.example/c/2",
      }),
    ).toBe("declined");
    expect(mapCommerceAcceptResponse(200, { status: "unexpected" })).toBe("transient_error");
    expect(mapCommerceAcceptResponse(402, { status: "failed", error: "Declined" })).toBe(
      "declined",
    );
    expect(mapCommerceAcceptResponse(403, { error: "Expired" })).toBe("declined");
    expect(
      mapCommerceAcceptResponse(409, {
        status: "ineligible",
        ineligible_reason: "out_of_stock",
        error: "Sold out",
      }),
    ).toBe("declined");
    expect(
      mapCommerceAcceptResponse(409, {
        status: "ineligible",
        ineligible_reason: "in_progress",
        error: "Already in flight",
      }),
    ).toBe("transient_error");
    expect(mapCommerceAcceptResponse(409, { status: "failed", error: "Refunded" })).toBe(
      "declined",
    );
    expect(mapCommerceAcceptResponse(503, { status: "pending", error: "Unknown" })).toBe(
      "transient_error",
    );
    expect(mapCommerceAcceptResponse(429, { error: "Rate limited" })).toBe("transient_error");
    expect(mapCommerceAcceptResponse(500, { error: "Internal" })).toBe("transient_error");
  });

  it("maps every Commerce postPurchaseOffers status accurately", () => {
    expect(mapCommerceOfferStatus("charged")).toBe("succeeded");
    expect(mapCommerceOfferStatus("requires_action")).toBe("requires_action");
    expect(mapCommerceOfferStatus("failed")).toBe("declined");
    expect(mapCommerceOfferStatus("expired")).toBe("declined");
    expect(mapCommerceOfferStatus("pending")).toBe("transient_error");
  });

  it("rejects non-HTTPS base origins unless allowInsecureLoopback is explicitly enabled", () => {
    expect(
      () =>
        new ArchwayCommercePostPurchaseChargePort({
          orgId: ORG_ID,
          orderId: ORDER_GID,
          adminBaseUrl: "http://admin.commerce.example",
          adminToken: ADMIN_TOKEN,
          resolveAcceptSession: () => null,
        }),
    ).toThrow(/HTTPS/i);

    expect(
      () =>
        new ArchwayCommercePostPurchaseChargePort({
          orgId: ORG_ID,
          orderId: ORDER_GID,
          adminBaseUrl: "https://user:pass@admin.commerce.example",
          adminToken: ADMIN_TOKEN,
          resolveAcceptSession: () => null,
        }),
    ).toThrow(/credentials/i);

    expect(
      () =>
        new ArchwayCommercePostPurchaseChargePort({
          orgId: ORG_ID,
          orderId: ORDER_GID,
          adminBaseUrl: "http://127.0.0.1:4100",
          adminToken: ADMIN_TOKEN,
          allowInsecureLoopback: true,
          resolveAcceptSession: () => null,
        }),
    ).not.toThrow();
  });

  it("posts sessionId, proof, and idempotencyKey with matching Origin to /checkouts/blocks", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({ status: "charged", message: "Added" }, { status: 200 }),
    );
    const port = createArchwayCommercePostPurchaseChargePort({
      orgId: ORG_ID,
      orderId: ORDER_GID,
      adminBaseUrl: ADMIN_BASE,
      adminToken: ADMIN_TOKEN,
      fetch: fetchMock,
      resolveAcceptSession: () => ({
        checkoutOrigin: CHECKOUT_ORIGIN,
        sessionId: "cs_live_123",
        proof: "signed-proof-token",
      }),
    });

    const outcome = await port.addOrderLineAndChargeOffSession(sampleChargeRequest());
    expect(outcome).toBe("succeeded");
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${CHECKOUT_ORIGIN}/checkouts/blocks`);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("origin")).toBe(CHECKOUT_ORIGIN);
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(init?.body))).toEqual({
      sessionId: "cs_live_123",
      proof: "signed-proof-token",
      idempotencyKey: "a".repeat(64),
    });
  });

  it("fails closed on tenant/order mismatch, missing session, or non-HTTPS checkoutOrigin", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const port = createArchwayCommercePostPurchaseChargePort({
      orgId: ORG_ID,
      orderId: ORDER_GID,
      adminBaseUrl: ADMIN_BASE,
      adminToken: ADMIN_TOKEN,
      fetch: fetchMock,
      resolveAcceptSession: (req) =>
        req.variantId === "http-origin"
          ? { checkoutOrigin: "http://evil.example", sessionId: "cs_1", proof: "p" }
          : null,
    });

    expect(
      await port.addOrderLineAndChargeOffSession(sampleChargeRequest({ tenantId: "other-org" })),
    ).toBe("declined");
    expect(
      await port.addOrderLineAndChargeOffSession(sampleChargeRequest({ orderId: "9999" })),
    ).toBe("declined");
    expect(await port.addOrderLineAndChargeOffSession(sampleChargeRequest())).toBe("declined");
    expect(
      await port.addOrderLineAndChargeOffSession(sampleChargeRequest({ variantId: "http-origin" })),
    ).toBe("declined");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lists post-purchase offers and reconciles by exact idempotencyKey without false not_found on errors", async () => {
    const key = "k".repeat(64);
    const otherKey = "b".repeat(64);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          postPurchaseOffers: [
            sampleOfferRecord({ idempotencyKey: otherKey, status: "failed" }),
            sampleOfferRecord({ idempotencyKey: key, status: "charged" }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          postPurchaseOffers: [sampleOfferRecord({ idempotencyKey: key, status: "pending" })],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          postPurchaseOffers: [sampleOfferRecord({ idempotencyKey: otherKey, status: "charged" })],
        }),
      )
      .mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ malformed: true }, { status: 200 }))
      .mockRejectedValueOnce(new Error("socket hang up"));

    const offers = await listCommercePostPurchaseOffers({
      adminBaseUrl: ADMIN_BASE,
      adminToken: ADMIN_TOKEN,
      orgId: ORG_ID,
      orderId: ORDER_GID,
      fetch: fetchMock,
    });
    expect(offers).toHaveLength(2);
    const [firstUrl, firstInit] = fetchMock.mock.calls[0]!;
    expect(firstUrl).toBe(`${ADMIN_BASE}/admin/v1/orgs/${ORG_ID}/orders/1001/post-purchase-offers`);
    expect(firstInit?.redirect).toBe("error");
    expect(new Headers(firstInit?.headers).get("authorization")).toBe(`Bearer ${ADMIN_TOKEN}`);

    const port = createArchwayCommercePostPurchaseChargePort({
      orgId: ORG_ID,
      orderId: ORDER_GID,
      adminBaseUrl: ADMIN_BASE,
      adminToken: ADMIN_TOKEN,
      fetch: fetchMock,
      resolveAcceptSession: () => null,
    });

    expect(await port.reconcile(key)).toBe("transient_error"); // pending row
    expect(await port.reconcile(key)).toBe("not_found"); // absent key
    expect(await port.reconcile(key)).toBe("transient_error"); // 503 error
    expect(await port.reconcile(key)).toBe("transient_error"); // malformed response
    expect(await port.reconcile(key)).toBe("transient_error"); // network error
  });

  it("converges a 503 pending accept via reconcile inside acceptPostPurchaseOffer with zero duplicate charge", async () => {
    const ledger = new InMemoryLedger();
    let acceptCalls = 0;
    let recordedKey: string | undefined;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url);
      if (target.endsWith("/checkouts/blocks")) {
        acceptCalls += 1;
        const parsed = JSON.parse(String(init?.body)) as { idempotencyKey: string };
        recordedKey = parsed.idempotencyKey;
        return Response.json(
          { status: "pending", error: "Stripe answer unknown" },
          { status: 503 },
        );
      }
      if (target.endsWith("/post-purchase-offers")) {
        return Response.json({
          postPurchaseOffers: recordedKey
            ? [sampleOfferRecord({ idempotencyKey: recordedKey, status: "charged" })]
            : [],
        });
      }
      throw new Error(`Unexpected URL: ${target}`);
    });

    const session: PostPurchaseSession = {
      tenantId: ORG_ID,
      orderId: ORDER_GID,
      signingKey: "test-only-signing-key",
      stepStartedAt: 1_000,
      paymentSucceeded: true,
      funnel: {
        key: "commerce_funnel",
        blockType: "post_purchase_funnel",
        surface: "post_purchase",
        slot: "purchase.checkout.post-purchase.render",
        displayOrder: 0,
        enabled: true,
        steps: [{ stepKey: "step_one", heading: "One-click add", variantId: "v_1" }],
      },
      rulesets: [],
      context: {
        cart: { currencyCode: "USD", subtotalCents: 2000, lines: [] },
        catalog: [
          {
            variantId: "v_1",
            productId: "p_1",
            collectionIds: [],
            priceCents: 2000,
            available: true,
          },
        ],
      },
    };
    const rendered = renderPostPurchaseOffer(session, 1_000);
    expect(rendered.status).toBe("offered");
    if (rendered.status !== "offered") throw new Error("expected offered");

    const chargePort = createArchwayCommercePostPurchaseChargePort({
      orgId: ORG_ID,
      orderId: ORDER_GID,
      adminBaseUrl: ADMIN_BASE,
      adminToken: ADMIN_TOKEN,
      fetch: fetchMock,
      resolveAcceptSession: () => ({
        checkoutOrigin: CHECKOUT_ORIGIN,
        sessionId: "cs_reconcile_1",
        proof: "proof_reconcile_1",
      }),
    });

    const first = await acceptPostPurchaseOffer({
      session,
      offer: rendered.offer,
      now: 2_000,
      chargePort,
      ledger,
    });
    expect(first.status).toBe("transient_error");
    expect(acceptCalls).toBe(1);

    const retry = await acceptPostPurchaseOffer({
      session,
      offer: rendered.offer,
      now: 3_000,
      chargePort,
      ledger,
    });
    expect(retry.status).toBe("charged");
    expect(retry.event?.name).toBe("post_purchase_accepted");
    expect(acceptCalls).toBe(1);
  });
});
