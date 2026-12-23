import { applyProfile } from "@archwayai/convert-config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenantTransaction } from "@archwayai/convert-db";
import { Secret } from "@archwayai/convert-host";
import { assignExperimentBucket } from "@archwayai/convert-rules-engine";
import {
  CLIENT_ID_HEADER,
  ORG_ID_HEADER,
  SIGNATURE_HEADER,
  TENANT_HEADER,
  TIMESTAMP_HEADER,
  createApp,
  parseDecimalMoneyToMinorUnits,
  providerSecretsFromMap,
  selectCommerceContentBlock,
  signPayload,
  verifySignature,
} from "../src/index.ts";
import type { CheckoutBlock, CommerceBlockType } from "../src/index.ts";
import {
  ADMIN_TOKEN,
  adminSessions,
  createHarness,
  loadPilotProfile,
  nowSeconds,
  P,
  PROVIDER_SECRET,
  SUBJECT_KEY,
  V,
  type Harness,
} from "./support/harness.ts";

const EXPERIMENT = "exp_thank_you_monetize_v1";
const THANK_YOU = "thank_you_after_details";
const FORBIDDEN_PLACEMENT_KEYS = [
  "id",
  "slot",
  "enabled",
  "order",
  "source",
  "variants",
  "blockKey",
  "blocks",
  "contract",
  "tenantId",
  "failOpen",
];

function bucketOf(tenantId: string, cartToken: string): string {
  const assignment = assignExperimentBucket({
    tenantSecret: SUBJECT_KEY.reveal(),
    tenantId,
    subjectToken: cartToken,
    experiment: {
      experimentId: EXPERIMENT,
      status: "running",
      variants: [
        { variantKey: "control", weight: 20, isHoldout: true },
        { variantKey: "monetize_upsell", weight: 80, isHoldout: false },
      ],
    },
  });
  if (!assignment.assigned) throw new Error("unassigned");
  return assignment.variantKey;
}

function findCart(tenantId: string, variantKey: string, suffix = ""): string {
  for (let i = 0; i < 1000; i++) {
    const token = `pub_commerce_${variantKey}_${i}${suffix}`;
    if (bucketOf(tenantId, token) === variantKey) return token;
  }
  throw new Error(`no cart lands in ${variantKey}`);
}

function postCommerce(
  app: Harness["app"],
  bodyObj: Record<string, unknown>,
  options: {
    secret?: Secret;
    timestamp?: string;
    orgId?: string;
    clientId?: string;
    extraHeaders?: Record<string, string>;
    path?: string;
  } = {},
): Promise<Response> {
  const secret = options.secret ?? PROVIDER_SECRET;
  const timestamp = options.timestamp ?? nowSeconds();
  const rawBody = JSON.stringify(bodyObj);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    [TIMESTAMP_HEADER]: timestamp,
    [SIGNATURE_HEADER]: signPayload(secret, rawBody, timestamp),
    ...(options.orgId !== undefined ? { [ORG_ID_HEADER]: options.orgId } : {}),
    ...(options.clientId !== undefined ? { [CLIENT_ID_HEADER]: options.clientId } : {}),
    ...options.extraHeaders,
  };
  return Promise.resolve(
    app.request(`http://convert.test${options.path ?? "/v1/checkout-blocks/commerce-render"}`, {
      method: "POST",
      headers,
      body: rawBody,
    }),
  );
}

