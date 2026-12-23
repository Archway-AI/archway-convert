import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ArchwayCommercePostPurchaseChargePort, type ChargeRequest } from "../src/index.ts";

const ORG_ID = "0192f5a8-7b2e-7c3d-9a41-5e6f7a8b9c0d";
const ORDER_GID = "gid://shopify/Order/1001";

interface RecordedSinkRequest {
  readonly method: string;
  readonly pathname: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Record<string, unknown>;
}

function sampleChargeRequest(overrides: Partial<ChargeRequest> = {}): ChargeRequest {
  return {
    tenantId: ORG_ID,
    orderId: ORDER_GID,
    idempotencyKey: "a".repeat(64),
    variantId: "gid://shopify/ProductVariant/42",
    quantity: 1,
    discountPercent: 10,
    currencyCode: "USD",
    expectedChargeCents: 1800,
    ...overrides,
  };
}

describe("ArchwayCommercePostPurchaseChargePort shadow fence", () => {
  const sinkRequests: RecordedSinkRequest[] = [];
  let sinkServer: ReturnType<typeof createServer>;
  let sinkUrl = "";

  beforeAll(async () => {
    sinkServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      sinkRequests.push({
        method: req.method ?? "GET",
        pathname: url.pathname,
        headers: { ...req.headers },
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => sinkServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = sinkServer.address() as AddressInfo;
    sinkUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => sinkServer.close(() => resolve()));
  });

  it("intercepts off-session post-purchase charges with shdw_charge_* receipts and 0 live Commerce calls", async () => {
    sinkRequests.length = 0;
    let liveCommerceCalls = 0;

    const guardedFetch: typeof fetch = (input, init) => {
      const targetUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!targetUrl.startsWith(sinkUrl)) {
        liveCommerceCalls += 1;
        throw new Error(`live_commerce_charge_must_not_run:${targetUrl}`);
      }
      return fetch(input, init);
    };

    const port = new ArchwayCommercePostPurchaseChargePort({
      orgId: ORG_ID,
      orderId: ORDER_GID,
      adminBaseUrl: "https://admin.commerce.example",
      adminToken: "synthetic-admin-token-0123456789",
      resolveAcceptSession: () => ({
        checkoutOrigin: "https://checkout.commerce.example",
        sessionId: "sess_shadow_1",
        proof: "proof_shadow_1",
      }),
      fetch: guardedFetch,
      shadowMode: true,
      shadowSinkUrl: sinkUrl,
    });

    const req = sampleChargeRequest();
    const outcome = await port.addOrderLineAndChargeOffSession(req);
    expect(outcome).toBe("succeeded");
    expect(liveCommerceCalls).toBe(0);

    // Reconciliation and offer listing work purely from shadow receipts with 0 live Commerce reads.
    expect(await port.reconcile(req.idempotencyKey)).toBe("succeeded");
    expect(await port.reconcile("b".repeat(64))).toBe("not_found");
    const offers = await port.listOffers();
    expect(offers).toHaveLength(1);
    expect(offers[0]!.provider).toBe("shadow");
    expect(offers[0]!.providerPaymentId).toMatch(/^shdw_charge_/);
    expect(offers[0]!.status).toBe("charged");
    expect(liveCommerceCalls).toBe(0);

    const chargeCalls = sinkRequests.filter(
      (r) => r.pathname === "/webhook/convert/post-purchase-charge",
    );
    expect(chargeCalls).toHaveLength(1);
    expect(chargeCalls[0]!.headers["x-archway-shadow-sink"]).toBe("1");
    expect(chargeCalls[0]!.body.chargeId).toMatch(/^shdw_charge_/);
    expect(chargeCalls[0]!.body.expectedChargeCents).toBe(1800);
  });

  it("auto-fences when CONVERT_SHADOW_MODE=1 is set in process.env", async () => {
    const prevMode = process.env.CONVERT_SHADOW_MODE;
    const prevSink = process.env.CONVERT_SHADOW_SINK_URL;
    process.env.CONVERT_SHADOW_MODE = "1";
    delete process.env.CONVERT_SHADOW_SINK_URL;
    let liveCalls = 0;
    const logs: string[] = [];
    try {
      const port = new ArchwayCommercePostPurchaseChargePort({
        orgId: ORG_ID,
        orderId: ORDER_GID,
        adminBaseUrl: "https://admin.commerce.example",
        adminToken: "synthetic-admin-token-0123456789",
        resolveAcceptSession: () => ({
          checkoutOrigin: "https://checkout.commerce.example",
          sessionId: "sess_shadow_env",
          proof: "proof_shadow_env",
        }),
        fetch: async () => {
          liveCalls += 1;
          throw new Error("must_not_call_live_commerce");
        },
        shadowLog: (line) => logs.push(line),
      });
      const outcome = await port.addOrderLineAndChargeOffSession(
        sampleChargeRequest({ idempotencyKey: "c".repeat(64) }),
      );
      expect(outcome).toBe("succeeded");
      expect(liveCalls).toBe(0);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("shdw_charge_");
    } finally {
      if (prevMode === undefined) delete process.env.CONVERT_SHADOW_MODE;
      else process.env.CONVERT_SHADOW_MODE = prevMode;
      if (prevSink === undefined) delete process.env.CONVERT_SHADOW_SINK_URL;
      else process.env.CONVERT_SHADOW_SINK_URL = prevSink;
    }
  });
});
