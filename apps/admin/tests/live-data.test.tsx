import { generateKeyPairSync } from "node:crypto";
import { SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup as render } from "react-dom/server";

const headerMock = vi.hoisted(() => vi.fn<() => Promise<Headers>>());
const pathnameMock = vi.hoisted(() => vi.fn<() => string>(() => "/"));
vi.mock("next/headers", () => ({ headers: headerMock }));
vi.mock("next/navigation", () => ({ usePathname: pathnameMock }));

import { computeProfileDigest } from "@archwayai/convert-config";
import { resetConsoleOidcKeyCache } from "../src/auth";
import Layout from "../src/app/layout";
import Dashboard from "../src/app/page";
import Blocks from "../src/app/blocks/page";
import Rulesets from "../src/app/rulesets/page";
import Landing from "../src/app/landing-pages/page";
import Promos from "../src/app/promos/page";
import Shell from "../src/app/shell";
import Surveys from "../src/app/surveys/page";
import { SurveyPanels } from "../src/app/surveys/survey-panels";
import { GET as overview } from "../src/app/api/analytics/overview/route";
import { GET as summary } from "../src/app/api/surveys/summary/route";
import type { LiveOverviewResponse, LiveSurveysSummaryResponse } from "../src/live-data";
import { loadConfigBaseline } from "../src/plan";
import { sample } from "../src/sample";

const tenantId = "2addbd77-1599-4bd3-953b-24a2e136b818";
const token = "gateway-user-credential";
const base = "https://reports.example.org/service";
const fetchMock = vi.fn<typeof fetch>();
const experiment = {
  experimentKey: "pair",
  name: "Checkout test",
  surface: "checkout",
  status: "running",
  controlVariantKey: "holdout",
  treatmentVariantKey: "variant",
  controlExposures: 100,
  controlConversions: 10,
  treatmentExposures: 200,
  treatmentConversions: 25,
  expectedWeights: [50, 50],
  controlRatePct: 10,
  treatmentRatePct: 12.5,
  liftPp: 2.5,
  ciLowPp: -3,
  ciHighPp: 8,
  pValue: 0.2,
  srmPValue: 0.0001,
  srmWarning: true,
  bayesianWinProbability: 0.782,
  guardrailsPassed: false,
  guardrailReasons: ["srm_detected"],
  significant: false,
  statusLabel: "Sample ratio mismatch",
  aovLiftCents: 325,
  aovPValue: 0.04,
};
const report: LiveOverviewResponse = {
  tenantId,
  days: 30,
  currencyCode: "EUR",
  activeExperimentsCount: 7,
  incrementalRevenueCents: 34567,
  surveyImpressions: 40,
  surveyResponses: 9,
  surveyResponseRate: 0.225,
  experiments: [experiment],
};
const surveys: LiveSurveysSummaryResponse = {
  tenantId,
  days: 30,
  surveys: [
    {
      questionType: "single_choice",
      medianSubmitDeltaMs: null,
      surveyKey: "first",
      prompt: "Where did you find us?",
      slot: "top",
      enabled: true,
      impressions: 40,
      responses: 9,
      responseRatePct: 22.5,
      clarificationsCount: 4,
      options: [
        {
          attributedRevenueCents: 0,
          key: "radio",
          label: "Radio",
          count: 3,
          sharePct: 100 / 3,
          clarificationsCount: 2,
        },
      ],
    },
  ],
};
const authed = (extra?: Record<string, string>) => ({
  authorization: "Bearer " + token,
  ...extra,
});
const request = (query = "", headers: Record<string, string> | null = authed()) =>
  new Request("https://admin.example.org/api" + query, headers ? { headers } : undefined);
