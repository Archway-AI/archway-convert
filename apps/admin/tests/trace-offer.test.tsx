// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The config package loads the database migrator, which cannot start in a browser environment.
vi.mock("../../../packages/db/dist/migrate.js", () => ({}));

import { traceRuleset } from "@archwayai/convert-rules-engine/trace";
import type { Ruleset } from "@archwayai/convert-rules-engine/types";
import { POST } from "../src/app/api/debug/trace-offer/route";
import Sandbox from "../src/app/rulesets/sandbox";
import type { OfferTrace, TraceBlock, TraceRequest } from "../src/offer-trace";
import { sample } from "../src/sample";

const T1 = "2addbd77-1599-4bd3-953b-24a2e136b818";
const T2 = "7d1a3b1e-4c53-4b0a-9d0e-0b1f7a0c9a11";
const VARIANT = "gid://shopify/ProductVariant/123";
const fetchMock = vi.fn<typeof fetch>();
const DASHES_OR_ARROWS = /[–—‘’“”→]|->/;

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fetchMock.mockReset();
});

const request = {
  rulesetId: "pairings",
  context: {
    cart: {
      lines: [{ productId: "mug", variantId: "stoneware-mug", quantity: 2, unitPriceCents: 2500 }],
      subtotalCents: 5000,
      currencyCode: "USD",
    },
    countryCode: "US",
  },
} satisfies TraceRequest;

/** What the Convert API really answers, built from the engine's own trace. */
function apiTrace(over: Record<string, unknown> = {}, ruleset: Ruleset = sample.rulesets[0]!) {
  const { candidates, ...trace } = traceRuleset(ruleset, {
    countryCode: "US",
    cart: {
      currencyCode: "USD",
      subtotalCents: 5000,
      lines: [{ ...request.context.cart.lines[0]!, lineId: "line-1" }],
    },
  });
  return {
    tenantId: T1,
    tenantActive: true,
    rulesetId: ruleset.id,
    rulesetSource: "stored",
    catalogSource: "host",
    catalogSize: 4,
    edgeSource: "live",
    trace: { ...trace, candidates, secret: "leaky upstream detail" },
    bindingDrops: [],
    offers: candidates.map(({ variantId, sourceRuleId, actionType, score }) => ({
      variantId,
      sourceRuleId,
      actionType,
      score,
      customAttributeKeys: ["_gift"],
      configuratorFlowKey: "internal",
    })),
    wouldServe: candidates.length > 0,
    internal: "leaky upstream detail",
    ...over,
  };
}

