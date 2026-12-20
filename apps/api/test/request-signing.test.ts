import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CLIENT_ID_HEADER,
  ORG_ID_HEADER,
  SIGNATURE_HEADER,
  signPayload,
  signPayloadV2,
  TENANT_HEADER,
  TIMESTAMP_HEADER,
  verifySignature,
  verifySignatureV2,
  type SignatureBinding,
} from "../src/index.ts";
import {
  createHarness,
  nowSeconds,
  P,
  PROVIDER_SECRET,
  V,
  type Harness,
} from "./support/harness.ts";

const RENDER = "/v1/checkout-blocks/render";
const COMMERCE = "/v1/checkout-blocks/commerce-render";

const renderBody = (tenantId: string, cartToken = "cart-signing") => ({
  tenantId,
  slot: "thank_you_after_details",
  cartToken,
  cartLines: [
    { lineId: "l1", productId: P(1), variantId: V(1), quantity: 1, unitPriceCents: 3000 },
  ],
  subtotalCents: 3000,
  currencyCode: "USD",
});

const commerceBody = (orgId: string, cartToken = "pub_commerce_signing") => ({
  orgId,
  clientId: "app_convert_pilot",
  slot: "thank_you_after_details",
  cartToken,
  cartLines: [{ productId: P(1), variantId: V(1), quantity: 1 }],
  subtotal: "30.00",
  countryCode: "US",
  currencyCode: "USD",
});

/** One fixed set of signed bytes that can be sent to any path. */
function signedV1(body: unknown, timestamp = nowSeconds()) {
  const raw = JSON.stringify(body);
  return {
    raw,
    headers: {
      "content-type": "application/json",
      [TIMESTAMP_HEADER]: timestamp,
      [SIGNATURE_HEADER]: signPayload(PROVIDER_SECRET, raw, timestamp),
    } as Record<string, string>,
  };
}

const send = (h: Harness, path: string, signed: ReturnType<typeof signedV1>, extra = {}) =>
  h.app.request(`http://convert.test${path}`, {
    method: "POST",
    headers: { ...signed.headers, ...extra },
    body: signed.raw,
  });

describe("signed routes: exact mounts and a path-free replay key (H-6)", () => {
  let h: Harness;
  let tenantId: string;

  beforeAll(async () => {
    h = await createHarness({ dedupeReplays: true });
    tenantId = await h.provisionTenant("99601", true);
  });
  afterAll(async () => h.db.drop());

  it("refuses a commerce signature replayed onto another block key or the base route", async () => {
    const signed = signedV1(commerceBody(tenantId));
    const commerce = { [ORG_ID_HEADER]: tenantId, [CLIENT_ID_HEADER]: "app_convert_pilot" };
    const first = await send(h, `${COMMERCE}/blocks/blk_a`, signed, commerce);
    expect(first.status).not.toBe(401);
    for (const path of [`${COMMERCE}/blocks/blk_b`, COMMERCE]) {
      const replay = await send(h, path, signed, commerce);
      expect(replay.status, path).toBe(401);
      expect(await replay.json()).toEqual({ error: "replayed_request" });
    }
  });

  it("refuses a CHECKOUTBLOCKS1 signature replayed onto a sibling signed route", async () => {
    const signed = signedV1(renderBody(tenantId, "cart-sibling"));
    expect((await send(h, RENDER, signed)).status).toBe(200);
    for (const path of ["/v1/checkout-blocks/event", "/v1/post-purchase/offer"]) {
      const replay = await send(h, path, signed);
      expect(replay.status, path).toBe(401);
      expect(await replay.json()).toEqual({ error: "replayed_request" });
    }
  });

  it("answers an unknown signed subpath with a plain 404 that consumes no replay claim", async () => {
    const commerce = { [ORG_ID_HEADER]: tenantId, [CLIENT_ID_HEADER]: "app_convert_pilot" };
    const cases: [string, string, ReturnType<typeof signedV1>, Record<string, string>][] = [
      [`${COMMERCE}/nonexistent`, COMMERCE, signedV1(commerceBody(tenantId, "c404")), commerce],
      [
        `${COMMERCE}/blocks/a/b`,
        COMMERCE,
        signedV1(commerceBody(tenantId, "c404b"), "1"),
        commerce,
      ],
      ["/v1/post-purchase/nonexistent", RENDER, signedV1(renderBody(tenantId, "cart-404")), {}],
    ];
    for (const [missing, real, signed, extra] of cases) {
      const res = await send(h, missing, signed, extra);
      expect(res.status, missing).toBe(404);
      expect(res.headers.get(SIGNATURE_HEADER), missing).toBeNull();
      expect(res.headers.get(TIMESTAMP_HEADER), missing).toBeNull();
      expect(await res.json()).toEqual({ error: "not_found" });
      if (signed.headers[TIMESTAMP_HEADER] === "1") continue;
      const after = await send(h, real, signed, extra);
      expect(after.status, `${real} after ${missing}`).not.toBe(401);
    }
  });
});