beforeEach(() => {
  vi.stubEnv("CONVERT_API_URL", base + "/");
  vi.stubEnv("CONVERT_CONFIG_APPLY_URL", undefined);
  vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", undefined);
  vi.stubEnv("CONVERT_TENANT_ID", tenantId);
  vi.stubGlobal("fetch", fetchMock);
  headerMock.mockResolvedValue(new Headers({ authorization: "Bearer " + token }));
  pathnameMock.mockReturnValue("/");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  headerMock.mockReset();
});
it("renders observed lift, currency, rates and traffic warnings", async () => {
  fetchMock.mockResolvedValue(Response.json(report));
  const html = render(await Dashboard());
  for (const value of [
    "P(B &gt; A) 78.2%",
    "Guardrails pending",
    ">7<",
    "+2.5 pp",
    "+€3.25",
    "€345.67",
    "22.5%",
    "Sample ratio mismatch (SRM) in Checkout test",
    "12.5%",
    "variant",
  ])
    expect(html).toContain(value);
  expect(html).not.toMatch(/Preview data|Studio collection|gateway-user/);
});
it("distinguishes zero lift from unavailable AOV or missing survey denominator", async () => {
  fetchMock.mockResolvedValue(
    Response.json({
      ...report,
      surveyImpressions: 0,
      surveyResponseRate: null,
      experiments: [{ ...experiment, liftPp: 0, aovLiftCents: null }],
    }),
  );
  const html = render(await Dashboard());
  expect(html).toContain("0.0 pp");
  expect(html.match(/>—</g)).toHaveLength(2);
});
it("renders live survey totals, shares, window days, and per-option clarification counts", async () => {
  fetchMock.mockResolvedValue(Response.json(surveys));
  const html = render(await Surveys());
  for (const value of [
    "Where did you find us?",
    "Last 30 days",
    "Impressions</dt><dd>40",
    "Responses</dt><dd>9",
    "22.5%",
    "2-step clarifications</dt><dd>4",
    "Radio",
    "33.3%",
    "2 clarifications",
    '<meter aria-label="Radio"',
  ])
    expect(html).toContain(value);
  expect(html).not.toMatch(/Preview data|Metafield target/);
  expect(render(<SurveyPanels summary={surveys.surveys[0]!} days={14} />)).toContain(
    "Last 14 days",
  );
});
it.each([Dashboard, Surveys])(
  "shows a connection error for configured outages, missing auth, and malformed reports",
  async (Page) => {
    fetchMock
      .mockRejectedValueOnce(new Error(token))
      .mockResolvedValueOnce(Response.json({ tenantId, days: 30 }))
      .mockResolvedValueOnce(Response.json({ error: "forbidden" }, { status: 403 }));
    for (let i = 0; i < 3; i++) {
      const html = render(await Page());
      expect(html).toContain('role="alert"');
      expect(html).not.toMatch(/Preview data|Studio collection|Metafield target|gateway-user/);
    }
    headerMock.mockResolvedValueOnce(new Headers());
    const unauthHtml = render(await Page());
    expect(unauthHtml).toContain('role="alert"');
  },
);
it("uses preview only without the API URL", async () => {
  vi.stubEnv("CONVERT_API_URL", undefined);
  for (const Page of [Dashboard, Surveys]) expect(render(await Page())).toContain("Preview data");
  const result = await overview(request());
  expect(result.status).toBe(503);
  expect(await result.json()).toEqual({ error: "api_unconfigured" });
  expect(fetchMock).not.toHaveBeenCalled();
});
it.each([
  [overview, "analytics/overview", { ...report, days: 7 }],
  [summary, "surveys/summary", { ...surveys, days: 7 }],
] as const)(
  "forwards only gateway bearer auth and approved parameters while stripping extra fields",
  async (get, path, payload) => {
    fetchMock.mockResolvedValue(Response.json({ ...payload, extraUntrusted: "strip-me" }));
    const response = await get(request("?days=7&url=https://wrong.invalid"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(payload);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(fetchMock).toHaveBeenCalledWith(
      base + "/v1/" + path + "?tenantId=" + tenantId + "&days=7",
      expect.objectContaining({
        method: "GET",
        redirect: "error",
        cache: "no-store",
        headers: { authorization: "Bearer " + token, accept: "application/json" },
      }),
    );
  },
);
it.each([
  "http://example.org",
  "https://localhost",
  "https://100.64.0.1",
  "https://[::ffff:127.0.0.1]",
  "https://[::127.0.0.1]",
  "https://[64:ff9b::169.254.169.254]",
  "https://169.254.169.254",
  "https://user@example.org",
  "https://example.org/?override",
])("rejects unsafe base %s", async (url) => {
  vi.stubEnv("CONVERT_API_URL", url);
  expect((await summary(request())).status).toBe(503);
  expect(render(await Dashboard())).toContain('role="alert"');
  expect(fetchMock).not.toHaveBeenCalled();
});
it("rejects unauthenticated callers, invalid scope, cross-origin, or invalid window before fetching", async () => {
  expect((await overview(request("", null))).status).toBe(401);
  expect((await summary(request("", null))).status).toBe(401);
  expect((await overview(request("?tenantId=another"))).status).toBe(403);
  expect((await summary(request("", authed({ origin: "https://wrong.invalid" })))).status).toBe(
    403,
  );
  expect((await summary(request("?days=366"))).status).toBe(400);
  expect(fetchMock).not.toHaveBeenCalled();
});
it("maps upstream errors to safe fixed codes and rejects malformed or mismatched reports", async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json({ error: "secret details " + token }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ error: token }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ ...report, tenantId: "different" }))
    .mockResolvedValueOnce(Response.json({ tenantId, days: 30 }));
  const forbidden = await overview(request());
  expect(forbidden.status).toBe(403);
  expect(await forbidden.json()).toEqual({ error: "forbidden" });
  for (let i = 0; i < 3; i++) {
    const error = await overview(request());
    expect(error.status).toBe(502);
    expect(await error.text()).not.toContain(token);
  }
});
it("shows the selected treatment action only when ready and summarizes NPS", async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({
      ...report,
      experiments: [
        { ...experiment, srmWarning: false, guardrailsPassed: true, guardrailReasons: [] },
      ],
    }),
  );
  expect(render(await Dashboard())).toContain("Promote winner variant for pair");
  fetchMock.mockResolvedValueOnce(
    Response.json({
      ...surveys,
      surveys: [
        {
          ...surveys.surveys[0],
          questionType: "nps",
          options: [],
          nps: { score: 33, promoters: 5, passives: 2, detractors: 2 },
        },
      ],
    }),
  );
  const html = render(await Surveys());
  for (const text of ["NPS Score +33", "Promoters", "Passives", "Detractors"])
    expect(html).toContain(text);
});