const send = (body: unknown) =>
  POST(
    new Request("https://console.example.org/api/debug/trace-offer", {
      method: "POST",
      headers: { authorization: "Bearer gateway-token", "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

const sent = () => JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as unknown;

describe("POST /api/debug/trace-offer", () => {
  beforeEach(() => {
    vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
    vi.stubEnv("CONVERT_API_URL", "https://api.example.org/base/");
    vi.stubEnv("CONVERT_TENANT_ID", T1.toUpperCase());
    fetchMock.mockImplementation(async () => Response.json(apiTrace()));
  });

  it("adds the verified store and the line ids the API needs", async () => {
    const response = await send({
      rulesetId: "pairings",
      blockKey: "pair",
      subjectToken: "  shopper-1 ",
      context: {
        cart: {
          ...request.context.cart,
          lines: [
            {
              ...request.context.cart.lines[0],
              tags: ["new"],
              collectionIds: ["kitchen"],
              sku: "MUG",
            },
          ],
        },
        countryCode: "CA",
        discountCodes: ["SAVE10"],
        customer: { orderCount: 1, totalSpentCents: 100, isSubscriber: false, tags: ["vip"] },
      },
    });
    // The default answer carries no block, so this one is refused after the call.
    expect(response.status).toBe(502);
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      "https://api.example.org/base/v1/debug/trace-offer",
    );
    expect(sent()).toEqual({
      tenantId: T1,
      rulesetId: "pairings",
      blockKey: "pair",
      subjectToken: "shopper-1",
      context: {
        cart: {
          currencyCode: "USD",
          subtotalCents: 5000,
          lines: [
            {
              lineId: "line-1",
              productId: "mug",
              variantId: "stoneware-mug",
              quantity: 2,
              unitPriceCents: 2500,
              tags: ["new"],
              collectionIds: ["kitchen"],
              sku: "MUG",
            },
          ],
        },
        countryCode: "CA",
        appliedDiscountCodes: ["SAVE10"],
        customer: { orderCount: 1, totalSpentCents: 100, isSubscriber: false, tags: ["vip"] },
      },
    });
  });

  it("omits a blank test shopper", async () => {
    expect((await send({ ...request, subjectToken: "   " })).status).toBe(200);
    expect(sent()).not.toHaveProperty("subjectToken");
  });

  const line = request.context.cart.lines[0]!;
  const withCart = (cart: object) => ({
    ...request,
    context: { cart: { ...request.context.cart, ...cart } },
  });
  it.each<[string, unknown]>([
    ["a tenant", { ...request, tenantId: T1 }],
    ["an inline ruleset", { ...request, ruleset: sample.rulesets[0] }],
    ["an unknown key", { ...request, debug: true }],
    ["an array", [request]],
    ["null", null],
    ["no ruleset", { context: request.context }],
    ["a malformed ruleset id", { ...request, rulesetId: "../pairings" }],
    ["a malformed block key", { ...request, blockKey: "Pair Block" }],
    ["a long test shopper", { ...request, subjectToken: "x".repeat(129) }],
    ["a control character", { ...request, subjectToken: "a\u0000b" }],
    ["a numeric test shopper", { ...request, subjectToken: 7 }],
    ["no context", { rulesetId: "pairings" }],
    ["a synthetic catalog", { ...request, context: { ...request.context, catalog: [] } }],
    ["a lowercase country", { ...request, context: { ...request.context, countryCode: "us" } }],
    ["a customer email", { ...request, context: { ...request.context, customer: { email: "x" } } }],
    [
      "too many codes",
      { ...request, context: { ...request.context, discountCodes: Array(51).fill("A") } },
    ],
    ["a caller's line id", withCart({ lines: [{ ...line, lineId: "x" }] })],
    ["a zero quantity", withCart({ lines: [{ ...line, quantity: 0 }] })],
    ["a negative price", withCart({ lines: [{ ...line, unitPriceCents: -1 }] })],
    ["a fractional subtotal", withCart({ subtotalCents: 1.5 })],
    ["a malformed currency", withCart({ currencyCode: "usd" })],
    ["an inherited key name", { ...request, constructor: "x" }],
  ])("refuses %s before calling the API", async (_name, body) => {
    const response = await send(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns only the allowlisted trace", async () => {
    const response = await send(request);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const text = await response.text();
    expect(text).not.toMatch(/leaky|internal|tenantId|detail|evaluationTimeMs/);
    expect(JSON.parse(text)).toEqual({
      rulesetId: "pairings",
      wouldServe: true,
      catalogSource: "host",
      catalogSize: 4,
      edgeSource: "live",
      offers: [
        {
          variantId: "linen-towel",
          sourceRuleId: "linen",
          actionType: "static_variants",
          score: expect.any(Number),
          customAttributeKeys: ["_gift"],
        },
      ],
      bindingDrops: [],
      trace: {
        rules: [
          {
            ruleId: "linen",
            match: "all",
            status: "matched",
            conditions: [
              { type: "cart_subtotal", passed: true },
              { type: "country_code", passed: true },
            ],
            skipped: [],
            hidesOffers: false,
          },
          {
            ruleId: "coasters",
            match: "all",
            status: "skipped_max_results",
            conditions: [],
            skipped: [],
            hidesOffers: false,
          },
        ],
      },
    });
  });

  it("keeps the requested block and drops the fields the page does not use", async () => {
    const block = {
      blockKey: "pair",
      found: true,
      enabled: true,
      surface: "checkout",
      experimentKey: "checkout-pair",
      experimentFound: true,
      experimentStatus: "running",
      assignment: { assigned: true, variantKey: "control", isHoldout: true, bucket: 12 },
      recordsExposure: false,
      wouldShow: false,
      reasons: ["experiment_variant_hides_block"],
    };
    fetchMock.mockImplementation(async () => Response.json(apiTrace({ block })));
    const response = await send({ ...request, blockKey: "pair" });
    expect(((await response.json()) as OfferTrace).block).toEqual({
      blockKey: "pair",
      found: true,
      enabled: true,
      experimentKey: "checkout-pair",
      experimentStatus: "running",
      assignment: { assigned: true, variantKey: "control", isHoldout: true },
      recordsExposure: false,
      wouldShow: false,
      reasons: ["experiment_variant_hides_block"],
    });
    // A block nobody asked about is dropped, and one about another placement is refused.
    expect(await (await send(request)).json()).not.toHaveProperty("block");
    expect((await send({ ...request, blockKey: "other" })).status).toBe(502);
  });

  it.each<[string, unknown]>([
    ["another store", apiTrace({ tenantId: T2 })],
    ["another ruleset", apiTrace({ rulesetId: "wrapping" })],
    ["no store", apiTrace({ tenantId: undefined })],
    ["no trace", apiTrace({ trace: undefined })],
    ["an inactive store", { tenantId: T1, tenantActive: false, wouldServe: false }],
    [
      "a malformed reason",
      apiTrace({ bindingDrops: [{ variantId: "a", sourceRuleId: "b", reason: "Raw text!" }] }),
    ],
    ["a malformed offer", apiTrace({ offers: [{ variantId: "a" }] })],
    ["a list", []],
  ])("answers 502 for a result about %s", async (_name, body) => {
    fetchMock.mockImplementation(async () => Response.json(body));
    const response = await send(request);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "api_unavailable" });
  });

  it.each([
    [400, 400, "invalid_request"],
    [401, 401, "unauthorized"],
    [403, 403, "forbidden"],
    [404, 404, "ruleset_not_found"],
    [422, 422, "unsafe_trace_output"],
    [429, 429, "rate_limited"],
    [413, 502, "api_unavailable"],
    [500, 502, "api_unavailable"],
  ])("maps upstream %i to %i %s without its text", async (upstream, status, error) => {
    fetchMock.mockImplementation(async () =>
      Response.json({ error: "leaky upstream detail" }, { status: upstream }),
    );
    const response = await send(request);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
  });

  it("answers 502 when the API cannot be reached", async () => {
    fetchMock.mockRejectedValue(new Error("leaky upstream detail"));
    const response = await send(request);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "api_unavailable" });
  });
});