describe("replay window saturation fails closed (H-6)", () => {
  it("answers 503 when a tenant's window is full and never evicts a live entry", async () => {
    const h = await createHarness({
      dedupeReplays: true,
      replayGuardLimits: { maxEntries: 10, maxPerTenant: 2 },
    });
    try {
      const tenantA = await h.provisionTenant("99611", true);
      const tenantB = await h.provisionTenant("99612", true);
      const now = Number(nowSeconds());
      const a1 = signedV1(renderBody(tenantA, "a1"), String(now));
      const a2 = signedV1(renderBody(tenantA, "a2"), String(now - 1));
      const a3 = signedV1(renderBody(tenantA, "a3"), String(now - 2));
      expect((await send(h, RENDER, a1)).status).toBe(200);
      expect((await send(h, RENDER, a2)).status).toBe(200);

      const saturated = await send(h, RENDER, a3);
      expect(saturated.status).toBe(503);
      expect(saturated.headers.get("retry-after")).toBe("5");
      expect(await saturated.json()).toEqual({ error: "replay_guard_saturated" });

      for (const seen of [a1, a2]) {
        const replay = await send(h, RENDER, seen);
        expect(replay.status).toBe(401);
        expect(await replay.json()).toEqual({ error: "replayed_request" });
      }
      // Another tenant still has room in the global window.
      expect((await send(h, RENDER, signedV1(renderBody(tenantB, "b1")))).status).toBe(200);
    } finally {
      await h.db.drop();
    }
  });

  it("answers 503 when the global window is full across tenants", async () => {
    const h = await createHarness({
      dedupeReplays: true,
      replayGuardLimits: { maxEntries: 2, maxPerTenant: 2 },
    });
    try {
      const tenantA = await h.provisionTenant("99621", true);
      const tenantB = await h.provisionTenant("99622", true);
      const a1 = signedV1(renderBody(tenantA, "a1"));
      expect((await send(h, RENDER, a1)).status).toBe(200);
      expect((await send(h, RENDER, signedV1(renderBody(tenantB, "b1")))).status).toBe(200);
      const full = await send(h, RENDER, signedV1(renderBody(tenantB, "b2")));
      expect(full.status).toBe(503);
      expect(full.headers.get("retry-after")).toBe("5");
      expect((await send(h, RENDER, a1)).status).toBe(401);
    } finally {
      await h.db.drop();
    }
  });
});