it("pins the tenant and disallows browser overrides, oversized and cross-origin promotions", async () => {
  const { POST } = await import("../src/app/api/experiments/promote-winner/route");
  const draft = { experimentKey: "pair", winnerVariantKey: "variant" };
  const send = (extra: object = {}, headers: Record<string, string> = {}) =>
    POST(
      new Request("https://admin.example.org/api/experiments/promote-winner", {
        method: "POST",
        headers: authed({ "content-type": "application/json", ...headers }),
        body: JSON.stringify({ ...draft, ...extra }),
      }),
    );
  expect((await send({ force: true })).status).toBe(400);
  expect((await send({ tenantId })).status).toBe(400);
  expect((await send({}, { authorization: "" })).status).toBe(401);
  expect((await send({}, { origin: "https://wrong.invalid" })).status).toBe(403);
  expect((await send({}, { "content-length": "1048577" })).status).toBe(413);
  expect((await send({}, { "content-type": "text/plain" })).status).toBe(415);
  expect(fetchMock).not.toHaveBeenCalled();
  fetchMock.mockResolvedValueOnce(Response.json({ ...draft, status: "concluded", extra: token }));
  expect(await (await send()).json()).toEqual({ ...draft, status: "concluded" });
  expect(fetchMock).toHaveBeenCalledWith(
    base + "/v1/experiments/promote-winner",
    expect.objectContaining({
      method: "POST",
      redirect: "error",
      body: JSON.stringify({ tenantId, ...draft }),
    }),
  );
});

