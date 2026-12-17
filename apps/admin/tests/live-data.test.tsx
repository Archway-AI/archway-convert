import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup as render } from "react-dom/server";
import Dashboard from "../src/app/page";
import Surveys from "../src/app/surveys/page";
import { GET as overview } from "../src/app/api/analytics/overview/route";
import { GET as summary } from "../src/app/api/surveys/summary/route";
import type { LiveOverviewResponse, LiveSurveysSummaryResponse } from "../src/live-data";

const tenantId = "2addbd77-1599-4bd3-953b-24a2e136b818";
const token = "server-only-credential";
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
      surveyKey: "first",
      prompt: "Where did you find us?",
      slot: "top",
      enabled: true,
      impressions: 40,
      responses: 9,
      responseRatePct: 22.5,
      clarificationsCount: 4,
      options: [
        { key: "radio", label: "Radio", count: 3, sharePct: 100 / 3, clarificationsCount: 2 },
      ],
    },
  ],
};
const request = (query = "", headers?: Record<string, string>) =>
  new Request("https://admin.example.org/api" + query, { ...(headers && { headers }) });
beforeEach(() => {
  vi.stubEnv("CONVERT_API_URL", base + "/");
  vi.stubEnv("CONVERT_TENANT_ID", tenantId);
  vi.stubEnv("CONVERT_API_ADMIN_TOKEN", token);
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});
it("renders observed lift, currency, rates and traffic warnings", async () => {
  fetchMock.mockResolvedValue(Response.json(report));
  const html = render(await Dashboard());
  for (const value of [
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
  expect(html).not.toMatch(/Preview data|Studio collection|server-only/);
});
it("distinguishes zero lift from unavailable AOV or missing survey denominator", async () => {
  fetchMock.mockResolvedValue(
    Response.json({
      ...report,
      surveyImpressions: 0,
      surveyResponseRate: 0,
      experiments: [{ ...experiment, liftPp: 0, aovLiftCents: null }],
    }),
  );
  const html = render(await Dashboard());
  expect(html).toContain("0.0 pp");
  expect(html.match(/>—</g)).toHaveLength(2);
});
it("renders live survey totals, shares and per-option clarification counts", async () => {
  fetchMock.mockResolvedValue(Response.json(surveys));
  const html = render(await Surveys());
  for (const value of [
    "Where did you find us?",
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
});
it.each([Dashboard, Surveys])(
  "shows a connection error for configured outages and malformed reports",
  async (Page) => {
    fetchMock
      .mockRejectedValueOnce(new Error(token))
      .mockResolvedValueOnce(Response.json({ tenantId, days: 30 }))
      .mockResolvedValueOnce(Response.json({ error: "forbidden" }, { status: 403 }));
    for (let i = 0; i < 3; i++) {
      const html = render(await Page());
      expect(html).toContain('role="alert"');
      expect(html).not.toMatch(/Preview data|Studio collection|Metafield target|server-only/);
    }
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
  [overview, "analytics/overview"],
  [summary, "surveys/summary"],
] as const)("forwards only server credentials and approved parameters", async (get, path) => {
  const body = { tenantId, days: 7 };
  fetchMock.mockResolvedValue(Response.json(body));
  const response = await get(
    request("?days=7&url=https://wrong.invalid", { authorization: "Bearer incoming" }),
  );
  expect(await response.json()).toEqual(body);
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
});
it.each([
  "http://example.org",
  "https://localhost",
  "https://[::ffff:127.0.0.1]",
  "https://169.254.169.254",
  "https://user@example.org",
  "https://example.org/?override",
])("rejects unsafe base %s", async (url) => {
  vi.stubEnv("CONVERT_API_URL", url);
  expect((await summary(request())).status).toBe(503);
  expect(render(await Dashboard())).toContain('role="alert"');
  expect(fetchMock).not.toHaveBeenCalled();
});
it("rejects invalid scope, origin, window or absent credentials before fetching", async () => {
  expect((await overview(request("?tenantId=another"))).status).toBe(403);
  expect((await summary(request("", { origin: "https://wrong.invalid" }))).status).toBe(403);
  expect((await summary(request("?days=366"))).status).toBe(400);
  vi.stubEnv("CONVERT_API_ADMIN_TOKEN", undefined);
  expect((await overview(request())).status).toBe(503);
  expect(render(await Surveys())).toContain('role="alert"');
  expect(fetchMock).not.toHaveBeenCalled();
});
it("preserves API errors and suppresses echoed credentials and mismatched reports", async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json({ error: "forbidden" }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ error: token }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ ...report, tenantId: "different" }));
  const response = await overview(request());
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: "forbidden" });
  for (let i = 0; i < 2; i++) {
    const error = await overview(request());
    expect(error.status).toBe(502);
    expect(await error.text()).not.toContain(token);
  }
});
