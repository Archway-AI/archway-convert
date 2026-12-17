import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Secret } from "@archwayai/convert-host";
import { createInMemoryHostPort } from "@archwayai/convert-host/testing";
import pg from "pg";
import { adminTokenMap } from "../src/admin-auth.ts";
import { createApp, type ApiDeps } from "../src/app.ts";
import { providerSecretsFromMap, signPayload } from "../src/signature.ts";
import {
  adminSessions,
  createHarness,
  nowSeconds,
  PROVIDER_SECRET,
  readSigned,
  SUBJECT_KEY,
  type Harness,
} from "./support/harness.ts";

const SECRET_A = new Secret("tenant-a-provider-secret-0123456789");
const SECRET_B = new Secret("tenant-b-provider-secret-0123456789");

const render = (tenantId: string): Record<string, unknown> => ({
  tenantId,
  slot: "thank_you_after_details",
  cartToken: "cart-sec",
  cartLines: [],
  subtotalCents: 0,
  countryCode: "US",
  currencyCode: "USD",
});

describe("API startup validation", () => {
  const pool = new pg.Pool({ connectionString: "postgres://unused@127.0.0.1:1/none" });
  afterAll(async () => {
    await pool.end();
  });
  const base = (): ApiDeps => ({
    pool,
    hostPort: createInMemoryHostPort(),
    providerSecret: PROVIDER_SECRET,
    subjectHashKey: SUBJECT_KEY,
    resolveAdminSession: adminSessions,
  });

  it("refuses short or missing secrets, ambiguous secret modes, and invalid tolerances", () => {
    expect(() => createApp(base())).not.toThrow();
    expect(() => createApp({ ...base(), providerSecret: new Secret("short") })).toThrow(/16 bytes/);
    expect(() => createApp({ ...base(), providerSecret: new Secret("fifteen-bytes!!") })).toThrow(
      /16 bytes/,
    );
    expect(() => createApp({ ...base(), subjectHashKey: new Secret("tiny") })).toThrow(/16 bytes/);
    expect(() => createApp({ ...base(), providerSecret: undefined })).toThrow(/required/);
    expect(() => createApp({ ...base(), resolveProviderSecret: () => SECRET_A })).toThrow(
      /not both/,
    );
    for (const timestampToleranceSeconds of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(() => createApp({ ...base(), timestampToleranceSeconds })).toThrow(/tolerance/i);
    }
    expect(() => createApp({ ...base(), timestampToleranceSeconds: 0 })).not.toThrow();
  });

  it("refuses empty or short admin tokens and empty actors when building the token map", () => {
    expect(() =>
      adminTokenMap([[new Secret("short"), { actor: "x", allowedTenantIds: "all" }]]),
    ).toThrow(/16 bytes/);
    expect(() =>
      adminTokenMap([[new Secret("0123456789abcdef"), { actor: " ", allowedTenantIds: "all" }]]),
    ).toThrow(/actor/);
    expect(() => adminTokenMap([])).toThrow(/at least one/);
    expect(() =>
      providerSecretsFromMap([["0193f9a2-7c1e-7d4a-8b2c-1234567890ab", new Secret("short")]]),
    ).toThrow(/16 bytes/);
  });
});

describe("signed requests on the live app (per-tenant keys, replay window, raw bytes)", () => {
  let h: Harness;
  let tenantA: string;
  let tenantB: string;
  const secrets = new Map<string, Secret>();

  beforeAll(async () => {
    h = await createHarness({ resolveProviderSecret: (id) => secrets.get(id) ?? null });
    tenantA = await h.provisionTenant("7101", false);
    tenantB = await h.provisionTenant("7102", false);
    secrets.set(tenantA, SECRET_A);
    secrets.set(tenantB, SECRET_B);
  });

  afterAll(async () => {
    await h.db.drop();
  });

  it("verifies with the header tenant's own key and signs the response with it", async () => {
    const res = await h.signedPost("/v1/checkout-blocks/render", render(tenantA), {
      secret: SECRET_A,
      tenantHeader: tenantA.toUpperCase(),
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(await readSigned(res, SECRET_A)) as { tenantId: string };
    expect(body.tenantId).toBe(tenantA);
  });

  it("refuses a missing tenant header, another tenant's key, and a body naming another tenant", async () => {
    const missing = await h.signedPost("/v1/checkout-blocks/render", render(tenantA), {
      secret: SECRET_A,
    });
    expect(missing.status).toBe(401);

    const wrongKey = await h.signedPost("/v1/checkout-blocks/render", render(tenantA), {
      secret: SECRET_B,
      tenantHeader: tenantA,
    });
    expect(wrongKey.status).toBe(401);

    // Tenant B's key, B's header, but a body that targets tenant A.
    const crossTenant = await h.signedPost("/v1/checkout-blocks/render", render(tenantA), {
      secret: SECRET_B,
      tenantHeader: tenantB,
    });
    expect(crossTenant.status).toBe(403);
    expect(await crossTenant.json()).toEqual({ error: "tenant_mismatch" });

    const survey = await h.signedPost(
      "/v1/surveys/submit",
      {
        tenantId: tenantA,
        surveyKey: "srv_post_purchase_attribution",
        orderId: "1",
        selectedOptionKey: "tiktok",
      },
      { secret: SECRET_B, tenantHeader: tenantB },
    );
    expect(survey.status).toBe(403);

    const unknownTenant = await h.signedPost(
      "/v1/checkout-blocks/render",
      render("0193f9a2-7c1e-7d4a-8b2c-000000000001"),
      { secret: SECRET_A, tenantHeader: "0193f9a2-7c1e-7d4a-8b2c-000000000001" },
    );
    expect(unknownTenant.status).toBe(401);
  });

  it("refuses untimestamped and stale requests by default", async () => {
    const bare = await h.signedPost("/v1/checkout-blocks/render", render(tenantA), {
      secret: SECRET_A,
      tenantHeader: tenantA,
      timestamp: null,
    });
    expect(bare.status).toBe(401);
    const stale = await h.signedPost("/v1/checkout-blocks/render", render(tenantA), {
      secret: SECRET_A,
      tenantHeader: tenantA,
      timestamp: String(Number(nowSeconds()) - 3600),
    });
    expect(stale.status).toBe(401);
  });

  it("verifies the raw bytes and refuses a correctly signed body that is not UTF-8", async () => {
    const prefix = new TextEncoder().encode(`{"tenantId":"${tenantA}","x":"`);
    const bytes = new Uint8Array([...prefix, 0xff, 0xfe, 0x22, 0x7d]);
    const timestamp = nowSeconds();
    const res = await h.app.request("/v1/checkout-blocks/render", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-archway-tenant-id": tenantA,
        "x-archway-timestamp": timestamp,
        "x-archway-signature": signPayload(SECRET_A, bytes, timestamp),
      },
      body: bytes,
    });
    expect(res.status).toBe(400);
  });
});

describe("explicit replay opt-out", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({ requireTimestamp: false });
  });
  afterAll(async () => {
    await h.db.drop();
  });

  it("accepts a bare signature only when requireTimestamp is explicitly false", async () => {
    const res = await h.signedPost(
      "/v1/checkout-blocks/render",
      {
        tenantId: "0193f9a2-7c1e-7d4a-8b2c-000000000002",
        slot: "thank_you_after_details",
        cartToken: "cart-optout",
        cartLines: [],
        subtotalCents: 0,
        countryCode: "US",
        currencyCode: "USD",
      },
      { timestamp: null },
    );
    expect(res.status).toBe(200);
    await readSigned(res);
  });
});