describe("POST /v1/checkout-blocks/commerce-render (CHECKOUTBLOCKS1B wire parity)", () => {
  let h: Harness;
  let tenantId: string;

  beforeAll(async () => {
    h = await createHarness();
    tenantId = await h.provisionTenant("98001", true);
  });

  afterAll(async () => {
    await h.db.drop();
  });

  it("parses exact decimal strings into currency minor units including Commerce zero-decimal .0 format", () => {
    expect(parseDecimalMoneyToMinorUnits("34.99", "USD")).toBe(3499);
    expect(parseDecimalMoneyToMinorUnits("19.99", "USD")).toBe(1999);
    expect(parseDecimalMoneyToMinorUnits("100", "USD")).toBe(10000);
    expect(parseDecimalMoneyToMinorUnits("12.5", "USD")).toBe(1250);
    // Commerce decimal() always emits `.0` on zero-decimal currencies (e.g. JPY/KRW).
    expect(parseDecimalMoneyToMinorUnits("3500", "JPY")).toBe(3500);
    expect(parseDecimalMoneyToMinorUnits("3500.0", "JPY")).toBe(3500);
    expect(parseDecimalMoneyToMinorUnits("3500.00", "JPY")).toBe(3500);
    expect(parseDecimalMoneyToMinorUnits("3500.5", "JPY")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("12.34", "MGA")).toBe(1234);
    expect(parseDecimalMoneyToMinorUnits("-1.00", "USD")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("1.234", "USD")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("9".repeat(20), "USD")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("10.00", "ZZZ")).toBeUndefined();
    // ISO-4217 exponents, not ICU display digits (IDR is 2, not 0).
    expect(parseDecimalMoneyToMinorUnits("12.50", "IDR")).toBe(1250);
    expect(parseDecimalMoneyToMinorUnits("12.345", "KWD")).toBe(12345);
    expect(parseDecimalMoneyToMinorUnits("1.0000", "CLF")).toBe(10000);
    expect(parseDecimalMoneyToMinorUnits("12.345", "KWD")).not.toBe(12);
    expect(parseDecimalMoneyToMinorUnits("12.3456", "KWD")).toBeUndefined();
  });

  it("returns a single top-level upsell_offer with no placement keys, signs response, and emits no phantom survey_card analytics", async () => {
    const beforeEvents = h.hostPort.events.length;
    const cartToken = findCart(tenantId, "monetize_upsell");
    const res = await postCommerce(
      h.app,
      {
        orgId: tenantId,
        clientId: "app_convert_pilot",
        slot: THANK_YOU,
        cartToken,
        cartLines: [{ productId: P(1), variantId: V(1), quantity: 1 }],
        subtotal: "34.99",
        countryCode: "US",
        currencyCode: "USD",
      },
      { orgId: tenantId, clientId: "app_convert_pilot" },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    const raw = await res.text();
    expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(16_384);
    expect(
      verifySignature({
        secret: PROVIDER_SECRET,
        rawBody: raw,
        signature: res.headers.get(SIGNATURE_HEADER) ?? undefined,
        timestamp: res.headers.get(TIMESTAMP_HEADER) ?? undefined,
        now: new Date(),
      }),
    ).toEqual({ ok: true, version: "v1" });

    const block = JSON.parse(raw) as Record<string, unknown>;
    for (const forbidden of FORBIDDEN_PLACEMENT_KEYS) {
      expect(Object.hasOwn(block, forbidden)).toBe(false);
    }
    expect(block["type"]).toBe("upsell_offer");
    expect(typeof block["heading"]).toBe("string");
    expect(typeof block["ctaLabel"]).toBe("string");
    expect(Array.isArray(block["variantIds"])).toBe(true);
    const variantIds = block["variantIds"] as string[];
    expect(variantIds.length).toBeGreaterThanOrEqual(1);
    expect(variantIds.length).toBeLessThanOrEqual(3);
    for (const id of variantIds) {
      expect(id).toMatch(/^gid:\/\/shopify\/ProductVariant\/[1-9]\d{0,18}$/);
    }
    // Commerce pins sourceApp itself; provider returns only experimentId + variantKey.
    expect(block["experiment"]).toEqual({
      experimentId: EXPERIMENT,
      variantKey: "monetize_upsell",
    });
    // Must never fire phantom checkout_block_viewed for dropped survey_card blocks.
    const emitted = h.hostPort.events.slice(beforeEvents);
    expect(emitted.some((e) => e.properties["blockType"] === "survey_card")).toBe(false);
    expect(emitted.filter((e) => e.eventName === "checkout_block_viewed")).toHaveLength(1);
  });

  it("resolves widget and offer copy but projects only heading and CTA onto Commerce", async () => {
    const id = await h.provisionTenant("98210", false);
    const copyOverride = {
      heading: "More for {{metadata.category|you}}",
      subheading: "Handpicked",
      badge: "New",
      ctaLabel: "Add in {{cart.currency}}",
    };
    await applyProfile(
      h.db.pool,
      id,
      {
        schemaVersion: "1.0.0",
        host: { adapter: "shopify", deployment: "shopify" },
        rulesets: [
          {
            id: "picks",
            name: "Picks",
            rules: [
              {
                id: "all",
                match: "all",
                conditions: [],
                action: { type: "static_variants", variantIds: [V(4)], copyOverride },
              },
            ],
          },
        ],
        blocks: [
          {
            key: "special",
            surface: "thank_you",
            slot: THANK_YOU,
            blockType: "upsell_offer",
            rulesetKey: "picks",
            heading: "Default",
            ctaLabel: "Default",
          },
        ],
      },
      { actor: "test", expectedVersion: 0 },
    );

    const common = {
      slot: THANK_YOU,
      cartToken: "copy_test",
      countryCode: "US",
      currencyCode: "USD",
    };
    const line = { productId: P(1), variantId: V(1), quantity: 1 };
    const checkout = await h.signedPost("/v1/checkout-blocks/render", {
      ...common,
      tenantId: id,
      cartLines: [{ ...line, lineId: "a", unitPriceCents: 500 }],
      subtotalCents: 500,
      metadata: { category: "travel" },
    });
    expect(checkout.status).toBe(200);
    const resolved = { ...copyOverride, heading: "More for travel", ctaLabel: "Add in USD" };
    expect(await checkout.json()).toMatchObject({
      failOpen: false,
      blocks: [
        {
          type: "upsell_offer",
          ...resolved,
          copyOverride: resolved,
          offers: [{ variantId: V(4), copyOverride: resolved }],
        },
      ],
    });
    const headers = { orgId: id, clientId: "test" };
    const commerce = await postCommerce(
      h.app,
      { ...common, ...headers, cartLines: [line], subtotal: "5.00" },
      headers,
    );
    expect(commerce.status).toBe(200);
    expect(await commerce.json()).toEqual({
      type: "upsell_offer",
      heading: "More for you",
      variantIds: [V(4)],
      ctaLabel: "Add in USD",
    });

    // Overlong dynamic copyOverride (>100 heading / >40 ctaLabel) falls back to base block copy on Commerce
    await applyProfile(
      h.db.pool,
      id,
      {
        schemaVersion: "1.0.0",
        host: { adapter: "shopify", deployment: "shopify" },
        rulesets: [
          {
            id: "picks",
            name: "Picks",
            rules: [
              {
                id: "all",
                match: "all",
                conditions: [],
                action: {
                  type: "static_variants",
                  variantIds: [V(4)],
                  copyOverride: { heading: "H".repeat(120), ctaLabel: "C".repeat(55) },
                },
              },
            ],
          },
        ],
        blocks: [
          {
            key: "special",
            surface: "thank_you",
            slot: THANK_YOU,
            blockType: "upsell_offer",
            rulesetKey: "picks",
            heading: "Base Heading",
            ctaLabel: "Base CTA",
          },
        ],
      },
      { actor: "test", expectedVersion: 1 },
    );
    const fallbackCommerce = await postCommerce(
      h.app,
      { ...common, ...headers, cartLines: [line], subtotal: "5.00" },
      headers,
    );
    expect(fallbackCommerce.status).toBe(200);
    expect(await fallbackCommerce.json()).toEqual({
      type: "upsell_offer",
      heading: "Base Heading",
      variantIds: [V(4)],
      ctaLabel: "Base CTA",
    });
  });

  it("preserves Archway-native UUID variant ids verbatim over signed HTTP with zero shopify rewriting", async () => {
    const uuid = "0192f5a8-7b2e-7c3d-9a41-5e6f7a8b9c0d";
    const native = `gid://archway/ProductVariant/${uuid}`;
    const nativeHarness = await createHarness({}, [
      {
        variantId: native,
        productId: `gid://archway/Product/${uuid}`,
        title: "Native",
        priceCents: 1000,
        currencyCode: "USD",
        available: true,
      },
    ]);
    try {
      const id = await nativeHarness.provisionTenant("98220", false);
      await applyProfile(
        nativeHarness.db.pool,
        id,
        {
          schemaVersion: "1.0.0",
          host: { adapter: "shopify", deployment: "shopify" },
          rulesets: [
            {
              id: "picks",
              name: "Picks",
              rules: [
                {
                  id: "all",
                  match: "all",
                  conditions: [],
                  action: { type: "static_variants", variantIds: [native] },
                },
              ],
            },
          ],
          blocks: [
            {
              key: "native",
              surface: "thank_you",
              slot: THANK_YOU,
              blockType: "upsell_offer",
              rulesetKey: "picks",
              heading: "Native",
              ctaLabel: "Add",
            },
          ],
        },
        { actor: "test", expectedVersion: 0 },
      );
      const headers = { orgId: id, clientId: "test" };
      const res = await postCommerce(
        nativeHarness.app,
        {
          slot: THANK_YOU,
          cartToken: "native_gid",
          countryCode: "US",
          currencyCode: "USD",
          ...headers,
          cartLines: [{ productId: P(1), variantId: V(1), quantity: 1 }],
          subtotal: "5.00",
        },
        headers,
      );
      expect(res.status).toBe(200);
      const raw = await res.text();
      expect(JSON.parse(raw)).toEqual({
        type: "upsell_offer",
        heading: "Native",
        variantIds: [native],
        ctaLabel: "Add",
      });
      expect(raw).not.toContain("shopify");
    } finally {
      await nativeHarness.db.drop();
    }
  });

  it("returns a single control_holdout object for holdout bucketed carts", async () => {
    const cartToken = findCart(tenantId, "control");
    const res = await postCommerce(
      h.app,
      {
        orgId: tenantId,
        clientId: "app_convert_pilot",
        slot: THANK_YOU,
        cartToken,
        cartLines: [{ productId: P(1), variantId: V(1), quantity: 1 }],
        subtotal: "34.99",
        countryCode: null,
        currencyCode: "USD",
      },
      { orgId: tenantId, clientId: "app_convert_pilot" },
    );
    expect(res.status).toBe(200);
    const block = (await res.json()) as Record<string, unknown>;
    expect(block).toEqual({
      type: "control_holdout",
      experiment: { experimentId: EXPERIMENT, variantKey: "control" },
    });
    for (const forbidden of FORBIDDEN_PLACEMENT_KEYS) {
      expect(Object.hasOwn(block, forbidden)).toBe(false);
    }
  });

  it("resolves tenant and per-client secret via resolveCommerceTenant from X-Archway-Client-Id / X-Archway-Org-Id", async () => {
    const tenantSecret = new Secret("commerce-client-secret-32-bytes-ok!");
    const customApp = createApp({
      pool: h.db.pool,
      hostPort: h.hostPort,
      subjectHashKey: SUBJECT_KEY,
      resolveAdminSession: adminSessions,
      resolveProviderSecret: providerSecretsFromMap([[tenantId, PROVIDER_SECRET]]),
      resolveCommerceTenant: ({ clientId, orgId }) =>
        clientId === "client_live_pilot" && orgId === "00000000-0000-4000-8000-000000000099"
          ? { tenantId, secret: tenantSecret }
          : null,
    });
    const cartToken = findCart(tenantId, "monetize_upsell");
    const ok = await postCommerce(
      customApp,
      {
        orgId: "00000000-0000-4000-8000-000000000099",
        clientId: "client_live_pilot",
        slot: THANK_YOU,
        cartToken,
        cartLines: [{ productId: P(1), variantId: V(1), quantity: 1 }],
        subtotal: "45.00",
        countryCode: "US",
        currencyCode: "USD",
      },
      {
        secret: tenantSecret,
        orgId: "00000000-0000-4000-8000-000000000099",
        clientId: "client_live_pilot",
      },
    );
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Record<string, unknown>)["type"]).toBe("upsell_offer");

    const wrongClient = await postCommerce(
      customApp,
      {
        orgId: "00000000-0000-4000-8000-000000000099",
        clientId: "unknown_client",
        slot: THANK_YOU,
        cartToken,
        cartLines: [],
        subtotal: "45.00",
        countryCode: "US",
        currencyCode: "USD",
      },
      {
        secret: tenantSecret,
        orgId: "00000000-0000-4000-8000-000000000099",
        clientId: "unknown_client",
      },
    );
    expect(wrongClient.status).toBe(401);
  });

  it("refuses stale timestamps, bad signatures, and header-vs-body orgId/clientId mismatches", async () => {
    const cartToken = findCart(tenantId, "monetize_upsell");
    const baseBody = {
      orgId: tenantId,
      clientId: "app_convert_pilot",
      slot: THANK_YOU,
      cartToken,
      cartLines: [{ productId: P(1), variantId: V(1), quantity: 1 }],
      subtotal: "34.99",
      countryCode: "US",
      currencyCode: "USD",
    };

    const stale = await postCommerce(h.app, baseBody, {
      timestamp: String(Math.floor(Date.now() / 1000) - 600),
      orgId: tenantId,
      clientId: "app_convert_pilot",
    });
    expect(stale.status).toBe(401);

    const orgMismatch = await postCommerce(
      h.app,
      { ...baseBody, orgId: "00000000-0000-4000-8000-000000000002" },
      { orgId: tenantId, clientId: "app_convert_pilot" },
    );
    expect(orgMismatch.status).toBe(403);

    const clientMismatch = await postCommerce(
      h.app,
      { ...baseBody, clientId: "different_client" },
      { orgId: tenantId, clientId: "app_convert_pilot" },
    );
    expect(clientMismatch.status).toBe(403);
  });

  it("returns 204 when no compatible block applies and strips invalid Commerce customAttributes keys", async () => {
    const emptySlot = await postCommerce(
      h.app,
      {
        orgId: tenantId,
        clientId: "app_convert_pilot",
        slot: "before_pay_button",
        cartToken: "pub_empty_slot",
        cartLines: [],
        subtotal: "0.00",
        countryCode: "US",
        currencyCode: "USD",
      },
      { orgId: tenantId, clientId: "app_convert_pilot" },
    );
    expect(emptySlot.status).toBe(204);
    expect(
      verifySignature({
        secret: PROVIDER_SECRET,
        rawBody: "",
        signature: emptySlot.headers.get(SIGNATURE_HEADER) ?? undefined,
        timestamp: emptySlot.headers.get(TIMESTAMP_HEADER) ?? undefined,
        now: new Date(),
      }),
    ).toEqual({ ok: true, version: "v1" });

    // Pure mapping filter verification against Commerce PR #182 blocks.ts rules.
    const mapped = selectCommerceContentBlock(
      [
        {
          type: "upsell_offer",
          blockKey: "internal_only",
          heading: "Complete your bundle",
          ctaLabel: "Add",
          offers: [
            {
              variantId: "0",
              customAttributes: [{ key: "leaked_from_invalid", value: "must_not_appear" }],
            },
            {
              variantId: "101",
              customAttributes: [
                { key: "_internal_skip", value: "true" },
                { key: "constructor", value: "proto_skip" },
                { key: "source_offer", value: "checkout_v1" },
                { key: "bad_html", value: "<script>" },
                { key: "bad_nl", value: "line1\nline2" },
              ],
            },
            { variantId: "gid://shopify/ProductVariant/101", customAttributes: [] },
            { variantId: "gid://shopify/ProductVariant/202", customAttributes: [] },
            { variantId: "gid://shopify/ProductVariant/303", customAttributes: [] },
            {
              variantId: "gid://shopify/ProductVariant/404",
              customAttributes: [{ key: "leaked_over_cap", value: "must_not_appear" }],
            },
          ],
          experiment: {
            experimentId: "exp_bundle",
            variantKey: "treat_a",
            sourceApp: "archway-convert",
          },
        },
      ],
      "after_order_summary",
    );
    expect(mapped).toEqual({
      type: "upsell_offer",
      heading: "Complete your bundle",
      variantIds: [
        "gid://shopify/ProductVariant/101",
        "gid://shopify/ProductVariant/202",
        "gid://shopify/ProductVariant/303",
      ],
      ctaLabel: "Add",
      customAttributes: [{ key: "source_offer", value: "checkout_v1" }],
      experiment: { experimentId: "exp_bundle", variantKey: "treat_a" },
    });
    // Archway-native GIDs are preserved verbatim; Shopify GIDs and bare numerics keep Shopify compat.
    const uuid = "0192f5a8-7b2e-7c3d-9a41-5e6f7a8b9c0d";
    const nativeBlock = selectCommerceContentBlock(
      [
        {
          type: "upsell_offer",
          blockKey: "native",
          heading: "Native",
          ctaLabel: "Add",
          offers: [
            { variantId: "gid://archway/ProductVariant/0", customAttributes: [] },
            {
              variantId: "gid://archway/ProductVariant/09223372036854775808",
              customAttributes: [],
            },
            { variantId: "gid://archway/ProductVariant/9223372036854775808", customAttributes: [] },
            {
              variantId: "gid://archway/ProductVariant/10000000000000000000",
              customAttributes: [],
            },
            { variantId: "gid://archway/ProductVariant/../x", customAttributes: [] },
            { variantId: "gid://archway/Product/1", customAttributes: [] },
            { variantId: `gid://archway/ProductVariant/${uuid}`, customAttributes: [] },
            { variantId: "gid://archway/ProductVariant/555", customAttributes: [] },
            { variantId: "gid://shopify/ProductVariant/777", customAttributes: [] },
          ],
        },
      ],
      "after_order_summary",
    );
    expect(nativeBlock).toMatchObject({
      type: "upsell_offer",
      variantIds: [
        `gid://archway/ProductVariant/${uuid}`,
        "gid://archway/ProductVariant/555",
        "gid://shopify/ProductVariant/777",
      ],
    });
    // order_status_after_details rejects upsell_offer, and >64-char experiment keys skip rather than stripping.
    expect(
      selectCommerceContentBlock(
        [
          {
            type: "upsell_offer",
            blockKey: "u1",
            heading: "Offer",
            ctaLabel: "Add",
            offers: [{ variantId: "101", customAttributes: [] }],
          },
        ],
        "order_status_after_details",
      ),
    ).toBeNull();
    expect(
      selectCommerceContentBlock(
        [
          {
            type: "upsell_offer",
            blockKey: "u2",
            heading: "Offer",
            ctaLabel: "Add",
            offers: [{ variantId: "101", customAttributes: [] }],
            experiment: {
              experimentId: "e".repeat(65),
              variantKey: "treat_a",
              sourceApp: "archway-convert",
            },
          },
        ],
        "after_order_summary",
      ),
    ).toBeNull();
    expect(
      selectCommerceContentBlock(
        [
          {
            type: "callout_banner",
            blockKey: "banner_1",
            tone: "info",
            title: "Free shipping",
            body: "Orders over $50 ship free.",
          },
        ],
        "before_express_checkout",
      ),
    ).toEqual({
      type: "callout_banner",
      tone: "info",
      title: "Free shipping",
      body: "Orders over $50 ship free.",
    });
  });

  it("prevents pre-HMAC 403 tenant oracle, rejects blank/missing headers, and enforces replay even if requireTimestamp is false", async () => {
    const tenantSecret = new Secret("commerce-client-secret-32-bytes-ok!");
    const customApp = createApp({
      pool: h.db.pool,
      hostPort: h.hostPort,
      subjectHashKey: SUBJECT_KEY,
      resolveAdminSession: adminSessions,
      resolveProviderSecret: providerSecretsFromMap([[tenantId, PROVIDER_SECRET]]),
      requireTimestamp: false,
      resolveCommerceTenant: ({ clientId, orgId }) =>
        clientId === "client_live_pilot" && orgId === "00000000-0000-4000-8000-000000000099"
          ? { tenantId, secret: tenantSecret }
          : null,
    });
    const payload = {
      orgId: "00000000-0000-4000-8000-000000000099",
      clientId: "client_live_pilot",
      slot: THANK_YOU,
      cartToken: findCart(tenantId, "monetize_upsell"),
      cartLines: [],
      subtotal: "3500.0",
      countryCode: "JP",
      currencyCode: "JPY",
    };

    // Unauthenticated probe with mismatched X-Archway-Tenant-Id must return 401 (never 403 pre-HMAC oracle).
    const probeRes = await postCommerce(customApp, payload, {
      secret: new Secret("wrong-secret-at-least-16-bytes!!"),
      orgId: "00000000-0000-4000-8000-000000000099",
      clientId: "client_live_pilot",
      extraHeaders: { [TENANT_HEADER]: "00000000-0000-4000-8000-000000000001" },
    });
    expect(probeRes.status).toBe(401);

    // Same probe WITH valid HMAC returns 403 tenant_mismatch.
    const authedMismatch = await postCommerce(customApp, payload, {
      secret: tenantSecret,
      orgId: "00000000-0000-4000-8000-000000000099",
      clientId: "client_live_pilot",
      extraHeaders: { [TENANT_HEADER]: "00000000-0000-4000-8000-000000000001" },
    });
    expect(authedMismatch.status).toBe(403);

    // Missing or blank X-Archway-Client-Id / X-Archway-Org-Id must fail with 401.
    const missingClient = await postCommerce(customApp, payload, {
      secret: tenantSecret,
      orgId: "00000000-0000-4000-8000-000000000099",
    });
    expect(missingClient.status).toBe(401);
    const blankClient = await postCommerce(customApp, payload, {
      secret: tenantSecret,
      orgId: "00000000-0000-4000-8000-000000000099",
      clientId: "   ",
    });
    expect(blankClient.status).toBe(401);

    // Untimestamped request is refused even though app.requireTimestamp is false.
    const raw = JSON.stringify(payload);
    const noTs = await customApp.request("http://convert.test/v1/checkout-blocks/commerce-render", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [ORG_ID_HEADER]: "00000000-0000-4000-8000-000000000099",
        [CLIENT_ID_HEADER]: "client_live_pilot",
        [SIGNATURE_HEADER]: signPayload(tenantSecret, raw),
      },
      body: raw,
    });
    expect(noTs.status).toBe(401);
  });

  it("fails open with signed 204 and zero committed exposures on render deadline timeout", async () => {
    const tight = createApp({
      pool: h.db.pool,
      hostPort: h.hostPort,
      subjectHashKey: SUBJECT_KEY,
      resolveAdminSession: adminSessions,
      providerSecret: PROVIDER_SECRET,
      renderTimeoutMs: 80,
    });
    const cartToken = findCart(tenantId, "monetize_upsell", "_timeout_unique");
    const beforeCount = await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      const r = await client.query<{ n: string }>(
        "select count(*)::text as n from convert.experiment_exposures",
      );
      return Number(r.rows[0]!.n);
    });
    h.hostPort.delayCatalog(300);
    try {
      const res = await postCommerce(
        tight,
        {
          orgId: tenantId,
          clientId: "app_convert_pilot",
          slot: THANK_YOU,
          cartToken,
          cartLines: [{ productId: P(1), variantId: V(1), quantity: 1 }],
          subtotal: "34.99",
          countryCode: "US",
          currencyCode: "USD",
        },
        { orgId: tenantId, clientId: "app_convert_pilot" },
      );
      expect(res.status).toBe(204);
      await new Promise((r) => setTimeout(r, 350));
    } finally {
      h.hostPort.delayCatalog(0);
    }
    const afterCount = await withTenantTransaction(h.db.pool, tenantId, async (client) => {
      const r = await client.query<{ n: string }>(
        "select count(*)::text as n from convert.experiment_exposures",
      );
      return Number(r.rows[0]!.n);
    });
    expect(afterCount).toBe(beforeCount);
  });
});

