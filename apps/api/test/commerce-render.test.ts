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
import {
  adminSessions,
  createHarness,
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
    app.request("http://convert.test/v1/checkout-blocks/commerce-render", {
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
    ).toEqual({ ok: true });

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
    ).toEqual({ ok: true });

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