it("binds a promotion to the reviewed tenant and config version", async () => {
  const { POST } = await import("../src/app/api/experiments/promote-winner/route");
  const draft = { experimentKey: "pair", winnerVariantKey: "variant" };
  const expected = { expectedVersion: 7, expectedDigest: "a".repeat(64) };
  const send = (extra: object) =>
    POST(
      new Request("https://admin.example.org/api/experiments/promote-winner", {
        method: "POST",
        headers: authed({ "content-type": "application/json" }),
        body: JSON.stringify({ ...draft, ...extra }),
      }),
    );
  const mismatch = await send({
    ...expected,
    expectedTenantId: "2addbd77-1599-4bd3-953b-24a2e136b819",
  });
  expect(mismatch.status).toBe(409);
  expect(await mismatch.json()).toEqual({ error: "tenant_mismatch" });
  for (const invalid of [
    { tenantId, expectedTenantId: tenantId },
    { expectedTenantId: "store" },
    { expectedTenantId: null },
    { expectedVersion: -1 },
    { expectedVersion: "7" },
    { expectedDigest: "A".repeat(64) },
  ])
    expect((await send(invalid)).status, JSON.stringify(invalid)).toBe(400);
  expect(fetchMock).not.toHaveBeenCalled();

  fetchMock.mockResolvedValueOnce(Response.json({ ...draft, status: "concluded" }));
  expect((await send({ ...expected, expectedTenantId: tenantId.toUpperCase() })).status).toBe(200);
  expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({
    tenantId,
    ...draft,
    ...expected,
  });
});

it("passes valid config preconditions through the overview and rejects malformed ones", async () => {
  const config = {
    configVersion: 7,
    configDigest: "a".repeat(64),
    shopDomain: "live-merchant.myshopify.com",
  };
  fetchMock.mockResolvedValueOnce(Response.json({ ...report, ...config }));
  expect(await (await overview(request())).json()).toEqual({ ...report, ...config });
  for (const bad of [{ configVersion: -1 }, { configDigest: "short" }, { shopDomain: "" }]) {
    fetchMock.mockResolvedValueOnce(Response.json({ ...report, ...config, ...bad }));
    expect((await overview(request())).status, JSON.stringify(bad)).toBe(502);
  }
});