describe("v2 domain-separated signatures (H-6)", () => {
  let h: Harness;
  let tenantId: string;

  beforeAll(async () => {
    h = await createHarness({ dedupeReplays: true });
    tenantId = await h.provisionTenant("99631", true);
  });
  afterAll(async () => h.db.drop());

  function signedV2(path: string, body: unknown, binding: Partial<SignatureBinding> = {}) {
    const raw = JSON.stringify(body);
    const timestamp = nowSeconds();
    const signature = signPayloadV2(PROVIDER_SECRET, raw, timestamp, {
      method: "POST",
      path,
      tenantScope: tenantId,
      ...binding,
    });
    return {
      raw,
      headers: {
        "content-type": "application/json",
        [TIMESTAMP_HEADER]: timestamp,
        [SIGNATURE_HEADER]: signature,
      } as Record<string, string>,
    };
  }

  function verifyResponse(res: Response, raw: string, path: string, scope = tenantId) {
    const binding = { method: "POST", path, tenantScope: scope };
    const base = {
      secret: PROVIDER_SECRET,
      rawBody: raw,
      signature: res.headers.get(SIGNATURE_HEADER) ?? undefined,
      timestamp: res.headers.get(TIMESTAMP_HEADER) ?? undefined,
      now: new Date(),
    };
    return {
      ok: verifySignatureV2({ ...base, binding, direction: "response" }),
      asRequest: verifySignatureV2({ ...base, binding, direction: "request" }),
      otherPath: verifySignatureV2({
        ...base,
        binding: { ...binding, path: "/v1/checkout-blocks/event" },
        direction: "response",
      }),
    };
  }

  it("round-trips a v2 request and signs the response with v2 over the same request shape", async () => {
    for (const tenantHeader of [true, false]) {
      const signed = signedV2(RENDER, renderBody(tenantId, `v2-${tenantHeader}`));
      const res = await send(h, RENDER, signed, tenantHeader ? { [TENANT_HEADER]: tenantId } : {});
      expect(res.status).toBe(200);
      const raw = await res.text();
      expect(res.headers.get(SIGNATURE_HEADER)).toMatch(/^v2=[0-9a-f]{64}$/);
      const checks = verifyResponse(res, raw, RENDER);
      expect(checks.ok).toEqual({ ok: true, version: "v2" });
      expect(checks.asRequest).toEqual({ ok: false, reason: "invalid_signature" });
      expect(checks.otherPath).toEqual({ ok: false, reason: "invalid_signature" });
    }
  });

  it("refuses a v2 signature bound to another method, path, tenant or direction", async () => {
    const otherTenant = "0195f6a8-3c1e-7d2a-9b4f-000000000001";
    const body = renderBody(tenantId, "v2-tamper");
    const raw = JSON.stringify(body);
    const ts = nowSeconds();
    const binding = { method: "POST", path: RENDER, tenantScope: tenantId };
    const variants: [string, () => string][] = [
      ["method", () => signPayloadV2(PROVIDER_SECRET, raw, ts, { ...binding, method: "PUT" })],
      [
        "path",
        () =>
          signPayloadV2(PROVIDER_SECRET, raw, ts, {
            ...binding,
            path: "/v1/checkout-blocks/event",
          }),
      ],
      [
        "tenant",
        () => signPayloadV2(PROVIDER_SECRET, raw, ts, { ...binding, tenantScope: otherTenant }),
      ],
      ["direction", () => signPayloadV2(PROVIDER_SECRET, raw, ts, binding, "response")],
    ];
    for (const [label, sign] of variants) {
      const res = await h.app.request(`http://convert.test${RENDER}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [TIMESTAMP_HEADER]: ts,
          [SIGNATURE_HEADER]: sign(),
        },
        body: raw,
      });
      expect(res.status, label).toBe(401);
      expect(await res.json(), label).toEqual({ error: "invalid_signature" });
    }
  });

  it("requires a timestamp for v2 even where v1 may omit it", () => {
    const raw = "{}";
    const binding = { method: "POST", path: RENDER, tenantScope: tenantId };
    const signature = signPayloadV2(PROVIDER_SECRET, raw, "100", binding);
    expect(
      verifySignature({
        secret: PROVIDER_SECRET,
        rawBody: raw,
        signature,
        requireTimestamp: false,
        now: new Date(100_000),
        binding,
      }),
    ).toEqual({ ok: false, reason: "missing_timestamp" });
    expect(
      verifySignature({
        secret: PROVIDER_SECRET,
        rawBody: raw,
        signature,
        timestamp: "100",
        now: new Date(100_000),
      }),
    ).toEqual({ ok: false, reason: "invalid_signature" });
    expect(
      verifySignatureV2({
        secret: PROVIDER_SECRET,
        rawBody: raw,
        signature: signPayload(PROVIDER_SECRET, raw, "100"),
        timestamp: "100",
        now: new Date(100_000),
        binding,
      }),
    ).toEqual({ ok: false, reason: "malformed_signature" });
  });

  it("binds a Commerce v2 signature to the org and answers in v2", async () => {
    const body = commerceBody(tenantId, "cv2");
    const signed = signedV2(COMMERCE, body);
    const res = await send(h, COMMERCE, signed, {
      [ORG_ID_HEADER]: tenantId,
      [CLIENT_ID_HEADER]: "app_convert_pilot",
    });
    expect([200, 204]).toContain(res.status);
    const raw = res.status === 204 ? "" : await res.text();
    expect(verifyResponse(res, raw, COMMERCE).ok).toEqual({ ok: true, version: "v2" });
  });

  it("keeps v1 callers on v1 responses", async () => {
    const signed = signedV1(renderBody(tenantId, "v1-caller"));
    const res = await send(h, RENDER, signed);
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(res.headers.get(SIGNATURE_HEADER)).toMatch(/^v1=/);
    expect(
      verifySignature({
        secret: PROVIDER_SECRET,
        rawBody: raw,
        signature: res.headers.get(SIGNATURE_HEADER) ?? undefined,
        timestamp: res.headers.get(TIMESTAMP_HEADER) ?? undefined,
        now: new Date(),
      }),
    ).toEqual({ ok: true, version: "v1" });
  });
});
