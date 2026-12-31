import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup as render } from "react-dom/server";

const headerMock = vi.hoisted(() => vi.fn<() => Promise<Headers>>());
vi.mock("next/headers", () => ({ headers: headerMock }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/",
}));

import { computeProfileDigest } from "@archwayai/convert-config";
import Overview from "../src/app/page";
import Surveys from "../src/app/surveys/page";
import Config from "../src/app/config/page";
import Blocks from "../src/app/blocks/page";
import Rulesets from "../src/app/rulesets/page";
import Landing from "../src/app/landing-pages/page";
import { sample } from "../src/sample";

const tenantId = "2addbd77-1599-4bd3-953b-24a2e136b818";
const token = "gateway-user-credential";
const apiBase = "https://reports.example.org/service";
const exportUrl = "https://export.example.org/v1/config/export";
const fetchMock = vi.fn<typeof fetch>();

const profile = {
  schemaVersion: "1.0.0" as const,
  host: {
    adapter: "shopify" as const,
    deployment: "shopify" as const,
    apiVersion: "2026-10",
    shopDomain: "smoke-merchant.myshopify.com",
    scopes: ["read_products"],
  },
  rulesets: [
    {
      id: "rs_smoke",
      name: "Smoke Ruleset",
      version: 1,
      enabled: true,
      rules: [
        {
          id: "r_smoke",
          priority: 1,
          match: "all" as const,
          conditions: [{ type: "cart_subtotal" as const, minCents: 1000 }],
          action: { type: "static_variants" as const, variantIds: ["smoke-variant-1"] },
        },
      ],
    },
  ],
  blocks: [
    {
      key: "blk_smoke",
      currencyCode: "USD",
      surface: "thank_you" as const,
      slot: "thank_you_after_details",
      blockType: "upsell_offer" as const,
      displayOrder: 1,
      enabled: true,
      heading: "Smoke Thank-You Upsell",
      ctaLabel: "Add now",
      maxItems: 1,
      rulesetKey: "rs_smoke",
    },
  ],
  surveys: [],
  experiments: [],
  landingPages: [
    {
      key: "lp_smoke",
      slug: "smoke-landing",
      title: "Smoke Landing Page",
      cmsDocumentRef: "cms://documents/smoke",
      enabled: true,
      offerBindings: [{ slotKey: "hero", variantId: "smoke-variant-1" }],
      targeting: { countries: ["US"] },
    },
  ],
};
const configExport = {
  tenantId,
  version: 7,
  digest: computeProfileDigest(profile),
  profile,
};
const overviewReport = {
  tenantId,
  days: 30,
  currencyCode: "USD",
  activeExperimentsCount: 3,
  incrementalRevenueCents: 12345,
  surveyImpressions: 10,
  surveyResponses: 5,
  surveyResponseRate: 0.5,
  experiments: [],
};
const surveySummary = {
  tenantId,
  days: 30,
  surveys: [
    {
      questionType: "single_choice",
      medianSubmitDeltaMs: null,
      surveyKey: "smoke_survey",
      prompt: "Smoke survey prompt?",
      slot: "top",
      enabled: true,
      impressions: 10,
      responses: 5,
      responseRatePct: 50,
      clarificationsCount: 0,
      options: [
        {
          attributedRevenueCents: 0,
          key: "a",
          label: "Smoke option",
          count: 5,
          sharePct: 100,
          clarificationsCount: 0,
        },
      ],
    },
  ],
};

const PREVIEW = /Sample data|Tableware pairings|Studio collection|Sample workspace/;
const pages = [
  ["Overview", Overview],
  ["Surveys", Surveys],
  ["Blocks", Blocks],
  ["Rulesets", () => Rulesets({ searchParams: Promise.resolve({ check: "1" }) })],
  ["Landing Pages", Landing],
] as const;

function route(url: string): Response {
  if (url.startsWith(exportUrl)) return Response.json(configExport);
  if (url.includes("/v1/analytics/overview")) return Response.json(overviewReport);
  if (url.includes("/v1/surveys/summary")) return Response.json(surveySummary);
  return Response.json({ error: "unexpected" }, { status: 404 });
}