const SURVEY_KEY = "srv_post_purchase_attribution";
const SURVEY_BLOCK = "blk_survey";
const ALL_TYPES: readonly CommerceBlockType[] = [
  "upsell_offer",
  "callout_banner",
  "control_holdout",
  "survey_card",
];
const PILOT_OPTION_KEYS = [
  "facebook",
  "friend_family",
  "google_search",
  "instagram",
  "podcast",
  "tiktok",
];

const card = (overrides: Partial<Extract<CheckoutBlock, { type: "survey_card" }>> = {}) =>
  ({
    type: "survey_card",
    blockKey: SURVEY_BLOCK,
    surveyKey: "srv_attr",
    prompt: "How did you hear about us?",
    options: [
      { key: "instagram", label: "Instagram" },
      { key: "podcast", label: "Podcast" },
    ],
    allowOther: false,
    ...overrides,
  }) as CheckoutBlock;

async function expectSigned204(res: Response): Promise<void> {
  expect(res.status).toBe(204);
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(
    verifySignature({
      secret: PROVIDER_SECRET,
      rawBody: "",
      signature: res.headers.get(SIGNATURE_HEADER) ?? undefined,
      timestamp: res.headers.get(TIMESTAMP_HEADER) ?? undefined,
      now: new Date(),
    }),
  ).toEqual({ ok: true, version: "v1" });
}