it("renders live tenant blocks, rulesets, and landing pages from GET /v1/config/export and fails closed on errors", async () => {
  const liveProfile = {
    schemaVersion: "1.0.0" as const,
    host: {
      adapter: "shopify" as const,
      deployment: "shopify" as const,
      apiVersion: "2026-10",
      shopDomain: "live-merchant.myshopify.com",
      scopes: ["read_products"],
    },
    rulesets: [
      {
        id: "rs_live_upsell",
        name: "Live Upsell Rule",
        version: 1,
        enabled: true,
        rules: [
          {
            id: "r_live_min",
            priority: 1,
            match: "all" as const,
            conditions: [{ type: "cart_subtotal" as const, minCents: 2000 }],
            action: { type: "static_variants" as const, variantIds: ["live-variant-99"] },
          },
        ],
      },
    ],
    blocks: [
      {
        key: "blk_live_upsell",
        surface: "thank_you" as const,
        slot: "thank_you_after_details",
        blockType: "upsell_offer" as const,
        displayOrder: 1,
        enabled: true,
        heading: "Live Thank-You Upsell",
        ctaLabel: "Add now",
        maxItems: 2,
        rulesetKey: "rs_live_upsell",
      },
      {
        key: "blk_live_bar",
        surface: "cart" as const,
        slot: "cart_drawer_top",
        blockType: "smart_cart_progress_bar" as const,
        displayOrder: 1,
        enabled: true,
        currencyCode: "USD",
        tiers: [
          {
            thresholdCents: 5000,
            rewardType: "free_shipping" as const,
            label: "Free shipping",
            completedLabel: "Unlocked",
          },
        ],
      },
    ],
    surveys: [],
    experiments: [],
    landingPages: [
      {
        key: "lp_live_campaign",
        slug: "live-campaign",
        title: "Live Holiday Landing",
        cmsDocumentRef: "cms://documents/live-holiday",
        enabled: true,
        offerBindings: [{ slotKey: "hero", variantId: "live-variant-99" }],
        targeting: { countries: ["US"] },
      },
    ],
  };
  const liveExport = {
    tenantId,
    version: 4,
    digest: computeProfileDigest(liveProfile),
    profile: liveProfile,
  };
  vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", "https://export.example.org/v1/config/export");
  fetchMock.mockImplementation(async () => Response.json(liveExport));

  const blocksHtml = render(await Blocks());
  expect(blocksHtml).toContain("Live Thank-You Upsell");
  expect(blocksHtml).toContain("1 tier");
  expect(blocksHtml).toContain("Version 4");
  expect(blocksHtml).not.toMatch(/Preview data|Stoneware mug|after_items/);

  const rulesetsHtml = render(await Rulesets());
  expect(rulesetsHtml).toContain("Live Upsell Rule");
  expect(rulesetsHtml).toContain("live-variant-99");
  expect(rulesetsHtml).toContain("Version 4");
  expect(rulesetsHtml).not.toMatch(/Preview data|Tableware pairings|linen-towel/);

  const landingHtml = render(await Landing());
  expect(landingHtml).toContain("Live Holiday Landing");
  expect(landingHtml).toContain("live-merchant.myshopify.com/live-campaign");
  expect(landingHtml).toContain("Version 4");
  expect(landingHtml).not.toMatch(/Preview data|studio\/tableware|The studio collection/);

  const promosHtml = render(await Promos());
  expect(promosHtml).toContain("Version 4");
  expect(promosHtml).toContain("No promos configured");
  expect(promosHtml).not.toMatch(/Preview data|studio-weekend-shipping/);

  // Read-only live export loads live profile with applyEnabled=false when CONVERT_CONFIG_APPLY_URL is unset.
  const baseline = await loadConfigBaseline("Bearer " + token);
  expect(baseline).toMatchObject({ source: "live", version: 4, applyEnabled: false });

  // Fail closed when configured but unauthenticated or upstream fails.
  headerMock.mockResolvedValueOnce(new Headers());
  expect(render(await Blocks())).toContain('role="alert"');
  fetchMock.mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 503 }));
  const errHtml = render(await Rulesets());
  expect(errHtml).toContain('role="alert"');
  expect(errHtml).not.toMatch(/Stoneware mug|Tableware pairings|Preview data/);

  // Also ensure tenant mismatch in export payload fails closed.
  fetchMock.mockResolvedValueOnce(Response.json({ ...liveExport, tenantId: "different-tenant" }));
  expect(render(await Landing())).toContain('role="alert"');
});

it("shows Live workspace in the top bar across configured routes and keeps variant keys single-line on desktop", async () => {
  for (const route of [
    "/",
    "/rulesets",
    "/blocks",
    "/promos",
    "/surveys",
    "/landing-pages",
    "/config",
  ]) {
    pathnameMock.mockReturnValue(route);
    const liveHtml = render(
      <Shell reportingConfigured workspaceConfigured>
        <div />
      </Shell>,
    );
    expect(liveHtml, route).toContain("Live workspace");
    if (route === "/promos") expect(liveHtml).toContain('href="/promos"');
    expect(liveHtml, route).not.toContain("Sample workspace");

    const previewHtml = render(
      <Shell reportingConfigured={false} workspaceConfigured={false}>
        <div />
      </Shell>,
    );
    expect(previewHtml, route).toContain("Sample workspace");
  }

  fetchMock.mockResolvedValueOnce(
    Response.json({
      ...report,
      experiments: [
        {
          ...experiment,
          controlVariantKey: "library_copy",
          treatmentVariantKey: "adventure_copy",
        },
      ],
    }),
  );
  const overviewHtml = render(await Dashboard());
  expect(overviewHtml).toContain('class="variant-cell"');
  expect(overviewHtml).toContain('<code class="variant-key">adventure_copy</code>');
  expect(overviewHtml).toContain('<code class="variant-key">library_copy</code>');
});