beforeEach(() => {
  vi.stubEnv("CONVERT_API_URL", apiBase + "/");
  vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", exportUrl);
  vi.stubEnv("CONVERT_CONFIG_APPLY_URL", undefined);
  vi.stubEnv("CONVERT_TENANT_ID", tenantId);
  vi.stubGlobal("fetch", fetchMock);
  headerMock.mockResolvedValue(new Headers({ authorization: "Bearer " + token }));
  fetchMock.mockImplementation(async (input) => route(String(input)));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  headerMock.mockReset();
});

it("renders live data on every configured page with no preview content", async () => {
  const expected = {
    Overview: [">3<", "$123.45"],
    Surveys: ["Smoke survey prompt?", "Open answers for Smoke survey prompt?"],
    Blocks: ["Smoke Thank-You Upsell", "New block"],
    Rulesets: [
      "Smoke Ruleset",
      "smoke-variant-1",
      "Check an offer",
      "Run live check",
      "Smoke Thank-You Upsell",
    ],
    "Landing Pages": ["Smoke Landing Page", "/smoke-landing"],
  } as const;
  for (const [name, Page] of pages) {
    const html = render(await Page());
    for (const text of expected[name]) expect(html, `${name}: ${text}`).toContain(text);
    expect(html, name).not.toMatch(PREVIEW);
    expect(html, name).not.toContain('role="alert"');
  }
  expect(
    render(await Surveys({ searchParams: Promise.resolve({ report: "smoke_survey" }) })),
  ).toContain("Smoke option");
  const config = render(await Config({}));
  expect(config).toContain("Version 7 is live");
  expect(config).toContain("<p>Publishing is turned off in this environment.</p>");
  expect(config).not.toContain("Connect a live store to publish changes.");
  expect(config).toContain("Smoke Ruleset");
  expect(config).not.toMatch(/sample store settings|Tableware pairings/);
  // Every call carried only the gateway credential and went to the configured hosts.
  for (const [url, init] of fetchMock.mock.calls) {
    expect(String(url).startsWith(exportUrl) || String(url).startsWith(apiBase)).toBe(true);
    expect(((init?.headers ?? {}) as Record<string, string>).authorization).toBe("Bearer " + token);
  }
});

it("fails visibly, never falling back to the sample, when configured upstreams are down", async () => {
  fetchMock.mockImplementation(async () => Response.json({ error: "down" }, { status: 503 }));
  for (const [name, Page] of pages) {
    const html = render(await Page());
    expect(html, name).toContain('role="alert"');
    expect(html, name).not.toMatch(PREVIEW);
  }
  const config = render(await Config({}));
  for (const view of ["review", "transfer", "source"]) {
    const failed = render(await Config({ searchParams: Promise.resolve({ view }) }));
    expect(failed).toContain('<a href="">Try again</a>');
  }
  expect(config).not.toMatch(/sample profile|Source JSON|Tableware pairings/);
  expect(config).not.toContain("Review version");
  expect(sample.rulesets.length).toBeGreaterThan(0);
});

it("fails visibly on every configured page when the caller has no gateway credential", async () => {
  for (const [name, Page] of pages) {
    headerMock.mockResolvedValueOnce(new Headers());
    const html = render(await Page());
    expect(html, name).toContain('role="alert"');
    expect(html, name).not.toMatch(PREVIEW);
  }
  headerMock.mockResolvedValueOnce(new Headers());
  expect(render(await Config({}))).toContain("Sign in through Archway Console");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("fails closed on every configured SSR page when dual credentials are presented", async () => {
  const dualHeaders = new Headers({
    authorization: "Bearer " + token,
    "x-archway-signature": "deadbeef",
  });
  for (const [name, Page] of pages) {
    headerMock.mockResolvedValueOnce(dualHeaders);
    const html = render(await Page());
    expect(html, name).toContain('role="alert"');
    expect(html, name).not.toMatch(PREVIEW);
  }
  headerMock.mockResolvedValueOnce(dualHeaders);
  const configHtml = render(await Config({}));
  expect(configHtml).toContain("The live profile is unavailable for this session.");
  expect(configHtml).not.toMatch(PREVIEW);
  expect(fetchMock).not.toHaveBeenCalled();
});