const trace = (over: Partial<OfferTrace> = {}): OfferTrace => ({
  rulesetId: "pairings",
  wouldServe: true,
  catalogSource: "host",
  catalogSize: 4,
  edgeSource: "live",
  offers: [
    {
      variantId: VARIANT,
      sourceRuleId: "coasters",
      actionType: "static_variants",
      score: 1,
      customAttributeKeys: [],
    },
  ],
  bindingDrops: [],
  trace: {
    rules: [
      {
        ruleId: "linen",
        match: "all",
        status: "not_matched",
        conditions: [
          { type: "cart_subtotal", passed: false },
          { type: "country_code", passed: true },
        ],
        skipped: [],
        hidesOffers: false,
      },
      {
        ruleId: "coasters",
        match: "all",
        status: "matched",
        conditions: [
          { type: "cart_subtotal", passed: true },
          { type: "country_code", passed: true },
        ],
        skipped: [],
        hidesOffers: false,
      },
    ],
  },
  ...over,
});

const block = (over: Partial<TraceBlock>): TraceBlock => ({
  blockKey: "pair",
  found: true,
  enabled: true,
  wouldShow: false,
  reasons: [],
  ...over,
});

const answer = (over: Partial<OfferTrace> = {}) =>
  fetchMock.mockImplementation(async () => Response.json(trace(over)));

