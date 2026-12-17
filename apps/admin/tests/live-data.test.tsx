import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup as render } from "react-dom/server";

const headerMock = vi.hoisted(() => vi.fn<() => Promise<Headers>>());
vi.mock("next/headers", () => ({ headers: headerMock }));

import Dashboard from "../src/app/page";
import Surveys from "../src/app/surveys/page";
import { SurveyPanels } from "../src/app/surveys/survey-panels";
import { GET as overview } from "../src/app/api/analytics/overview/route";
import { GET as summary } from "../src/app/api/surveys/summary/route";
import type { LiveOverviewResponse, LiveSurveysSummaryResponse } from "../src/live-data";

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
  vi.stubEnv("CONVERT_TENANT_ID", tenantId);
  vi.stubGlobal("fetch", fetchMock);
  headerMock.mockResolvedValue(new Headers({ authorization: "Bearer " + token }));
});
afterEach(() => {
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
        headers: authed(headers),
        body: JSON.stringify({ ...draft, ...extra }),
      }),
    );
  expect((await send({ force: true })).status).toBe(400);
  expect((await send({ tenantId })).status).toBe(400);
  expect((await send({}, { authorization: "" })).status).toBe(401);
  expect((await send({}, { origin: "https://wrong.invalid" })).status).toBe(403);
  expect((await send({}, { "content-length": "1048577" })).status).toBe(413);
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