describe("CHECKOUTBLOCKS1B v1.1 survey_card projection (selectCommerceContentBlock)", () => {
  const banner: CheckoutBlock = {
    type: "callout_banner",
    blockKey: "blk_banner",
    tone: "info",
    title: "Thanks",
    body: "Your order is confirmed.",
  };
  const surveyOptions = { acceptedTypes: new Set(ALL_TYPES), hasOrderId: true } as const;

  it("projects single_choice by default with zero placement keys and a fixed submit label", () => {
    expect(selectCommerceContentBlock([card()], THANK_YOU, surveyOptions)).toEqual({
      type: "survey_card",
      surveyKey: "srv_attr",
      prompt: "How did you hear about us?",
      questionType: "single_choice",
      options: [
        { key: "instagram", label: "Instagram" },
        { key: "podcast", label: "Podcast" },
      ],
      submitLabel: "Submit",
    });
  });

  it("never selects survey_card for legacy callers, order-less renders, or non-Thank-You slots", () => {
    expect(selectCommerceContentBlock([card()], THANK_YOU)).toBeNull();
    expect(selectCommerceContentBlock([card()], THANK_YOU, { hasOrderId: true })).toBeNull();
    expect(
      selectCommerceContentBlock([card()], THANK_YOU, { ...surveyOptions, hasOrderId: false }),
    ).toBeNull();
    expect(
      selectCommerceContentBlock([card()], "order_status_after_details", surveyOptions),
    ).toBeNull();
    expect(
      selectCommerceContentBlock([card()], THANK_YOU, {
        ...surveyOptions,
        acceptedTypes: new Set<CommerceBlockType>(["upsell_offer", "callout_banner"]),
      }),
    ).toBeNull();
  });

  it("caps multi_response maxSelections at the delivered option count", () => {
    const three = [
      { key: "a1", label: "A" },
      { key: "b2", label: "B" },
      { key: "c3", label: "C" },
    ];
    expect(
      selectCommerceContentBlock(
        [card({ questionType: "multi_response", maxSelections: 5, options: three })],
        THANK_YOU,
        surveyOptions,
      ),
    ).toMatchObject({ questionType: "multi_response", maxSelections: 3, options: three });
    expect(
      selectCommerceContentBlock(
        [card({ questionType: "multi_response", maxSelections: 2, options: three })],
        THANK_YOU,
        surveyOptions,
      ),
    ).toMatchObject({ maxSelections: 2 });
    const unbounded = selectCommerceContentBlock(
      [card({ questionType: "multi_response", options: three })],
      THANK_YOU,
      surveyOptions,
    );
    expect(unbounded).not.toHaveProperty("maxSelections");
  });

  it.each(["nps", "open_ended", "date"] as const)(
    "projects %s without options, other, or selection limits",
    (questionType) => {
      expect(
        selectCommerceContentBlock(
          [card({ questionType, allowOther: true, otherLabel: "Other", maxSelections: 2 })],
          THANK_YOU,
          surveyOptions,
        ),
      ).toEqual({
        type: "survey_card",
        surveyKey: "srv_attr",
        prompt: "How did you hear about us?",
        questionType,
        submitLabel: "Submit",
      });
    },
  );

  it("includes allowOther and keeps otherLabel only when it is Commerce-plain", () => {
    expect(
      selectCommerceContentBlock(
        [card({ allowOther: true, otherLabel: "Something else" })],
        THANK_YOU,
        surveyOptions,
      ),
    ).toMatchObject({ allowOther: true, otherLabel: "Something else" });
    const unsafe = selectCommerceContentBlock(
      [card({ allowOther: true, otherLabel: "<b>Other</b>" })],
      THANK_YOU,
      surveyOptions,
    );
    expect(unsafe).toMatchObject({ allowOther: true });
    expect(unsafe).not.toHaveProperty("otherLabel");
  });

  it("drops unsafe option keys and labels, deduplicates, caps at 20, and fails closed under 2", () => {
    expect(
      selectCommerceContentBlock(
        [
          card({
            options: [
              { key: "ok", label: "Fine" },
              { key: "bad key", label: "Spaces" },
              { key: "constructor", label: "Prototype" },
              { key: "markup", label: "<script>" },
              { key: "ok", label: "Duplicate" },
              { key: "two", label: "Two" },
            ],
          }),
        ],
        THANK_YOU,
        surveyOptions,
      ),
    ).toMatchObject({
      options: [
        { key: "ok", label: "Fine" },
        { key: "two", label: "Two" },
      ],
    });
    const many = Array.from({ length: 25 }, (_, i) => ({ key: `opt${i}`, label: `Option ${i}` }));
    const capped = selectCommerceContentBlock([card({ options: many })], THANK_YOU, surveyOptions);
    expect(capped).toMatchObject({ options: many.slice(0, 20) });
    expect(
      selectCommerceContentBlock(
        [
          card({
            options: [
              { key: "ok", label: "Fine" },
              { key: "markup", label: "<i>x</i>" },
            ],
          }),
        ],
        THANK_YOU,
        surveyOptions,
      ),
    ).toBeNull();
    expect(
      selectCommerceContentBlock([card({ prompt: "Where <from>?" })], THANK_YOU, surveyOptions),
    ).toBeNull();
    expect(
      selectCommerceContentBlock([card({ surveyKey: "bad key" })], THANK_YOU, surveyOptions),
    ).toBeNull();
  });

  it.each([
    ["https://example.org", "an https URL"],
    ["see http://example.org", "an http URL"],
    ["visit www.example.org", "a bare www host"],
    ["javascript:alert(1)", "a javascript: scheme"],
    ["mailto:buyer", "a mailto: scheme"],
    ["go to //evil.example", "a protocol-relative URL"],
    ["//example.org/p", "a leading protocol-relative URL"],
    ["www.example.org", "a leading bare www host"],
    ["text sms:12345", "an sms: scheme"],
    ["geo:42,42", "a geo: scheme"],
    ["data:text/html,x", "a data: scheme"],
    ["tel:+1555", "a tel: scheme"],
    ["1javascript:alert(1)", "a scheme glued to a digit"],
    ["javascript:", "a bare javascript: scheme with no payload"],
    ["1javascript:", "a bare javascript: scheme glued to a digit"],
    ["vbscript:", "a bare vbscript: scheme with no payload"],
    ["click javascript: now", "a javascript: scheme followed by a space"],
    ["Next\u0085line", "a C1 control"],
    ["abc\u202Edef", "a Bidi override"],
    ["zero\u200Bwidth", "a zero-width space"],
    ["soft\u00ADhyphen", "a soft hyphen"],
  ])("refuses survey text carrying %j (%s) in the prompt, labels, and otherLabel", (unsafe) => {
    const three = [
      { key: "instagram", label: "Instagram" },
      { key: "podcast", label: "Podcast" },
      { key: "tiktok", label: "TikTok" },
    ];
    expect(
      selectCommerceContentBlock([card({ prompt: unsafe })], THANK_YOU, surveyOptions),
    ).toBeNull();
    expect(
      selectCommerceContentBlock(
        [card({ options: [...three.slice(0, 2), { key: "bad", label: unsafe }] })],
        THANK_YOU,
        surveyOptions,
      ),
    ).toMatchObject({ options: three.slice(0, 2) });
    // Dropping the unsafe label leaves one safe option, so the card is not delivered.
    expect(
      selectCommerceContentBlock(
        [card({ options: [three[0]!, { key: "bad", label: unsafe }] })],
        THANK_YOU,
        surveyOptions,
      ),
    ).toBeNull();
    const other = selectCommerceContentBlock(
      [card({ allowOther: true, otherLabel: unsafe })],
      THANK_YOU,
      surveyOptions,
    );
    expect(other).toMatchObject({ allowOther: true });
    expect(other).not.toHaveProperty("otherLabel");
  });

  it.each([
    "Your data: how often?",
    "Note: pick one",
    "Delivered by 10:30 AM?",
    "Hotel: where did you stay? A/B test, 50/50",
  ])("keeps prose %j that only resembles a link in the prompt, labels, and otherLabel", (prose) => {
    const options = [
      { key: "instagram", label: "Instagram" },
      { key: "prose", label: prose },
    ];
    expect(
      selectCommerceContentBlock(
        [card({ prompt: prose, options, allowOther: true, otherLabel: prose })],
        THANK_YOU,
        surveyOptions,
      ),
    ).toMatchObject({ prompt: prose, options, allowOther: true, otherLabel: prose });
  });

  it("keeps emoji ZWJ sequences in upsell and banner copy while survey text refuses format characters", () => {
    const coder = "\u{1F469}\u200D\u{1F4BB}";
    expect(
      selectCommerceContentBlock(
        [
          {
            type: "callout_banner",
            blockKey: "banner_zwj",
            tone: "info",
            title: `Built by ${coder}`,
            body: `Thanks ${coder}`,
          },
        ],
        "before_express_checkout",
      ),
    ).toEqual({
      type: "callout_banner",
      tone: "info",
      title: `Built by ${coder}`,
      body: `Thanks ${coder}`,
    });
    expect(
      selectCommerceContentBlock(
        [
          {
            type: "upsell_offer",
            blockKey: "upsell_zwj",
            heading: `Made for ${coder}`,
            ctaLabel: "Add",
            offers: [{ variantId: "101", customAttributes: [] }],
          },
        ],
        "after_order_summary",
      ),
    ).toMatchObject({ type: "upsell_offer", heading: `Made for ${coder}` });
    for (const unsafe of [`Hi ${coder}`, "abc\u202Edef", "zero\u200Bwidth", "Next\u0085line"]) {
      expect(
        selectCommerceContentBlock([card({ prompt: unsafe })], THANK_YOU, surveyOptions),
      ).toBeNull();
    }
    // C1 controls stay refused on legacy copy too.
    expect(
      selectCommerceContentBlock(
        [
          {
            type: "callout_banner",
            blockKey: "banner_c1",
            tone: "info",
            title: "Next\u0085line",
            body: "Body",
          },
        ],
        "before_express_checkout",
      ),
    ).toBeNull();
  });

  it("reserves 'other' for the synthetic Other choice when allowOther is on", () => {
    const named = [
      { key: "instagram", label: "Instagram" },
      { key: "podcast", label: "Podcast" },
    ];
    const explicitOther = { key: "other", label: "Something else" };
    const reserved = selectCommerceContentBlock(
      [card({ allowOther: true, options: [named[0]!, explicitOther, named[1]!] })],
      THANK_YOU,
      surveyOptions,
    );
    // The configured label stands in for the missing otherLabel; "other" is never listed twice.
    expect(reserved).toMatchObject({
      options: named,
      allowOther: true,
      otherLabel: "Something else",
    });
    expect(
      selectCommerceContentBlock(
        [card({ allowOther: true, otherLabel: "Other", options: [...named, explicitOther] })],
        THANK_YOU,
        surveyOptions,
      ),
    ).toMatchObject({ options: named, otherLabel: "Other" });
    // Two named options are required after "other" is set aside.
    expect(
      selectCommerceContentBlock(
        [card({ allowOther: true, options: [named[0]!, explicitOther] })],
        THANK_YOU,
        surveyOptions,
      ),
    ).toBeNull();
    // Without allowOther, "other" is an ordinary configured option.
    expect(
      selectCommerceContentBlock(
        [card({ allowOther: false, options: [named[0]!, explicitOther] })],
        THANK_YOU,
        surveyOptions,
      ),
    ).toMatchObject({ options: [named[0], explicitOther] });
    // The synthetic Other choice counts toward maxSelections; the configured "other" does not.
    expect(
      selectCommerceContentBlock(
        [
          card({
            questionType: "multi_response",
            maxSelections: 5,
            allowOther: true,
            options: [...named, explicitOther],
          }),
        ],
        THANK_YOU,
        surveyOptions,
      ),
    ).toMatchObject({ options: named, maxSelections: 3 });
  });

  it("binds to a target block key strictly instead of falling back to a sibling", () => {
    expect(selectCommerceContentBlock([banner, card()], THANK_YOU, surveyOptions)).toMatchObject({
      type: "callout_banner",
    });
    expect(
      selectCommerceContentBlock([banner, card()], THANK_YOU, {
        ...surveyOptions,
        targetBlockKey: SURVEY_BLOCK,
      }),
    ).toMatchObject({ type: "survey_card" });
    expect(
      selectCommerceContentBlock([banner], THANK_YOU, {
        ...surveyOptions,
        targetBlockKey: SURVEY_BLOCK,
      }),
    ).toBeNull();
  });
});