describe("live check on Rulesets", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });
  const mount = (rulesets: readonly Ruleset[] = sample.rulesets) =>
    act(() =>
      root.render(
        <Sandbox rulesets={rulesets} blocks={sample.blocks} tenantId={T1} isPreview={false} />,
      ),
    );
  const field = (name: string) =>
    [...container.querySelectorAll("label")]
      .find((label) => label.textContent!.startsWith(name))!
      .querySelector<HTMLInputElement | HTMLSelectElement>("input, select")!;
  const change = (name: string, value: string) =>
    act(async () => {
      const element = field(name);
      const proto = Object.getPrototypeOf(element) as object;
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  const run = () =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === "Run live check")!;
  const press = () => act(async () => run().click());
  const region = () => container.querySelector('[role="region"][aria-live="polite"]')!;
  const badges = () =>
    [...region().querySelectorAll('[data-slot="badge"]')].map((b) => [
      b.textContent,
      (b as HTMLElement).dataset["tone"],
    ]);

  it("stays out of the sample preview and out of a store without rulesets", () => {
    const heading = "Check why an offer showed";
    expect(renderToStaticMarkup(<Sandbox rulesets={sample.rulesets} />)).not.toContain(heading);
    expect(renderToStaticMarkup(<Sandbox rulesets={[]} isPreview={false} />)).not.toContain(
      heading,
    );
  });

  it("says the check is read-only and sends the simulated cart to the pinned store", async () => {
    mount();
    expect(container.textContent).toContain("Does not record test visits or change your store.");
    expect(fetchMock).not.toHaveBeenCalled();
    answer();
    await change("Quantity", "3");
    await change("Country", "CA");
    await change("Placement block", "pair");
    await change("Test shopper ID", " shopper-1 ");
    await press();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`/api/debug/trace-offer?tenantId=${T1}`);
    expect(JSON.parse(String(init?.body))).toEqual({
      rulesetId: "pairings",
      blockKey: "pair",
      subjectToken: "shopper-1",
      context: {
        countryCode: "CA",
        cart: {
          currencyCode: "USD",
          subtotalCents: 7500,
          lines: [
            { productId: "mug", variantId: "stoneware-mug", quantity: 3, unitPriceCents: 2500 },
          ],
        },
      },
    });
  });

  it("lists only the blocks that use the chosen ruleset", async () => {
    mount();
    const options = () =>
      [...field("Placement block").querySelectorAll("option")].map((o) => o.textContent);
    expect(options()).toEqual(["None", "Complete the set", "Pairs well with"]);
    await change("Placement block", "pair");
    await change("Ruleset", "wrapping");
    expect(options()).toEqual(["None"]);
    expect(field("Placement block").value).toBe("");
  });

  it("explains each rule and condition and names the returned offer", async () => {
    mount();
    answer();
    await press();
    expect(badges()).toEqual([
      ["Offer would show", "ok"],
      ["Did not match", "neutral"],
      ["Did not pass", "neutral"],
      ["Passed", "ok"],
      ["Matched", "ok"],
      ["Passed", "ok"],
      ["Passed", "ok"],
    ]);
    const text = region().textContent!;
    expect(text).toContain("Subtotal is at least $50.00");
    expect(text).toContain("Country is US");
    expect(text).toContain("Variant #123 from rule 2 (coasters)");
    expect(text).not.toMatch(DASHES_OR_ARROWS);
    const details = region().querySelector("details.technical")!;
    expect(details.hasAttribute("open")).toBe(false);
    for (const raw of ["host", "Catalog items loaded: 4", "live", "linen", VARIANT])
      expect(details.textContent).toContain(raw);
  });

  it("falls back to the condition's kind when the live ruleset has changed", async () => {
    mount();
    const [rule] = trace().trace.rules;
    answer({
      trace: { rules: [{ ...rule!, conditions: [{ type: "customer_tag", passed: false }] }] },
    });
    await press();
    expect(region().textContent).toContain("Customer tag");
    expect(region().textContent).not.toContain("Subtotal is at least");
  });

  it("shows nested groups, rules it did not check and rules that hide offers", async () => {
    const group = {
      type: "group" as const,
      match: "any" as const,
      conditions: [
        { type: "cart_subtotal" as const, minCents: 9900 },
        { type: "customer_subscriber" as const, isSubscriber: true },
      ],
    };
    const [first, second] = sample.rulesets[0]!.rules;
    mount([{ ...sample.rulesets[0]!, rules: [{ ...first!, conditions: [group] }, second!] }]);
    const [, matched] = trace().trace.rules;
    answer({
      wouldServe: false,
      offers: [],
      trace: {
        rules: [
          {
            ...matched!,
            ruleId: "linen",
            hidesOffers: true,
            conditions: [
              {
                type: "group",
                passed: true,
                conditions: [
                  { type: "cart_subtotal", passed: false },
                  { type: "customer_subscriber", passed: true },
                ],
              },
            ],
          },
          { ...matched!, status: "skipped_after_stop", conditions: [] },
        ],
      },
    });
    await press();
    const text = region().textContent!;
    expect(badges()[0]).toEqual(["No offer would show", "warn"]);
    for (const copy of [
      "Any of these must pass",
      "Subtotal is at least $99.00",
      "Customer is a subscriber",
      "This rule turns off offers for this cart.",
      "Not checked",
      "An earlier rule stopped the check.",
      "This ruleset returned no offer for this cart.",
    ])
      expect(text).toContain(copy);
  });

  it("explains products that a matched rule or a cart attribute left out", async () => {
    mount();
    const [, matched] = trace().trace.rules;
    answer({
      wouldServe: false,
      offers: [],
      bindingDrops: [
        { variantId: VARIANT, sourceRuleId: "coasters", reason: "missing_required_keys" },
      ],
      trace: {
        rules: [
          {
            ...matched!,
            skipped: [
              { variantId: "gid://shopify/ProductVariant/9", reason: "out_of_stock" },
              ...["a", "b", "c", "d"].map((variantId) => ({
                variantId,
                reason: "already_in_cart",
              })),
              { reason: "no_matching_catalog_items" },
            ],
          },
        ],
      },
    });
    await press();
    const text = region().textContent!;
    for (const copy of [
      "Skipped Variant #123: missing required cart attribute",
      "Skipped Variant #9: out of stock",
      "Skipped 4 products: already in the cart",
      "Skipped this rule's offer: no matching product in the catalog",
    ])
      expect(text).toContain(copy);
  });

  it.each<[string, TraceBlock, string]>([
    ["disabled", block({ enabled: false, reasons: ["block_disabled"] }), "Block is disabled"],
    [
      "missing",
      block({ found: false, reasons: ["block_not_found"] }),
      "Placement block was not found",
    ],
    [
      "without a winner",
      block({ reasons: ["concluded_winner_not_found"] }),
      "Winning variant was not found",
    ],
    [
      "in the holdout",
      block({
        reasons: ["experiment_variant_hides_block"],
        assignment: { assigned: true, variantKey: "control", isHoldout: true },
      }),
      "Shopper was assigned to the holdout group",
    ],
    [
      "in another test group",
      block({
        reasons: ["experiment_variant_hides_block"],
        assignment: { assigned: true, variantKey: "b", isHoldout: false },
      }),
      "Shopper was assigned to a test group that does not see this block",
    ],
  ])("never says an offer shows in a block that is %s", async (_name, hidden, reason) => {
    mount();
    answer({ block: hidden });
    await press();
    expect(badges()[0]).toEqual(["No offer would show", "warn"]);
    expect(region().textContent).toContain("Block is hidden");
    expect(region().textContent).toContain(reason);
  });

  it("asks for a test shopper when a split test decides the block", async () => {
    mount();
    answer({
      block: block({
        wouldShow: true,
        assignment: { assigned: false, reason: "missing_subject_token" },
      }),
    });
    await press();
    expect(region().textContent).toContain("Block would show");
    expect(region().textContent).toContain("Enter a test shopper ID to check the split test");
  });

  it.each([
    ["store_selection_required", 403, "Select a store in Archway Console"],
    ["tenant_mismatch", 403, "The active store changed."],
    ["ruleset_not_found", 404, "This ruleset is not live."],
    ["unsafe_trace_output", 422, "may contain private data"],
    ["rate_limited", 429, "You ran too many checks."],
    ["constructor", 502, "Could not reach Convert right now."],
  ])("turns %s into a next step", async (error, status, message) => {
    mount();
    fetchMock.mockImplementation(async () => Response.json({ error }, { status }));
    await press();
    expect(region().textContent).toContain(message);
    expect(region().textContent).not.toContain(error);
    expect(run().disabled).toBe(false);
  });

  it("clears a result once the cart changes and ignores a late answer", async () => {
    mount();
    answer();
    await press();
    expect(region().textContent).toContain("Offer would show");
    await change("Quantity", "5");
    expect(region().textContent).toBe("");

    const late = Promise.withResolvers<Response>();
    fetchMock.mockImplementation(() => late.promise);
    await press();
    expect(region().textContent).toContain("Checking your live store");
    expect(run().disabled).toBe(true);
    await change("Quantity", "6");
    await act(async () => late.resolve(Response.json(trace())));
    expect(region().textContent).toBe("");
  });

  it("cannot run while the simulated cart is not valid", async () => {
    mount();
    await change("Quantity", "0");
    expect(run().disabled).toBe(true);
    expect(container.textContent).toContain("Fix the simulated cart above to run a check.");
  });
});