it("keeps sample fallback when no live API or config export URL is configured", async () => {
  vi.stubEnv("CONVERT_API_URL", undefined);
  vi.stubEnv("CONVERT_CONFIG_APPLY_URL", undefined);
  vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", undefined);
  expect(sample.blocks.length).toBeGreaterThan(0);
  for (const Page of [Blocks, Rulesets, Landing, Promos]) {
    expect(render(await Page())).toContain("Preview data");
  }
});

it("keeps placement, countdown and experiment states separate on a live export", async () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  vi.spyOn(Date, "now").mockReturnValue(now);
  const profile = {
    ...sample,
    experiments: sample.experiments.map((item) => ({ ...item, status: "paused" as const })),
    promoPlacements: [
      ...[now + 1, now, now - 1000, undefined].map((startedAtMs, i) => ({
        kind: "promo_bar" as const,
        key: `shipping-${i}`,
        enabled: true,
        messages: ["Shipping offer"],
        countdown: { mode: "evergreen" as const, durationSeconds: 1, startedAtMs },
      })),
      {
        kind: "promo_overlay" as const,
        key: "collection-reminder",
        enabled: true,
        heading: "Collection reminder",
        triggers: [{ type: "exit_intent" as const }],
        experimentKey: "studio-edit",
        leadCapture: {
          channels: ["email" as const],
          consentRequired: true as const,
          consentText: "Send collection updates",
          campaignsWebhookSlotRef: "slot:synthetic",
        },
      },
    ],
  };
  fetchMock.mockResolvedValueOnce(
    Response.json({ tenantId, version: 8, digest: computeProfileDigest(profile), profile }),
  );
  const html = render(await Promos());
  expect(html).toContain("Version 8");
  expect(html).not.toMatch(/Preview data|slot:synthetic|Send collection updates|gateway-user/);
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  expect(text).toContain("Overlay Enabled collection-reminder");
  expect(text).toContain("Triggers · Exit intent Experiment · studio-edit · paused");
  expect(text.match(/Experiment · /g)).toHaveLength(1);
  for (const [i, state] of ["Scheduled", "Active", "Ended", "start time unavailable"].entries()) {
    expect(text).toContain(`shipping-${i} Messages · 1 Countdown · Evergreen, 1 s (${state})`);
  }
});