type ProfileRecord = Record<string, unknown>;

/** The pilot profile with its survey block keyed `SURVEY_BLOCK`, each block and the pilot survey then remapped. */
async function applySurveyProfile(
  h: Harness,
  tenant: string,
  mapSurvey: (survey: ProfileRecord) => ProfileRecord = (survey) => survey,
  mapBlock: (block: ProfileRecord) => ProfileRecord = (block) => block,
): Promise<void> {
  const profile = loadPilotProfile();
  await applyProfile(
    h.db.pool,
    tenant,
    {
      ...profile,
      blocks: (profile["blocks"] as ProfileRecord[]).map((block) =>
        mapBlock(block["blockType"] === "survey_card" ? { ...block, key: SURVEY_BLOCK } : block),
      ),
      surveys: (profile["surveys"] as ProfileRecord[]).map((survey) =>
        survey["key"] === SURVEY_KEY ? mapSurvey(survey) : survey,
      ),
    },
    { expectedVersion: 0, actor: "test-operator" },
  );
}

describe("CHECKOUTBLOCKS1B v1.1 survey placements over signed HTTP (PG18)", () => {
  let h: Harness;
  let tenantId: string;
  const CLIENT = "app_convert_pilot";
  const FOLLOW_UP = {
    parentOptionKey: "podcast",
    prompt: "Which show?",
    options: [{ key: "daily_story", label: "Daily Story" }],
    allowFreeText: true,
  } as const;
  const INCENTIVE = { couponCode: "THANKS15", label: "15% off your next order", autoApply: true };

  const provisionSurveyTenant = async (shopId: string): Promise<string> => {
    const tenant = await h.provisionTenant(shopId, false);
    await applySurveyProfile(h, tenant, (survey) => ({
      ...survey,
      followUpQuestions: [{ ...FOLLOW_UP, metafieldKey: "attribution_detail" }],
      incentive: INCENTIVE,
    }));
    return tenant;
  };

  beforeAll(async () => {
    h = await createHarness();
    tenantId = await provisionSurveyTenant("98500");
  });

  afterAll(async () => {
    await h.db.drop();
  });

  const renderBody = (
    orderId: string | undefined,
    extra: Record<string, unknown> = {},
    tenant = tenantId,
  ) => ({
    orgId: tenant,
    clientId: CLIENT,
    slot: THANK_YOU,
    // One cart per order: exposures deduplicate per cart subject.
    cartToken: findCart(tenant, "monetize_upsell", `_${orderId ?? "none"}`),
    cartLines: [{ productId: P(1), variantId: V(1), quantity: 1 }],
    subtotal: "79.98",
    countryCode: "US",
    currencyCode: "USD",
    ...(orderId !== undefined ? { orderId } : {}),
    ...extra,
  });
  const post = (body: Record<string, unknown>, path?: string, tenant = tenantId) =>
    postCommerce(h.app, body, {
      orgId: tenant,
      clientId: CLIENT,
      ...(path !== undefined ? { path } : {}),
    });
  const BOUND_PATH = `/v1/checkout-blocks/commerce-render/blocks/${SURVEY_BLOCK}`;
  const counts = (orderId: string) =>
    withTenantTransaction(h.db.pool, tenantId, async (client) => {
      const exposures = await client.query<{ n: number }>(
        "select count(*)::int as n from convert.experiment_exposures where order_id = $1",
        [orderId],
      );
      const impressions = await client.query<{ n: number }>(
        "select count(*)::int as n from convert.survey_impressions where order_id = $1",
        [orderId],
      );
      return { exposures: exposures.rows[0]!.n, impressions: impressions.rows[0]!.n };
    });
  const surveyViews = (from: number) =>
    h.hostPort.events
      .slice(from)
      .filter(
        (e) =>
          e.eventName === "checkout_block_viewed" && e.properties["blockType"] === "survey_card",
      );

  it("keeps legacy callers on the v1.0 surface: no survey_card, no phantom survey analytics or impressions", async () => {
    const orderId = "gid://shopify/Order/88000";
    const before = h.hostPort.events.length;
    const legacy = await post(renderBody(undefined));
    expect(legacy.status).toBe(200);
    expect(legacy.headers.get("cache-control")).toBe("private, no-store");
    expect(((await legacy.json()) as Record<string, unknown>)["type"]).toBe("upsell_offer");
    // A v1.0 caller that adds an orderId still never receives a survey it cannot render.
    await expectSigned204(await post(renderBody(orderId), BOUND_PATH));
    await expectSigned204(await post(renderBody(orderId, { placementId: SURVEY_BLOCK })));
    expect(surveyViews(before)).toHaveLength(0);
    expect((await counts(orderId)).impressions).toBe(0);
  });

  it("gates survey_card on acceptedTypes, orderId, and the Thank-You slot", async () => {
    const orderId = "gid://shopify/Order/88001";
    const before = h.hostPort.events.length;
    const bound = { placementId: SURVEY_BLOCK };
    await expectSigned204(
      await post(renderBody(orderId, { ...bound, acceptedTypes: ["upsell_offer"] })),
    );
    await expectSigned204(
      await post(renderBody(undefined, { ...bound, acceptedTypes: ALL_TYPES })),
    );
    await expectSigned204(
      await post(
        renderBody(orderId, { slot: "order_status_after_details", acceptedTypes: ALL_TYPES }),
        BOUND_PATH,
      ),
    );
    expect(surveyViews(before)).toHaveLength(0);
    expect(await counts(orderId)).toEqual({ exposures: 0, impressions: 0 });
  });

  it("rejects malformed path block keys and duplicate acceptedTypes", async () => {
    const badKey = await post(
      renderBody("gid://shopify/Order/88002", { acceptedTypes: ALL_TYPES }),
      "/v1/checkout-blocks/commerce-render/blocks/Not%20A%20Key",
    );
    expect(badKey.status).toBe(400);
    expect(badKey.headers.get("cache-control")).toBe("private, no-store");
    expect(await badKey.json()).toEqual({
      error: "invalid_request",
      issues: ["blockKey: invalid block key"],
    });
    const duplicate = await post(
      renderBody("gid://shopify/Order/88002", { acceptedTypes: ["survey_card", "survey_card"] }),
    );
    expect(duplicate.status).toBe(400);
    expect(duplicate.headers.get("cache-control")).toBe("private, no-store");
    const unknown = await post(
      renderBody("gid://shopify/Order/88002", { acceptedTypes: ["popup"] }),
    );
    expect(unknown.status).toBe(400);
    const badPlacement = await post(
      renderBody("gid://shopify/Order/88002", { placementId: "constructor" }),
    );
    expect(badPlacement.status).toBe(400);
  });

  it("serves the upsell to the generic placement and the survey to its bound placement, then never leaks the sibling", async () => {
    const orderId = "gid://shopify/Order/88003";
    const v11 = { acceptedTypes: ALL_TYPES };

    const generic = await post(renderBody(orderId, { ...v11, placementId: "convert_upsell" }));
    expect(generic.status).toBe(200);
    expect(((await generic.json()) as Record<string, unknown>)["type"]).toBe("upsell_offer");
    expect(await counts(orderId)).toEqual({ exposures: 1, impressions: 0 });

    const surveyOrder = "gid://shopify/Order/88004";
    const before = h.hostPort.events.length;
    for (const [body, path] of [
      [renderBody(surveyOrder, { ...v11, placementId: SURVEY_BLOCK }), undefined],
      [renderBody(surveyOrder, v11), BOUND_PATH],
    ] as const) {
      const res = await post(body, path);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      const raw = await res.text();
      expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(16_384);
      expect(raw).not.toMatch(/https?:/);
      expect(
        verifySignature({
          secret: PROVIDER_SECRET,
          rawBody: raw,
          signature: res.headers.get(SIGNATURE_HEADER) ?? undefined,
          timestamp: res.headers.get(TIMESTAMP_HEADER) ?? undefined,
          now: new Date(),
        }),
      ).toEqual({ ok: true, version: "v1" });
      const block = JSON.parse(raw) as Record<string, unknown>;
      for (const forbidden of [...FORBIDDEN_PLACEMENT_KEYS, "experiment", "placementId"]) {
        expect(Object.hasOwn(block, forbidden)).toBe(false);
      }
      expect(block).toMatchObject({
        type: "survey_card",
        surveyKey: SURVEY_KEY,
        prompt: "How did you hear about us?",
        questionType: "single_choice",
        allowOther: true,
        otherLabel: "Other",
        submitLabel: "Submit",
      });
      const options = block["options"] as Array<{ key: string; label: string }>;
      expect(options.map((o) => o.key).toSorted()).toEqual(PILOT_OPTION_KEYS);
    }
    // Two deliveries, one deduplicated impression, and no upsell exposure for the survey placement.
    expect(await counts(surveyOrder)).toEqual({ exposures: 0, impressions: 1 });
    const views = h.hostPort.events
      .slice(before)
      .filter((e) => e.eventName === "checkout_block_viewed");
    expect(views.map((e) => e.properties["blockType"])).toEqual(["survey_card", "survey_card"]);

    const submitted = await post(
      {
        orgId: tenantId,
        clientId: CLIENT,
        surveyKey: SURVEY_KEY,
        orderId: surveyOrder,
        selectedOptionKey: "instagram",
      },
      "/v1/surveys/commerce-submit",
    );
    expect(submitted.status).toBe(200);

    await expectSigned204(
      await post(renderBody(surveyOrder, { ...v11, placementId: SURVEY_BLOCK })),
    );
    await expectSigned204(await post(renderBody(surveyOrder, v11), BOUND_PATH));
    expect((await counts(surveyOrder)).exposures).toBe(0);
  });

  it("closes the loop: render, submit with subtotal, idempotent retry, clarify, and summary", async () => {
    // Its own tenant, so the summary counts only this order whatever ran before.
    const tenant = await provisionSurveyTenant("98510");
    const orderId = "gid://shopify/Order/88010";
    const rendered = await post(
      renderBody(orderId, { acceptedTypes: ALL_TYPES, placementId: SURVEY_BLOCK }, tenant),
      undefined,
      tenant,
    );
    expect(((await rendered.json()) as Record<string, unknown>)["type"]).toBe("survey_card");

    const answer = {
      orgId: tenant,
      clientId: CLIENT,
      surveyKey: SURVEY_KEY,
      orderId: "88010",
      selectedOptionKey: "podcast",
      subtotal: "79.98",
      currencyCode: "USD",
      responsePosition: 1,
      submitDeltaMs: 1200,
      utmSource: "newsletter",
    };
    const first = await post(answer, "/v1/surveys/commerce-submit", tenant);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    expect(await first.json()).toEqual({
      status: "recorded",
      alreadySubmitted: false,
      metafield: "written",
      followUp: FOLLOW_UP,
      incentive: INCENTIVE,
    });
    const submittedEvents = h.hostPort.events.filter(
      (e) => e.eventName === "survey_submitted" && e.properties["orderId"] === orderId,
    );
    expect(submittedEvents).toHaveLength(1);

    const retry = await post(answer, "/v1/surveys/commerce-submit", tenant);
    expect(await retry.json()).toEqual({
      status: "recorded",
      alreadySubmitted: true,
      metafield: "written",
      followUp: FOLLOW_UP,
      incentive: INCENTIVE,
    });

    const clarify = await post(
      {
        orgId: tenant,
        clientId: CLIENT,
        surveyKey: SURVEY_KEY,
        orderId,
        selectedOptionKey: "daily_story",
      },
      "/v1/surveys/commerce-clarify",
      tenant,
    );
    expect(clarify.status).toBe(200);
    expect(clarify.headers.get("cache-control")).toBe("private, no-store");
    expect(await clarify.json()).toEqual({
      status: "recorded",
      orderId,
      surveyKey: SURVEY_KEY,
      metafield: "written",
    });

    expect(h.hostPort.metafieldWrites.filter((w) => w.orderId === orderId)).toEqual([
      {
        tenantId: tenant,
        orderId,
        namespace: "archway_convert",
        key: "attribution_source",
        value: "podcast",
        type: "single_line_text_field",
      },
      {
        tenantId: tenant,
        orderId,
        namespace: "archway_convert",
        key: "attribution_detail",
        value: "daily_story",
        type: "single_line_text_field",
      },
    ]);

    await expectSigned204(
      await post(
        renderBody(orderId, { acceptedTypes: ALL_TYPES, placementId: SURVEY_BLOCK }, tenant),
        undefined,
        tenant,
      ),
    );

    const summary = await h.app.request(`/v1/surveys/summary?tenantId=${tenant}`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN.reveal()}` },
    });
    expect(summary.status).toBe(200);
    const body = (await summary.json()) as { surveys: Array<Record<string, unknown>> };
    const survey = body.surveys.find((s) => s["surveyKey"] === SURVEY_KEY);
    expect(survey).toMatchObject({ impressions: 1, responses: 1, clarificationsCount: 1 });
    expect(survey!["options"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "podcast", count: 1, attributedRevenueCents: 7998 }),
      ]),
    );
  });
});

describe("CHECKOUTBLOCKS1B bound placements, survey safety, and exposure backfill with replay dedup (PG18)", () => {
  let h: Harness;
  const CLIENT = "app_convert_pilot";
  let baseTs: number | undefined;
  let tsOffset = 0;
  /**
   * Replay dedup is on: every request gets its own timestamp inside the tolerance window.
   * One baseline per suite, stepped back per call, so two calls never share a timestamp across a second boundary.
   */
  const freshTs = () => {
    baseTs ??= Math.floor(Date.now() / 1000);
    if (tsOffset >= 240) throw new Error("freshTs exhausted the replay tolerance window");
    return String(baseTs - tsOffset++);
  };
  const post = (
    tenant: string,
    body: Record<string, unknown>,
    options: { path?: string; timestamp?: string; clientId?: string; tenantHeader?: string } = {},
  ) =>
    postCommerce(h.app, body, {
      orgId: tenant,
      clientId: options.clientId ?? CLIENT,
      timestamp: options.timestamp ?? freshTs(),
      ...(options.path !== undefined ? { path: options.path } : {}),
      ...(options.tenantHeader !== undefined
        ? { extraHeaders: { [TENANT_HEADER]: options.tenantHeader } }
        : {}),
    });
  const renderBody = (
    tenant: string,
    cartSuffix: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    orgId: tenant,
    clientId: CLIENT,
    slot: THANK_YOU,
    cartToken: findCart(tenant, "monetize_upsell", cartSuffix),
    cartLines: [{ productId: P(1), variantId: V(1), quantity: 1 }],
    subtotal: "79.98",
    countryCode: "US",
    currencyCode: "USD",
    ...extra,
  });
  const exposureState = (tenant: string) =>
    withTenantTransaction(h.db.pool, tenant, async (client) => {
      const rows = await client.query<{ order_id: string | null }>(
        "select order_id from convert.experiment_exposures order by exposed_at",
      );
      const rolled = await client.query<{ n: number }>(
        "select coalesce(sum(impressions), 0)::int as n from convert.events_rollup_daily where experiment_key = $1",
        [EXPERIMENT],
      );
      const impressions = await client.query<{ n: number }>(
        "select count(*)::int as n from convert.survey_impressions",
      );
      return {
        exposures: rows.rows.map((r) => r.order_id),
        rolledImpressions: rolled.rows[0]!.n,
        surveyImpressions: impressions.rows[0]!.n,
      };
    });
  const viewedSince = (from: number) =>
    h.hostPort.events.slice(from).filter((e) => e.eventName === "checkout_block_viewed");

  let pilot: string;
  let disabled: string;

  beforeAll(async () => {
    h = await createHarness({ dedupeReplays: true });
    pilot = await h.provisionTenant("98600", false);
    await applySurveyProfile(h, pilot);
    disabled = await h.provisionTenant("98601", false);
    await applySurveyProfile(h, disabled, undefined, (block) =>
      block["key"] === SURVEY_BLOCK ? { ...block, enabled: false } : block,
    );
  });

  afterAll(async () => {
    await h.db.drop();
  });

  it("keeps a placement bound to a disabled or cross-slot block: 204, no sibling, no exposure", async () => {
    const before = h.hostPort.events.length;
    const orderId = "gid://shopify/Order/96001";
    const v11 = { acceptedTypes: ALL_TYPES, orderId };
    await expectSigned204(
      await post(
        disabled,
        renderBody(disabled, "_disabled", { ...v11, placementId: SURVEY_BLOCK }),
      ),
    );
    await expectSigned204(
      await post(disabled, renderBody(disabled, "_disabled", v11), {
        path: `/v1/checkout-blocks/commerce-render/blocks/${SURVEY_BLOCK}`,
      }),
    );
    // A known block configured on the checkout surface never binds the Thank-You placement to a sibling.
    await expectSigned204(
      await post(
        disabled,
        renderBody(disabled, "_disabled", {
          ...v11,
          placementId: "blk_checkout_hardcover_upgrade",
        }),
      ),
    );
    await expectSigned204(
      await post(
        pilot,
        renderBody(pilot, "_cross", { ...v11, placementId: "blk_checkout_hardcover_upgrade" }),
      ),
    );
    expect(viewedSince(before)).toEqual([]);
    expect(await exposureState(disabled)).toEqual({
      exposures: [],
      rolledImpressions: 0,
      surveyImpressions: 0,
    });

    // An unknown placement id keeps generic slot order.
    const generic = await post(
      disabled,
      renderBody(disabled, "_disabled", { ...v11, placementId: "convert_thankyou_upsell" }),
    );
    expect(generic.status).toBe(200);
    expect(((await generic.json()) as Record<string, unknown>)["type"]).toBe("upsell_offer");
    expect((await exposureState(disabled)).exposures).toEqual([orderId]);
  });

  it("refuses a survey whose prompt carries a URL, and never lists a configured 'other' twice", async () => {
    const urlTenant = await h.provisionTenant("98602", false);
    await applySurveyProfile(h, urlTenant, (survey) => ({
      ...survey,
      prompt: "Tell us at https://example.org",
    }));
    const v11 = { acceptedTypes: ALL_TYPES, placementId: SURVEY_BLOCK };
    await expectSigned204(
      await post(
        urlTenant,
        renderBody(urlTenant, "_url", { ...v11, orderId: "gid://shopify/Order/96010" }),
      ),
    );
    expect((await exposureState(urlTenant)).surveyImpressions).toBe(0);

    const otherTenant = await h.provisionTenant("98603", false);
    await applySurveyProfile(h, otherTenant, (survey) => {
      const { otherLabel: _drop, ...rest } = survey;
      return {
        ...rest,
        randomizeOptions: false,
        options: [...(survey["options"] as ProfileRecord[]), { key: "other", label: "Elsewhere" }],
      };
    });
    const orderId = "gid://shopify/Order/96011";
    const res = await post(otherTenant, renderBody(otherTenant, "_other", { ...v11, orderId }));
    expect(res.status).toBe(200);
    const block = (await res.json()) as {
      options: Array<{ key: string }>;
      allowOther: boolean;
      otherLabel: string;
    };
    expect(block.options.map((o) => o.key)).toEqual([
      "instagram",
      "facebook",
      "tiktok",
      "google_search",
      "friend_family",
      "podcast",
    ]);
    expect(block).toMatchObject({ allowOther: true, otherLabel: "Elsewhere" });
    const submitted = await post(
      otherTenant,
      {
        orgId: otherTenant,
        clientId: CLIENT,
        surveyKey: SURVEY_KEY,
        orderId,
        selectedOptionKey: "other",
        otherText: "A local fair",
      },
      { path: "/v1/surveys/commerce-submit" },
    );
    expect(submitted.status).toBe(200);
  });

  it("backfills the order on the same cart's orderless exposure without a second impression or view", async () => {
    const tenant = await h.provisionTenant("98604", false);
    await applySurveyProfile(h, tenant);
    const legacy = (orderId?: string) =>
      renderBody(tenant, "_backfill", {
        placementId: "convert_thankyou_upsell",
        ...(orderId !== undefined ? { orderId } : {}),
      });
    const before = h.hostPort.events.length;

    const orderless = await post(tenant, legacy());
    expect(((await orderless.json()) as Record<string, unknown>)["type"]).toBe("upsell_offer");
    expect(await exposureState(tenant)).toEqual({
      exposures: [null],
      rolledImpressions: 1,
      surveyImpressions: 0,
    });
    expect(viewedSince(before)).toHaveLength(1);

    const ordered = await post(tenant, legacy("gid://shopify/Order/96020"));
    expect(ordered.status).toBe(200);
    expect(await exposureState(tenant)).toEqual({
      exposures: ["gid://shopify/Order/96020"],
      rolledImpressions: 1,
      surveyImpressions: 0,
    });
    expect(viewedSince(before)).toHaveLength(1);

    // An established order is never overwritten by a later render of the same cart.
    expect((await post(tenant, legacy("gid://shopify/Order/96021"))).status).toBe(200);
    expect(await exposureState(tenant)).toEqual({
      exposures: ["gid://shopify/Order/96020"],
      rolledImpressions: 1,
      surveyImpressions: 0,
    });
    expect(viewedSince(before)).toHaveLength(1);
  });

  it("accepts an upper-case body orgId equal to the lower-case header org", async () => {
    const body = renderBody(pilot, "_upper", {
      orgId: pilot.toUpperCase(),
      placementId: "convert_thankyou_upsell",
    });
    const res = await post(pilot, body);
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, unknown>)["type"]).toBe("upsell_offer");
    const otherOrg = await post(
      pilot,
      renderBody(pilot, "_upper", { orgId: "00000000-0000-4000-8000-0000000000AB" }),
    );
    expect(otherOrg.status).toBe(403);
    expect(await otherOrg.json()).toEqual({ error: "tenant_mismatch" });
    const malformed = await post(pilot, renderBody(pilot, "_upper", { orgId: "not-a-uuid" }));
    expect(malformed.status).toBe(403);
  });

  it("keeps the replay slot of a request refused with 403 tenant_mismatch", async () => {
    for (const mismatch of [
      { clientId: "intruder_client" },
      { tenantHeader: "00000000-0000-4000-8000-0000000000ac" },
    ]) {
      const body = renderBody(pilot, `_replay_${Object.keys(mismatch)[0]}`, {
        placementId: "convert_thankyou_upsell",
      });
      const timestamp = freshTs();
      const refused = await post(pilot, body, { timestamp, ...mismatch });
      expect(refused.status).toBe(403);
      expect(refused.headers.get("cache-control")).toBe("private, no-store");
      expect(refused.headers.get(SIGNATURE_HEADER)).toBeNull();
      expect(await refused.json()).toEqual({ error: "tenant_mismatch" });
      // The same signed bytes, now with consistent headers, still hold their one claim.
      expect((await post(pilot, body, { timestamp })).status).toBe(200);
      const replay = await post(pilot, body, { timestamp });
      expect(replay.status).toBe(401);
      expect(replay.headers.get("cache-control")).toBe("private, no-store");
      expect(await replay.json()).toEqual({ error: "replayed_request" });
    }
  });

  it("answers early 401 and 413 unsigned and uncached", async () => {
    const body = renderBody(pilot, "_early");
    const stale = await post(pilot, body, { timestamp: String(Number(nowSeconds()) - 3_600) });
    expect(stale.status).toBe(401);
    expect(stale.headers.get("cache-control")).toBe("private, no-store");
    expect(stale.headers.get(SIGNATURE_HEADER)).toBeNull();

    const huge = await post(pilot, { ...body, padding: "x".repeat(300 * 1024) });
    expect(huge.status).toBe(413);
    expect(huge.headers.get("cache-control")).toBe("private, no-store");
    expect(huge.headers.get(SIGNATURE_HEADER)).toBeNull();
    expect(await huge.json()).toEqual({ error: "payload_too_large" });
  });

  it("projects one_click_order_amend mode only on thank_you_after_details with an orderId", async () => {
    const sampleOneClickBlock: CheckoutBlock = {
      type: "upsell_offer",
      blockKey: "one_click_upsell",
      heading: "Add a pouch?",
      ctaLabel: "Add now",
      mode: "one_click_order_amend",
      offers: [{ variantId: V(4), customAttributes: [] }],
    };
    const sampleNewCheckoutBlock: CheckoutBlock = {
      ...sampleOneClickBlock,
      mode: "new_checkout",
    };

    expect(
      selectCommerceContentBlock([sampleOneClickBlock], THANK_YOU, { hasOrderId: true }),
    ).toEqual({
      type: "upsell_offer",
      heading: "Add a pouch?",
      variantIds: [V(4)],
      ctaLabel: "Add now",
      mode: "one_click_order_amend",
    });
    expect(
      selectCommerceContentBlock([sampleOneClickBlock], THANK_YOU, { hasOrderId: false }),
    ).toEqual({
      type: "upsell_offer",
      heading: "Add a pouch?",
      variantIds: [V(4)],
      ctaLabel: "Add now",
    });
    expect(
      selectCommerceContentBlock([sampleOneClickBlock], "before_pay_button", { hasOrderId: true }),
    ).toEqual({
      type: "upsell_offer",
      heading: "Add a pouch?",
      variantIds: [V(4)],
      ctaLabel: "Add now",
    });
    expect(
      selectCommerceContentBlock([sampleNewCheckoutBlock], THANK_YOU, { hasOrderId: true }),
    ).toEqual({
      type: "upsell_offer",
      heading: "Add a pouch?",
      variantIds: [V(4)],
      ctaLabel: "Add now",
    });

    const tenant = await h.provisionTenant("98605", false);
    await applyProfile(
      h.db.pool,
      tenant,
      {
        schemaVersion: "1.0.0",
        host: { adapter: "shopify", deployment: "shopify" },
        rulesets: [
          {
            id: "picks",
            name: "Picks",
            rules: [
              {
                id: "all",
                match: "all",
                conditions: [],
                action: { type: "static_variants", variantIds: [V(4)] },
              },
            ],
          },
        ],
        blocks: [
          {
            key: "blk_one_click_ty",
            surface: "thank_you",
            slot: THANK_YOU,
            blockType: "upsell_offer",
            rulesetKey: "picks",
            heading: "Add a matching case?",
            ctaLabel: "Add to order",
            mode: "one_click_order_amend",
          },
        ],
      },
      { actor: "test", expectedVersion: 0 },
    );

    const common = {
      orgId: tenant,
      clientId: CLIENT,
      slot: THANK_YOU,
      cartToken: "one_click_cart_1",
      cartLines: [{ productId: P(1), variantId: V(1), quantity: 1 }],
      subtotal: "49.99",
      countryCode: "US",
      currencyCode: "USD",
    };

    const withOrder = await post(tenant, {
      ...common,
      orderId: "gid://shopify/Order/96050",
    });
    expect(withOrder.status).toBe(200);
    const withOrderRaw = await withOrder.text();
    expect(
      verifySignature({
        secret: PROVIDER_SECRET,
        rawBody: withOrderRaw,
        signature: withOrder.headers.get(SIGNATURE_HEADER) ?? undefined,
        timestamp: withOrder.headers.get(TIMESTAMP_HEADER) ?? undefined,
        now: new Date(),
      }),
    ).toEqual({ ok: true, version: "v1" });
    const withOrderJson = JSON.parse(withOrderRaw) as Record<string, unknown>;
    for (const forbidden of FORBIDDEN_PLACEMENT_KEYS) {
      expect(Object.hasOwn(withOrderJson, forbidden)).toBe(false);
    }
    expect(withOrderJson).toEqual({
      type: "upsell_offer",
      heading: "Add a matching case?",
      variantIds: [V(4)],
      ctaLabel: "Add to order",
      mode: "one_click_order_amend",
    });

    const withoutOrder = await post(tenant, common);
    expect(withoutOrder.status).toBe(200);
    expect(await withoutOrder.json()).toEqual({
      type: "upsell_offer",
      heading: "Add a matching case?",
      variantIds: [V(4)],
      ctaLabel: "Add to order",
    });

    const standardRender = await h.signedPost("/v1/checkout-blocks/render", {
      tenantId: tenant,
      slot: THANK_YOU,
      cartToken: "one_click_cart_2",
      orderId: "gid://shopify/Order/96050",
      cartLines: [
        { lineId: "l1", productId: P(1), variantId: V(1), quantity: 1, unitPriceCents: 4999 },
      ],
      subtotalCents: 4999,
      countryCode: "US",
      currencyCode: "USD",
    });
    expect(standardRender.status).toBe(200);
    expect(await standardRender.json()).toMatchObject({
      failOpen: false,
      blocks: [
        {
          type: "upsell_offer",
          blockKey: "blk_one_click_ty",
          mode: "one_click_order_amend",
        },
      ],
    });
  });
});