it("never substitutes preview promos for an unavailable live workspace", async () => {
  headerMock.mockResolvedValueOnce(new Headers());
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
  for (const page of [await Promos(), await Promos()]) {
    const html = render(page);
    expect(html).toContain('role="alert"');
    expect(html).not.toMatch(/Preview data|studio-weekend-shipping|No promos configured/);
  }
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("shows each cart value trigger bound in cents, including zero", async () => {
  const profile = {
    ...sample,
    promoPlacements: [
      {
        kind: "promo_overlay" as const,
        key: "cart-reminder",
        enabled: true,
        heading: "Cart reminder",
        triggers: [
          { type: "cart_value" as const, minCents: 0 },
          { type: "cart_value" as const, maxCents: 0 },
          { type: "cart_value" as const, minCents: 1, maxCents: 750 },
        ],
      },
    ],
  };
  fetchMock.mockResolvedValueOnce(
    Response.json({ tenantId, version: 9, digest: computeProfileDigest(profile), profile }),
  );
  const html = render(await Promos());
  expect(html).toContain(
    "Cart value at least 0 cents, Cart value at most 0 cents, Cart value at least 1 cent and at most 750 cents",
  );
});

describe("multi-store Console OIDC", () => {
  const ISSUER = "http://127.0.0.1:4010";
  const AUDIENCE = "https://convert.example.org";
  const CLIENT_ID = "archway-convert";
  const STORE_A = "11111111-1111-4111-8111-abcdef123456";
  const STORE_B = "22222222-2222-4222-8222-abcdef654321";
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwks = {
    keys: [{ ...publicKey.export({ format: "jwk" }), kid: "console-1", alg: "RS256", use: "sig" }],
  };
  const upstream = vi.fn<(url: string) => Response>();
  const pages = { Dashboard, Surveys, Blocks, Promos, Rulesets, Landing };

  async function signIn(store: Record<string, string> = {}) {
    const issued = Math.floor(Date.now() / 1000);
    const jwt = await new SignJWT({
      iss: ISSUER,
      aud: [AUDIENCE, `${ISSUER}/api/auth/oauth2/userinfo`],
      azp: CLIENT_ID,
      client_id: CLIENT_ID,
      sub: "Zq3vT8mLx0RkP5sWn7YcB2hJd9GfA4Ue",
      jti: "Wb7nK2tXs9QeR4yVm1LpC6gHj3DfZ8Ua",
      sid: "Hc6yN1bVt4QwE8rKz2MxS7pLj5DgF0Ua",
      scope: "openid offline_access",
      iat: issued,
      exp: issued + 900,
      actor_kind: "person",
      org_id: "org-1",
      org_role: "owner",
      ...store,
    })
      .setProtectedHeader({ alg: "RS256", typ: "at+jwt", kid: "console-1" })
      .sign(privateKey);
    headerMock.mockResolvedValue(new Headers({ authorization: `Bearer ${jwt}` }));
  }

  async function expectSelectStoreOnEveryPage() {
    for (const [name, Page] of Object.entries(pages)) {
      const html = render(await Page());
      expect(html, name).toContain('role="alert"');
      expect(html, name).toContain("Select a store in Archway Console to load this workspace.");
      expect(html, name).not.toMatch(/reporting API|Preview data/);
    }
  }

  beforeEach(() => {
    resetConsoleOidcKeyCache();
    for (const [key, value] of Object.entries({
      CONSOLE_OIDC_ENABLED: "true",
      CONSOLE_OIDC_ISSUER: ISSUER,
      CONSOLE_OIDC_AUDIENCE: AUDIENCE,
      CONSOLE_OIDC_CLIENT_ID: CLIENT_ID,
      CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
        { orgId: "org-1", storeId: STORE_A, tenantId },
        { orgId: "org-1", storeId: STORE_B, tenantId: "7d1a3b1e-4c53-4b0a-9d0e-0b1f7a0c9a11" },
      ]),
    }))
      vi.stubEnv(key, value);
    upstream.mockReset();
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      return url === `${ISSUER}/.well-known/jwks.json` ? Response.json(jwks) : upstream(url);
    });
  });

  it("asks for a store on all six pages when the token omits store_id", async () => {
    await signIn();
    await expectSelectStoreOnEveryPage();
    expect(upstream).not.toHaveBeenCalled();
  });

  it("asks for a store on all six pages when the API requires a selection", async () => {
    await signIn({ store_id: STORE_A, store_role: "owner" });
    upstream.mockImplementation(() =>
      Response.json({ error: "store_selection_required" }, { status: 403 }),
    );
    await expectSelectStoreOnEveryPage();
    expect(upstream).toHaveBeenCalledTimes(6);
  });

  it.each(["owner", "admin"])("renders live reports for store_role %s", async (store_role) => {
    await signIn({ store_id: STORE_A, store_role });
    upstream.mockImplementation(() => Response.json(report));
    expect(render(await Dashboard())).toContain("Checkout test");
  });

  it.each(["viewer", "member"])(
    "keeps the default alert for the refused store_role %s",
    async (store_role) => {
      await signIn({ store_id: STORE_A, store_role });
      for (const [name, Page] of Object.entries(pages)) {
        const html = render(await Page());
        expect(html, name).toContain(
          "Couldn’t connect to the reporting API. Check the connection and refresh this page.",
        );
        expect(html, name).not.toContain("Select a store");
      }
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it.each(["/", "/surveys"])(
    "marks %s live in the layout without CONVERT_API_URL",
    async (path) => {
      pathnameMock.mockReturnValue(path);
      vi.stubEnv("CONVERT_API_URL", undefined);
      expect(render(await Layout({ children: null }))).toContain("Live workspace");
      vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
      expect(render(await Layout({ children: null }))).toContain("Sample workspace");
    },
  );
});
