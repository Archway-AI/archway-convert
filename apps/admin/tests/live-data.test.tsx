import { generateKeyPairSync } from "node:crypto";
import type { ReactNode } from "react";
import { SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { builtinEnvironments } from "vitest/runtime";
import { renderToStaticMarkup as render } from "react-dom/server";

const headerMock = vi.hoisted(() => vi.fn<() => Promise<Headers>>());
const pathnameMock = vi.hoisted(() => vi.fn<() => string>(() => "/"));
vi.mock("next/headers", () => ({ headers: headerMock }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error("Redirect to " + path);
  },
  usePathname: pathnameMock,
  useRouter: () => ({ push() {}, replace() {}, refresh() {} }),
}));

import { computeProfileDigest } from "@archwayai/convert-config";
import { resetConsoleOidcKeyCache } from "../src/auth";
import Layout from "../src/app/layout";
import { EMBED_QUERY_HEADER, SHOPIFY_QUERY_HEADER } from "../src/embed-header";
import Experiments from "../src/app/experiments/page";
import Experiment from "../src/app/experiments/[key]/page";
import Settings from "../src/app/config/page";
import Dashboard from "../src/app/page";
import { OverviewReport } from "../src/app/overview-report";
import { reportRows } from "../src/app/overview-rows";
import Blocks from "../src/app/blocks/page";
import Rulesets from "../src/app/rulesets/page";
import Landing from "../src/app/landing-pages/page";
import Promos from "../src/app/promos/page";
import Shell from "../src/app/shell";
import Surveys from "../src/app/surveys/page";
import { SurveyPanels } from "../src/app/surveys/survey-panels";
import { GET as consoleFrame } from "../src/app/api/console/frame/route";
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
/** The page once the browser has loaded its workspace, including any draft kept in the tab. */
async function mounted(node: ReactNode, expandRows = false): Promise<string> {
  const browser = await builtinEnvironments["happy-dom"].setup(globalThis, {});
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    const [{ act }, { createRoot }] = await Promise.all([
      import("react"),
      import("react-dom/client"),
    ]);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <Shell reportingConfigured workspaceConfigured>
          {node}
        </Shell>,
      ),
    );
    if (expandRows) {
      for (const button of container.querySelectorAll<HTMLButtonElement>(
        ".aui-table__expand button",
      ))
        await act(async () => button.click());
    }
    const html = container.innerHTML;
    act(() => root.unmount());
    return html;
  } finally {
    await browser.teardown(globalThis);
  }
}
/** A verified configuration in which experiment pair is the sample's checkout test. */
const [samplePair, ...otherTests] = sample.experiments;
const pairProfile = {
  ...sample,
  experiments: [{ ...samplePair!, key: "pair", name: "Saved test" }, ...otherTests],
  blocks: sample.blocks.map((block) =>
    "experimentKey" in block && block.experimentKey === samplePair!.key
      ? { ...block, experimentKey: "pair" }
      : block,
  ),
};
const pairExport = {
  tenantId,
  version: 5,
  digest: computeProfileDigest(pairProfile),
  profile: pairProfile,
};
const exportPair = () => Response.json(pairExport);
const UNVERIFIED = "Load the store configuration to promote a winner.";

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
    "78.2% chance to beat control",
    "Waiting on 1 check<",
    ">7<",
    "+2.5 pts",
    "Traffic mismatch",
    "+€3.25",
    "€345.67",
    "22.5%",
    "Traffic split looks uneven in Checkout test",
    "12.5%",
    "variant",
  ])
    expect(html).toContain(value);
  expect(html).not.toMatch(/Sample data|Studio collection|gateway-user/);
});
it("keeps the reporting window, surveys and experiments together under More", async () => {
  fetchMock.mockResolvedValue(Response.json(report));
  const html = render(await Dashboard());
  const more = html.split("<summary><span>More</span>")[1];
  expect(more).toBeDefined();
  expect(more).toContain("Last 30 days");
  expect(more).toContain("Survey response rate");
  expect(more).toContain('href="/surveys">View surveys');
  expect(more).toContain('href="/experiments">Experiments');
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
  expect(html).toContain("0.0 pts");
  expect(html.match(/>Unavailable</g)).toHaveLength(1);
  expect(plainText(html)).toContain("Survey response rate Not known");
});
it("renders live survey totals, shares, window days, and per-option clarification counts", async () => {
  fetchMock.mockResolvedValue(Response.json(surveys));
  const html = render(await Surveys());
  for (const value of [
    "Where did you find us?",
    "Last 30 days",
    "Shown",
    "Answers",
    "22.5%",
    "Follow-up answers",
    "Radio",
    "33.3%",
    '<meter aria-label="Radio"',
  ])
    expect(html).toContain(value);
  expect(plainText(html)).toMatch(
    /Shown40Answers9Response rate22\.5%Order subtotal-UnavailableFollow-up answers4/,
  );
  expect(plainText(html)).toContain("Follow-up answers2");
  expect(plainText(html)).toContain("Placement: Top");
  expect(html).not.toMatch(/Sample data|Metafield target/);
  const quiet = structuredClone(surveys.surveys[0]!);
  quiet.options[0]!.clarificationsCount = 0;
  expect(plainText(render(<SurveyPanels summary={quiet} />))).toContain(
    "Radio33.3%3Follow-up answers0",
  );
  const noFollowups = plainText(
    render(<SurveyPanels summary={{ ...quiet, impressions: 2418, clarificationsCount: 0 }} />),
  );
  expect(noFollowups).toContain("Radio33.3%3Follow-up answers0");
  expect(noFollowups).toContain("2,418");
  quiet.options[0]!.clarificationsCount = 1;
  expect(plainText(render(<SurveyPanels summary={quiet} />))).toContain("Follow-up answers1");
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
      expect(html).not.toMatch(/Sample data|Studio collection|Metafield target|gateway-user/);
    }
    headerMock.mockResolvedValueOnce(new Headers());
    const unauthHtml = render(await Page());
    expect(unauthHtml).toContain('role="alert"');
  },
);
it("uses preview only without the API URL", async () => {
  vi.stubEnv("CONVERT_API_URL", undefined);
  for (const Page of [Dashboard, Surveys]) expect(render(await Page())).toContain("Sample data");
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
    const caller = request("?days=7&url=https://wrong.invalid");
    const response = await get(caller);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(payload);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(caller.signal);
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
  const promote = "Promote version variant for pair";
  const ready = { srmWarning: false, guardrailsPassed: true, guardrailReasons: [] };
  serveOverview(exportPair, {
    ...report,
    experiments: [{ ...experiment, ...ready }],
  });
  const uncertain = await mounted(await Dashboard());
  expect(uncertain).toContain(promote);
  expect(uncertain).not.toContain("Promote winner");
  serveOverview(exportPair);
  expect(await mounted(await Dashboard())).not.toContain(promote);
  fetchMock.mockResolvedValueOnce(
    Response.json({
      ...surveys,
      surveys: [
        {
          ...surveys.surveys[0],
          questionType: "nps",
          responses: 9000,
          options: [],
          nps: { score: 33, promoters: 5000, passives: 2000, detractors: 2000 },
        },
      ],
    }),
  );
  const html = plainText(render(await Surveys(query({ report: "first" }))));
  expect(html).toMatch(/Promoters\s*5,000\s*Passives\s*2,000\s*Detractors\s*2,000/);
  for (const value of ["Recommendation score", "+33", "9 or 10", "7 or 8", "0 to 6"])
    expect(html).toContain(value);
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

it("refuses configuration calls pinned to another tenant in gateway mode", async () => {
  const other = "7d1a3b1e-4c53-4b0a-9d0e-0b1f7a0c9a11";
  vi.stubEnv("CONVERT_CONFIG_APPLY_URL", base + "/v1/config/apply");
  const { GET: baseline } = await import("../src/app/api/config/baseline/route");
  const { POST: plan } = await import("../src/app/api/config/plan/route");
  const { POST: apply } = await import("../src/app/api/config/apply/route");
  const url = (name: string) => `https://admin.example.org/api/config/${name}?tenantId=${other}`;
  const post = (name: string) =>
    new Request(url(name), {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: "{}",
    });
  for (const response of [
    await baseline(new Request(url("baseline"), { headers: authed() })),
    await plan(post("plan")),
    await apply(post("apply")),
  ]) {
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "tenant_mismatch" });
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

it("passes the verified shop domain through surveys/summary and rejects a malformed one", async () => {
  const withStore = { ...surveys, shopDomain: "live-merchant.myshopify.com" };
  fetchMock.mockResolvedValueOnce(Response.json(withStore));
  expect(await (await summary(request())).json()).toEqual(withStore);
  for (const shopDomain of ["", " ", 7, null]) {
    fetchMock.mockResolvedValueOnce(Response.json({ ...surveys, shopDomain }));
    expect((await summary(request())).status, JSON.stringify(shopDomain)).toBe(502);
  }
});

it("names the verified store in reporting headers without a store picker", async () => {
  const shopDomain = "live-merchant.myshopify.com";
  fetchMock.mockResolvedValueOnce(Response.json({ ...report, shopDomain }));
  const overviewHtml = render(await Dashboard());
  fetchMock.mockResolvedValueOnce(Response.json({ ...surveys, shopDomain }));
  for (const html of [overviewHtml, render(await Surveys())]) {
    expect(html).toContain('<span class="sr-only">Store: </span>' + shopDomain);
    expect(html).not.toMatch(/Sample data|aria-haspopup/);
  }
  fetchMock.mockResolvedValueOnce(Response.json(report));
  expect(render(await Dashboard())).not.toContain("Store: ");
});

it("shows a dash for incremental revenue that could not be counted, and a measured zero as zero", () => {
  const card = (incrementalRevenueCents: number | null) =>
    plainText(
      render(
        <OverviewReport
          shopDomain={undefined}
          report={{ ...report, incrementalRevenueCents }}
          rows={[]}
          activeCount={0}
        />,
      ).split("</dl>")[0]!,
    ).split("Incremental revenue")[1]!;
  expect(card(null)).toBe("-UnavailableNothing to compare yet");
  expect(card(0)).toBe("€0.00Estimate, 30 days");
  expect(card(34567)).toBe("€345.67Estimate, 30 days");
});

it("scopes the checkout KPIs to their experiment", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(report));
  const html = render(await Dashboard());
  const scope = "Checkout test · variant";
  expect(plainText(html)).toContain("+2.5 pts" + scope);
  expect(plainText(html)).toContain("+€3.25" + scope);
  expect(html.match(/kpi-scope/g)).toHaveLength(2);

  fetchMock.mockResolvedValueOnce(Response.json({ ...report, experiments: [] }));
  const idle = render(await Dashboard());
  expect(idle.match(/No checkout test/g)).toHaveLength(2);
});

it("names the variant behind the checkout KPIs when one test has several", async () => {
  const experiments = [
    { ...experiment, treatmentVariantKey: "short-form", liftPp: 1.1, aovLiftCents: null },
    { ...experiment, treatmentVariantKey: "express-pay", liftPp: 4.4, aovLiftCents: 250 },
  ];
  fetchMock.mockResolvedValueOnce(Response.json({ ...report, experiments }));
  const html = render(await Dashboard());
  const scope = "Checkout test · express-pay";
  expect(plainText(html)).toContain("+4.4 pts" + scope);
  expect(plainText(html)).toContain("+€2.50" + scope);
  expect(html).not.toContain('<span class="sep"> · </span>short-form');
});

function experimentCells(row: string) {
  const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]!);
  const lift = cells[3]!;
  const note = /<span class="phone-lift-note">([^<]*)<\/span>/g;
  return {
    wideLift: plainText(lift.replace(note, "")).trim(),
    wideRange: plainText(cells[4]!).trim(),
    notes: [...lift.matchAll(note)].map((m) => m[1]!.trim()),
    compact: plainText(lift.replace(note, " $1 ")).trim(),
  };
}

it("shows placeholders instead of statistics before both variants have traffic", async () => {
  const empty = {
    ...experiment,
    controlExposures: 0,
    treatmentExposures: 0,
    controlRatePct: 0,
    treatmentRatePct: 0,
    liftPp: 0,
    pValue: 1,
    srmWarning: false,
    statusLabel: "Insufficient data",
    bayesianWinProbability: 0.5,
    guardrailReasons: ["missing_exposures"],
    aovLiftCents: null,
  };
  fetchMock.mockResolvedValueOnce(Response.json({ ...report, experiments: [empty] }));
  const html = render(await Dashboard());
  expect(html).toMatch(/data-tone="idle"[^>]*>Awaiting traffic</);
  const row = html.slice(html.indexOf("<tbody"), html.indexOf("</tbody>"));
  expect(plainText(row)).toMatch(/Control .*?-.*Variant .*?-/);
  expect(plainText(row)).toContain("p-value -");
  const cells = experimentCells(row);
  expect(cells.wideLift).toBe("-");
  expect(cells.wideRange).toBe("Waiting for visitors");
  expect(cells.notes).toEqual(["Waiting for visitors"]);
  expect(row).not.toMatch(/0\.0%|1\.000|chance to beat|Insufficient data|class="plot"/);

  // One arm without traffic is still a traffic split problem worth showing.
  fetchMock.mockResolvedValueOnce(
    Response.json({ ...report, experiments: [{ ...experiment, treatmentExposures: 0 }] }),
  );
  const oneSided = render(await Dashboard());
  expect(oneSided).toContain("Awaiting traffic");
  expect(oneSided).toMatch(/data-tone="warn"[^>]*>Traffic mismatch</);
});

function renderedLift(experiments: LiveOverviewResponse["experiments"]) {
  const data = { ...report, experiments };
  const html = render(
    <OverviewReport shopDomain={undefined} report={data} rows={reportRows(data)} activeCount={1} />,
  );
  return experimentCells(html.slice(html.indexOf("<tbody"), html.indexOf("</tbody>")));
}

it("marks the comparison unavailable in the phone note and range without control traffic", () => {
  const cells = renderedLift([{ ...experiment, controlExposures: 0, controlConversions: 0 }]);
  expect(cells.wideLift).toBe("-");
  expect(cells.wideRange).toBe("Comparison unavailable");
  expect(cells.notes).toEqual(["Comparison unavailable"]);
});

it("says a draft has not started in both the phone note and range", () => {
  const cells = renderedLift([
    { ...experiment, status: "draft", controlExposures: 0, treatmentExposures: 0 },
  ]);
  expect(cells.wideLift).toBe("-");
  expect(cells.wideRange).toBe("Not started");
  expect(cells.notes).toEqual(["Not started"]);
});

it("keeps each compact lift estimate beside its own signed range in points", () => {
  const cells = renderedLift([
    experiment,
    { ...experiment, treatmentVariantKey: "second", liftPp: -0.6, ciLowPp: -1.8, ciHighPp: 0.6 },
  ]);
  expect(cells.notes).toEqual([
    "Lift estimate",
    "95% range -3.0 to +8.0 pts",
    "Lift estimate",
    "95% range -1.8 to +0.6 pts",
  ]);
  expect(cells.compact).toContain("Lift estimate +2.5 pts 95% range -3.0 to +8.0 pts");
  expect(cells.compact).toContain("Lift estimate -0.6 pts 95% range -1.8 to +0.6 pts");
  expect(cells.wideLift).toContain("+2.5 pts");
  expect(cells.wideLift).toContain("-0.6 pts");
  expect(cells.wideLift).not.toContain("95% range");
});

it("keeps measured zero lift when the compact interval is unavailable", () => {
  const cells = renderedLift([{ ...experiment, liftPp: 0, ciLowPp: 2, ciHighPp: -2 }]);
  expect(cells.wideLift).toBe("0.0 pts");
  expect(cells.notes).toEqual(["Lift estimate", "95% range unavailable"]);
});

it("shows guardrail reasons and exposure counts together", async () => {
  const guardrailReasons = ["srm_detected", "below_min_win_probability", "future_reason"];
  fetchMock.mockResolvedValueOnce(
    Response.json({
      ...report,
      experiments: [{ ...experiment, controlExposures: 12345, guardrailReasons }],
    }),
  );
  const html = render(await Dashboard());
  expect(html).toContain("Waiting on 3 checks");
  expect(html).not.toContain("View checks");
  for (const text of [
    "Traffic split does not match the set weights",
    "Chance to beat control is still below the threshold",
    "Future reason",
    "Control visitors: 12,345",
    "Variant visitors: 200",
  ])
    expect(html).toContain(text);
});

it("describes what shoppers see for thresholds, targeting and lead capture", async () => {
  const profile = {
    ...sample,
    promoPlacements: [
      {
        kind: "promo_bar" as const,
        key: "yen-shipping",
        enabled: true,
        messages: ["Free shipping in Japan", "Second", "Third"],
        freeShippingThresholdCents: 5000,
        currencyCode: "JPY",
        completedMessage: "Shipping is on us",
        targeting: {
          pathPrefixes: ["/a", "/b", "/c", "/d"],
          suppressOnPaths: ["/cart"],
          countries: ["JP"],
        },
      },
      {
        kind: "promo_bar" as const,
        key: "default-currency",
        enabled: true,
        messages: ["Spend more"],
        freeShippingThresholdCents: 7500,
        targeting: {},
      },
      {
        kind: "promo_overlay" as const,
        key: "join-list",
        enabled: true,
        heading: "Join the list",
        triggers: [{ type: "exit_intent" as const }],
        targeting: { includePathPrefixes: ["/tea"], utm: { utm_source: "news" } },
        leadCapture: {
          channels: ["email" as const, "sms" as const],
          consentRequired: true as const,
          consentText: "Consent",
        },
      },
    ],
  };
  fetchMock.mockResolvedValueOnce(
    Response.json({ tenantId, version: 3, digest: computeProfileDigest(profile), profile }),
  );
  const html = await mounted(await Promos({}), true);
  expect(html).toContain("Free shipping in Japan");
  expect(html).toContain("Join the list");
  const text = html.replace(/<[^>]+>/g, "");
  for (const value of [
    "+2 more messages",
    "Free shipping threshold · ¥5,000",
    "When unlocked · Shipping is on us",
    "Targeting · Paths: /a, /b, /c and 1 more; Hidden on: /cart; Countries: JP",
    "Free shipping threshold · $75.00",
    "Targeting · Paths: /tea; UTM: utm_source=news",
    "Lead capture · Email, SMS",
  ])
    expect(text).toContain(value);
  expect(text.match(/Targeting · /g)).toHaveLength(2);
  for (const key of ["yen-shipping", "default-currency", "join-list"]) {
    expect(html).toContain(`href="/promos?edit=${key}"`);
    expect(html).toContain(`aria-label="Duplicate ${key}"`);
  }
  expect(html).not.toMatch(/<form|Draft changes/);
});

it("starts a new entry from an empty block location or landing page list", async () => {
  const profile = {
    ...sample,
    blocks: [],
    experiments: [],
    promoPlacements: [],
    landingPages: [],
  };
  const live = { tenantId, version: 3, digest: computeProfileDigest(profile), profile };
  fetchMock.mockImplementation(async () => Response.json(live));
  const blocks = render(await Blocks());
  expect(blocks).toContain("No blocks yet");
  expect(blocks.match(/href="\/blocks\?new=1">New block<\/a>/g)).toHaveLength(1);
  const landing = render(await Landing());
  expect(landing).toContain("No landing pages yet");
  expect(landing).toContain('href="/landing-pages?new=1">New landing page</a>');
  expect(landing).not.toContain("<button");
  expect(render(await Rulesets())).toContain("Not used");
});

it("counts a ruleset used only by a landing page as used", async () => {
  const profile = {
    ...sample,
    rulesets: [sample.rulesets[0]!],
    blocks: [],
    experiments: [],
    promoPlacements: [],
    landingPages: [
      { ...sample.landingPages[0]!, experimentKey: undefined, rulesetKey: "pairings" },
    ],
  };
  fetchMock.mockImplementation(async () =>
    Response.json({ tenantId, version: 3, digest: computeProfileDigest(profile), profile }),
  );
  const html = render(await Rulesets());
  expect(html).toContain('<a href="/landing-pages">The studio collection');
  expect(html).not.toContain("Not used in any placement");
  expect(html).not.toContain('<a href="/blocks">Used in');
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
  expect(blocksHtml).toContain("New block");
  expect(blocksHtml).toContain("Store: </span>live-merchant.myshopify.com");
  expect(blocksHtml).toContain('href="/rulesets?edit=rs_live_upsell"');
  expect(blocksHtml).not.toMatch(/Sample data|Stoneware mug|after_items/);

  const rulesetsHtml = render(await Rulesets({ searchParams: Promise.resolve({ check: "1" }) }));
  expect(rulesetsHtml).toContain("Live Upsell Rule");
  expect(rulesetsHtml).toContain("live-variant-99");
  expect(rulesetsHtml).toContain("Check an offer");
  expect(rulesetsHtml).toContain("Store: </span>live-merchant.myshopify.com");
  expect(rulesetsHtml).toContain('id="ruleset-rs_live_upsell"');
  expect(rulesetsHtml).toContain("Used in 1 placement</a>: Live Thank-You Upsell");
  expect(rulesetsHtml).toContain("Product variant 1");
  expect(rulesetsHtml).not.toMatch(/Sample data|Tableware pairings|linen-towel/);

  const landingHtml = render(await Landing());
  expect(landingHtml).toContain("Live Holiday Landing");
  expect(landingHtml).toContain("/live-campaign");
  expect(landingHtml).toContain("live-merchant.myshopify.com");
  expect(landingHtml).not.toContain("Version 4");
  expect(landingHtml).not.toMatch(/Sample data|studio\/tableware|The studio collection/);

  const promosHtml = render(await Promos({}));
  expect(promosHtml).not.toContain("Version 4");
  expect(promosHtml).toContain("No promos yet");
  expect(promosHtml).not.toMatch(/Sample data|studio-weekend-shipping/);

  // Read-only live export loads live profile with applyEnabled=false when CONVERT_CONFIG_APPLY_URL is unset.
  const baseline = await loadConfigBaseline("Bearer " + token);
  expect(baseline).toMatchObject({ source: "live", version: 4, applyEnabled: false });

  // Fail closed when configured but unauthenticated or upstream fails.
  headerMock.mockResolvedValueOnce(new Headers());
  expect(render(await Blocks())).toContain('role="alert"');
  fetchMock.mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 503 }));
  const errHtml = render(await Rulesets());
  expect(errHtml).toContain('role="alert"');
  expect(errHtml).not.toMatch(/Stoneware mug|Tableware pairings|Sample data/);

  // Also ensure tenant mismatch in export payload fails closed.
  fetchMock.mockResolvedValueOnce(Response.json({ ...liveExport, tenantId: "different-tenant" }));
  expect(render(await Landing())).toContain('role="alert"');
});

it("claims nothing in the top bar before a configured page loads and keeps variant keys single-line on desktop", async () => {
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
      <Shell reportingConfigured workspaceConfigured envEmbedded>
        <div />
      </Shell>,
    );
    expect(liveHtml, route).toContain("Store workspace");
    expect(liveHtml, route).not.toContain("Live workspace");
    if (route === "/promos") expect(liveHtml).toContain('href="/promos"');
    expect(liveHtml, route).not.toContain("Sample workspace");

    const previewHtml = render(
      <Shell reportingConfigured={false} workspaceConfigured={false} envEmbedded>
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
  expect(overviewHtml).toContain("Results");
  expect(overviewHtml).toContain("<code>adventure_copy</code>");
  expect(overviewHtml).toContain("<code>library_copy</code>");
});

it("keeps sample fallback when no live API or config export URL is configured", async () => {
  vi.stubEnv("CONVERT_API_URL", undefined);
  vi.stubEnv("CONVERT_CONFIG_APPLY_URL", undefined);
  vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", undefined);
  expect(sample.blocks.length).toBeGreaterThan(0);
  for (const Page of [Blocks, Rulesets, Landing, () => Promos({})]) {
    expect(render(await Page())).toContain("Sample data");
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
  const html = await mounted(await Promos({}), true);
  expect(html).not.toContain("Version 8");
  expect(html).not.toMatch(/Sample data|slot:synthetic|Send collection updates|gateway-user/);
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  expect(text).toContain("Collection reminder Pop-up Lead capture");
  expect(text).toContain("Triggers · Exit intent Experiment · Studio collection · paused");
  expect(text).toContain("Lead capture · Email");
  expect(text.match(/Experiment · /g)).toHaveLength(1);
  for (const state of ["scheduled", "active", "ended", "start time not set"]) {
    expect(text).toContain(`Evergreen, 1 second, ${state}`);
  }
});

it("never substitutes preview promos for an unavailable live workspace", async () => {
  headerMock.mockResolvedValueOnce(new Headers());
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
  for (const page of [await Promos({}), await Promos({})]) {
    const html = render(page);
    expect(html).toContain('role="alert"');
    expect(html).not.toMatch(/Sample data|studio-weekend-shipping|No promos configured/);
  }
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("shows each cart value trigger bound in minor units, including zero", async () => {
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
  const html = await mounted(await Promos({}), true);
  expect(html).toContain(
    "Cart value at least 0 minor units, Cart value at most 0 minor units, Cart value at least 1 minor unit and at most 750 minor units",
  );
});

const query = <T extends object>(searchParams: T) => ({
  searchParams: Promise.resolve(searchParams),
});
const plainText = (html: string) => html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");

/** Reports for whichever window was asked for, with no configuration export unless one is given. */
const mockReports = (
  body: LiveOverviewResponse | LiveSurveysSummaryResponse,
  config: () => Response = () => new Response(null, { status: 503 }),
) =>
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(String(input));
    return url.pathname.endsWith("/export")
      ? config()
      : Response.json({ ...body, days: Number(url.searchParams.get("days")) });
  });
const reportUrls = () =>
  fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => !url.includes("/export"));

describe("date windows", () => {
  it.each([
    ["Overview", Dashboard, report, "/"],
    ["Surveys", Surveys, surveys, "/surveys"],
  ] as const)(
    "forwards a valid ?days= from %s and falls back to 30",
    async (_name, Page, body, path) => {
      mockReports(body);
      for (const [days, sent] of [
        ["7", 7],
        ["90", 90],
        ["45", 45],
        ["365", 365],
        ["366", 30],
        ["999", 30],
        ["0", 30],
        ["07", 30],
        ["7d", 30],
        [["7", "14"], 30],
        [undefined, 30],
      ] as const) {
        fetchMock.mockClear();
        const html = render(await Page(query({ days: days as string | string[] | undefined })));
        expect(reportUrls()).toHaveLength(1);
        expect(reportUrls()[0], String(days)).toMatch(new RegExp(`&days=${sent}$`));
        const current = [...html.matchAll(/<a[^>]*aria-current="true"[^>]*>/g)].map(([tag]) => tag);
        const preset = [7, 14, 30, 90].includes(sent);
        expect(current).toHaveLength(preset ? 1 : 0);
        if (preset) expect(current[0]).toContain(`aria-label="Last ${sent} days"`);
        else expect(html).toMatch(new RegExp(`data-slot="badge"[^>]*>Last ${sent} days<`));
        expect(html).toContain(`href="${path}?days=7"`);
        expect(html).not.toContain("days=30");
      }
    },
  );

  it("shows no window links in preview", async () => {
    vi.stubEnv("CONVERT_API_URL", undefined);
    for (const Page of [Dashboard, Surveys]) {
      const html = render(await Page(query({ days: "7" })));
      expect(html).toContain("Last 30 days");
      expect(html).not.toMatch(/Date range|Last 7 days/);
    }
  });

  it.each([
    { significant: false, ciLowPp: 1, muted: true, range: "+1.0 to +8.0 pts" },
    { significant: true, ciLowPp: -3, muted: true, range: "-3.0 to +8.0 pts" },
    { significant: true, ciLowPp: 0, muted: true, range: "0.0 to +8.0 pts" },
    { significant: true, ciLowPp: 1, muted: false, range: "+1.0 to +8.0 pts" },
  ])(
    "uses the same range tone in compact and full results ($significant, $ciLowPp)",
    async ({ significant, ciLowPp, muted, range }) => {
      pathnameMock.mockReturnValue("/experiments");
      const row = { ...experiment, significant, ciLowPp, srmWarning: false };
      mockReports({ ...report, experiments: [row] }, exportPair);
      const html = await mounted(await Dashboard(), true);
      const tone = muted ? ' class="muted-interval"' : "";
      const note = '<span class="phone-lift-note">';
      expect(html.match(/<div[^>]*><span class="phone-lift-note">.*?<\/div>/g)).toEqual([
        `<div${tone}>${note}Lift estimate</span>+2.5 pts${note}95% range ${range}</span></div>`,
      ]);
      expect(html.match(/data-slot="range-plot"/g)).toHaveLength(1);
      expect(html.match(/class="muted-interval"/g) ?? []).toHaveLength(muted ? 2 : 0);
    },
  );

  it("keeps a positive range muted when the traffic split is unreliable", async () => {
    pathnameMock.mockReturnValue("/experiments");
    const row = { ...experiment, significant: true, ciLowPp: 1, srmWarning: true };
    mockReports({ ...report, experiments: [row] }, exportPair);
    const html = await mounted(await Dashboard(), true);
    expect(html).toContain("Check traffic split");
    expect(html.match(/class="muted-interval"/g) ?? []).toHaveLength(2);
    expect(html).not.toContain("Ready to promote");
  });

  it("keeps the signed interval visible for a significant decrease", async () => {
    pathnameMock.mockReturnValue("/experiments");
    const row = {
      ...experiment,
      significant: true,
      srmWarning: false,
      statusLabel: "Significant",
      controlExposures: 1000,
      treatmentExposures: 1000,
      controlConversions: 100,
      treatmentConversions: 50,
      treatmentRatePct: 5,
      liftPp: -5,
      ciLowPp: -7.3,
      ciHighPp: -2.7,
      guardrailReasons: [],
    };
    mockReports({ ...report, experiments: [row] }, exportPair);
    const html = await mounted(await Dashboard(), true);
    expect(html.match(/class="muted-interval"/g) ?? []).toHaveLength(2);
    expect(html).toContain("Low -7.3 pts, middle -5.0 pts, high -2.7 pts.");
    expect(html).toContain("-7.3 to -2.7 pts");
  });

  it("only offers promotion in the 30-day decision window", async () => {
    const ready = {
      ...experiment,
      srmWarning: false,
      guardrailsPassed: true,
      guardrailReasons: [],
      statusLabel: "Significant",
    };
    mockReports(
      { ...report, surveyImpressions: 0, surveyResponseRate: null, experiments: [ready] },
      exportPair,
    );
    // Drafts are only known in the browser, so the server never offers a promotion.
    expect(render(await Dashboard())).not.toMatch(/Promote (winner|version)/);
    const decision = await mounted(await Dashboard());
    expect(decision).toMatch(/>Ready to promote</);
    expect(decision).toContain("Promote version variant for pair");
    pathnameMock.mockReturnValue("/experiments");
    const list = await mounted(await Dashboard(), true);
    expect(list).toContain("95% range");
    expect(list).toContain("Significant");
    expect(list).toContain("Promote version variant for pair");
    const week = await mounted(await Dashboard(query({ days: "7" })), true);
    expect(week).toContain('<a class="btn-secondary" href="/experiments">Switch to 30 days</a>');
    expect(week).not.toContain('aria-label="Results by version"');
    expect(week).toContain("200 visitors");
    expect(week).not.toMatch(/Ready to promote|Promote (winner|version)|All checks passed/);
    pathnameMock.mockReturnValue("/");
    expect(decision).not.toContain("30-day window");
    expect(decision).toContain('href="/surveys">View surveys');

    for (const days of ["7", "45", "90"]) {
      const html = await mounted(await Dashboard(query({ days })));
      expect(html).not.toMatch(
        /Ready to promote|Promote (winner|version)|All checks passed|Waiting on/,
      );
      expect(html).toContain("Promotion checks use the 30-day window.");
      expect(html).toContain('<a href="/">Switch to 30 days</a>');
      expect(html).toContain("<summary><span>View visitor counts</span>");
      expect(html).toContain("Variant visitors: 200");
      expect(html).toContain(`href="/surveys?days=${days}">View surveys`);
    }

    mockReports({ ...report, experiments: [{ ...ready, status: "concluded" }] }, exportPair);
    const concluded = render(await Dashboard(query({ days: "7" })));
    expect(concluded).toContain(">Finished</span>");
    expect(concluded).not.toContain("30-day window");
  });
});

describe("survey revenue", () => {
  const [first] = surveys.surveys;
  const option = first!.options[0]!;
  const panel = (change: Partial<typeof first>, cents: number | null = 0) =>
    plainText(
      render(
        <SurveyPanels
          summary={{
            ...first!,
            options: [{ ...option, attributedRevenueCents: cents }],
            ...change,
          }}
        />,
      ),
    );

  it("reports the date question only on the survey that asked it", () => {
    const date = panel({
      questionType: "date",
      prompt: "Delivery day?",
      options: [],
      responses: 3,
    });
    expect(date).toContain("Date question");
    expect(date).toContain("Delivery day?");
    expect(date).toContain("Date question · Delivery day?Shown40Answers3");
    expect(panel({})).not.toContain("Date question");
  });

  it("tells zero revenue, unavailable revenue and unknown currencies apart", () => {
    expect(panel({ currencyCode: "USD" })).toContain("$0.00");
    expect(panel({ currencyCode: "JPY" }, 1250)).toContain("¥1,250");
    const unavailable = panel({ currencyCode: "USD" }, null);
    expect(unavailable).toContain("Order subtotal");
    expect(unavailable).not.toContain("$");
    for (const change of [{ currencyCode: null }, {}]) {
      const mixed = panel(change, 1250);
      expect(mixed).toContain(
        "Order revenue is hidden because responses use multiple currencies or have no currency recorded.",
      );
      expect(mixed).not.toMatch(/\$|12\.50/);
    }
    expect(panel({ currencyCode: null, responses: 0 })).not.toContain("Order revenue");
    expect(panel({ currencyCode: null, options: [] })).not.toContain("Order revenue");
  });

  it("discloses that multiple-choice revenue overlaps", () => {
    const note =
      "Each answer gets the whole order subtotal. Totals overlap across answers, so do not add them together.";
    expect(panel({ questionType: "multi_response", currencyCode: "USD" })).toContain(note);
    expect(panel({ currencyCode: "USD" })).not.toContain(note);
    const survey = { ...sample.surveys[0]!, questionType: "multi_response" as const };
    expect(plainText(render(<SurveyPanels survey={survey} counts={[1]} />))).toContain(note);
  });

  const withCurrency = (currencyCode: unknown) => ({
    ...surveys,
    surveys: [{ ...first, currencyCode }],
  });

  it("passes a valid currency through surveys/summary and rejects a malformed one", async () => {
    for (const valid of ["CAD", null]) {
      fetchMock.mockResolvedValueOnce(Response.json(withCurrency(valid)));
      expect(await (await summary(request())).json()).toEqual(withCurrency(valid));
    }
    for (const invalid of ["usd", "", 123, "USDX", ["USD"]]) {
      fetchMock.mockResolvedValueOnce(Response.json(withCurrency(invalid)));
      expect((await summary(request())).status, JSON.stringify(invalid)).toBe(502);
    }
  });
});

const serve = (config: () => Response) =>
  fetchMock.mockImplementation(async (input) =>
    String(input).includes("/config/export") ? config() : Response.json(surveys),
  );

describe("surveys page sources", () => {
  const liveProfile = {
    ...sample,
    surveys: [{ ...sample.surveys[0]!, key: "first", prompt: "Saved question?" }],
    blocks: sample.blocks.filter((block) => block.blockType !== "survey_card"),
  };
  const exported = {
    tenantId,
    version: 5,
    digest: computeProfileDigest(liveProfile),
    profile: liveProfile,
  };
  it("combines the editable configuration with live responses", async () => {
    serve(() => Response.json(exported));
    const html = render(await Surveys());
    for (const text of [
      "Saved question?",
      'href="/surveys?report=first"',
      "Order subtotal",
      'aria-label="Date range"',
    ])
      expect(html).toContain(text);
    expect(html).toContain('href="/surveys?edit=first"');
    expect(html).toContain('href="/surveys?new=1"');
    // The report's own copy of the prompt is not listed as a second survey.
    expect(html).not.toMatch(/Where did you find us\?|Sample data/);
    expect(render(await Surveys(query({ report: "first" })))).toContain("Radio");
  });

  it("stays read-only when only the report is available", async () => {
    serve(() => new Response(null, { status: 503 }));
    const html = render(await Surveys());
    expect(html).toContain("Where did you find us?");
    expect(html).toContain("Editing is unavailable");
    expect(html).toContain('<a href="">Try again</a>');
    expect(html).not.toMatch(/<button|\?edit=|\?new=|Sample data|Fieldwork Goods/);
  });

  it("edits surveys without a reporting API, and claims no responses", async () => {
    vi.stubEnv("CONVERT_API_URL", undefined);
    vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", "https://export.example.org/v1/config/export");
    serve(() => Response.json(exported));
    const html = render(await Surveys());
    expect(html).toContain('href="/surveys?edit=first"');
    expect(html).toContain("Response analytics unavailable");
    expect(html).not.toMatch(/Date range|Sample data|42%/);
  });

  it("opens the editor from the configuration alone and fails closed without it", async () => {
    serve(() => Response.json(exported));
    expect(render(await Surveys(query({ edit: "first" })))).toContain("Edit survey");
    expect(render(await Surveys(query({ new: "1" })))).toContain("New survey");
    expect(fetchMock.mock.calls.every(([url]) => String(url).includes("/config/export"))).toBe(
      true,
    );

    serve(() => new Response(null, { status: 503 }));
    for (const params of [{ edit: "discovery" }, { new: "1" }]) {
      const html = render(await Surveys(query(params)));
      expect(html).toContain('role="alert"');
      expect(html).not.toMatch(/<form|Edit survey|New survey|Sample data|Fieldwork Goods/);
    }
  });
});

const serveOverview = (config: () => Response, body: unknown = report) =>
  fetchMock.mockImplementation(async (input) =>
    String(input).includes("/config/export") ? config() : Response.json(body),
  );
const unavailable = () => new Response(null, { status: 503 });

it.each(Object.entries({ Dashboard, Experiments, Rulesets, Surveys }))(
  "offers one Try again button when %s cannot load",
  async (_name, Page) => {
    fetchMock.mockImplementation(async () => unavailable());
    const html = render(await Page({}));
    expect(html).toContain("The Convert service is temporarily unavailable.");
    expect(html).toMatch(/<button[^>]*>Try again<\/button>/);
    expect(plainText(html).match(/Try again/g)).toHaveLength(1);
  },
);

describe("overview page sources", () => {
  const rest = otherTests;
  const liveProfile = pairProfile;
  const exported = pairExport;
  const passing = {
    ...experiment,
    srmWarning: false,
    guardrailsPassed: true,
    guardrailReasons: [],
    statusLabel: "Significant",
  };
  it("combines the editable configuration with live results", async () => {
    serveOverview(() => Response.json(exported), { ...report, experiments: [passing] });
    const html = await mounted(await Dashboard());
    for (const text of ["Saved test", "Experiments", 'aria-label="Date range"', "10.0%"])
      expect(html).toContain(text);
    expect(html).toContain('href="/experiments/pair"');
    expect(html).toContain('href="/experiments"');
    expect(html).toContain('aria-label="Promote version variant for pair"');
    // Experiments without results are listed on their own.
    expect(html).toContain("Traffic split:");
    expect(html).toContain('aria-label="Pause cart-pair"');
    expect(html).not.toMatch(/Sample data|\$12,480/);
  });

  it("promotes from the 30-day window only", async () => {
    serveOverview(() => Response.json(exported), { ...report, days: 7, experiments: [passing] });
    const html = render(await Dashboard(query({ days: "7" })));
    expect(html).toContain("Promotion checks use the 30-day window.");
    expect(html).toContain('aria-label="Edit pair"');
    expect(html).not.toMatch(/Promote (winner|version)/);
  });

  it("treats an experiment as concluded once either source says so", async () => {
    const concluded = {
      ...liveProfile.experiments[0]!,
      status: "concluded" as const,
      winnerVariantKey: "treatment",
    };
    const profile = { ...liveProfile, experiments: [concluded, ...rest] };
    serveOverview(
      () => Response.json({ ...exported, profile, digest: computeProfileDigest(profile) }),
      { ...report, experiments: [passing] },
    );
    const html = await mounted(await Dashboard());
    expect(html).toContain(">Finished</span>");
    expect(html).toContain('aria-label="Duplicate pair"');
    expect(html).not.toMatch(/aria-label="(Edit|Pause|Resume) pair"|Promote (winner|version)/);
  });

  it("offers only Duplicate when just the report says an experiment has concluded", async () => {
    serveOverview(() => Response.json(exported), {
      ...report,
      experiments: [{ ...passing, status: "concluded" }],
    });
    const html = await mounted(await Dashboard());
    expect(html).toContain(">Finished</span>");
    expect(html).toContain('aria-label="Duplicate pair"');
    expect(html).not.toMatch(/aria-label="(Edit|Pause|Resume) pair"|Promote (winner|version)/);
    expect(html).toContain('aria-label="Pause cart-pair"');
  });

  it("stays read-only when the configuration is missing or belongs to another store", async () => {
    for (const config of [
      unavailable,
      () => Response.json({ ...exported, tenantId: "11111111-1111-4111-8111-abcdef123456" }),
    ]) {
      serveOverview(config, { ...report, experiments: [passing] });
      const html = await mounted(await Dashboard());
      expect(html).toContain("Checkout test");
      expect(html).toContain("Checks passed");
      expect(html).not.toContain("Ready to promote");
      expect(html).toContain(UNVERIFIED);
      expect(html).toMatch(/<button[^>]*disabled[^>]*>Promote winner/);
      expect(html).toContain("Editing and promotion are unavailable");
      expect(html).toMatch(
        /role="alert"><span[^>]*>.*?Store settings did not load[^<]+<\/span><button[^>]*>Try again<\/button>/,
      );
      expect(html.match(/<dt[^>]*>/g)).toHaveLength(4);
      expect(plainText(html)).toContain("Survey response rate 22.5%");
      expect(html).not.toMatch(/\?edit=|\?new=|Sample data|Duplicate/);
    }
  });

  it("edits experiments without a reporting API, and claims no results", async () => {
    vi.stubEnv("CONVERT_API_URL", undefined);
    vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", "https://export.example.org/v1/config/export");
    serveOverview(() => Response.json(exported));
    const html = render(await Dashboard());
    expect(html).toContain('href="/experiments/pair"');
    expect(html).toContain("reporting is not connected");
    expect(html).toMatch(/aui-num[^>]*>3</);
    expect(html).not.toMatch(/Date range|Sample data|\$|64\.0%|Promote (winner|version)/);
    serveOverview(unavailable);
    expect(render(await Dashboard())).toContain('role="alert"');
  });

  it("opens the editor from the configuration alone and fails closed without it", async () => {
    serveOverview(() => Response.json(exported));
    expect(render(await Dashboard(query({ edit: "pair" })))).toContain("Saved test");
    expect(render(await Dashboard(query({ new: "1" })))).toContain("New experiment");
    expect(fetchMock.mock.calls.every(([url]) => String(url).includes("/config/export"))).toBe(
      true,
    );
    serveOverview(unavailable);
    for (const params of [{ edit: "checkout-pair" }, { new: "1" }]) {
      const html = render(await Dashboard(query(params)));
      expect(html).toContain('role="alert"');
      expect(html).not.toMatch(/<form|Edit experiment|New experiment|Sample data|Checkout pair/);
    }
  });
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
  const pages = {
    Dashboard,
    Surveys,
    Blocks,
    Promos: () => Promos({}),
    Rulesets,
    Landing,
  };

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
      expect(html, name).toContain("Convert needs a connected store to open this workspace.");
      expect(html, name).not.toMatch(/reporting API|Sample data/);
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

  it.each([
    { org_id: "org-1", store_id: STORE_B },
    { org_id: "org-2", store_id: STORE_A },
    { org_id: "org-1", store_id: [STORE_A, STORE_B] },
    { org_id: "org-1", store_id: "" },
    { store_id: STORE_A },
  ])(
    "keeps a different or ambiguous Console arrival out of the report and editor: %o",
    async (target) => {
      await signIn({ store_id: STORE_A, store_role: "owner" });
      vi.stubEnv("CONVERT_CONSOLE_URL", "https://console.example.org/");
      for (const params of [target, { ...target, new: "1" }]) {
        const html = render(await Dashboard(query(params)));
        expect(html).toContain("Choose a store in Archway Console");
        expect(html).toContain('href="https://console.example.org"');
        expect(html).not.toMatch(/Checkout test|New experiment|Sample data/);
        if (target.store_id === STORE_B)
          expect(html).toContain("Open Convert from the intended store in Archway Console.");
      }
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  const arrival = () => query({ org_id: "org-1", store_id: STORE_B, edit: "checkout-pair" });
  const namedPages = {
    Overview: () => Dashboard(arrival()),
    Experiments: () => Experiments(arrival()),
    Experiment: () =>
      Experiment({ ...arrival(), params: Promise.resolve({ key: "checkout-pair" }) }),
    Blocks: () => Blocks(arrival()),
    Landing: () => Landing(arrival()),
    Promos: () => Promos(arrival()),
    Rulesets: () => Rulesets(arrival()),
    Surveys: () => Surveys(arrival()),
    Settings: () => Settings(arrival()),
    Activity: () => Settings(query({ org_id: "org-1", store_id: STORE_B, view: "activity" })),
  };

  it.each(Object.entries(namedPages))(
    "checks a named Console arrival before opening %s",
    async (_, Page) => {
      await signIn({ store_id: STORE_A, store_role: "owner" });
      const html = render(await Page());
      expect(html).toContain("Choose a store in Archway Console");
      expect(html).toContain("Open Convert from the intended store in Archway Console.");
      expect(html).not.toMatch(/sign out|Checkout test|New experiment|Sample data/i);
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  describe("Console arrival with both Shopify and browser sign-in enabled", () => {
    beforeEach(() => {
      vi.stubEnv("CONVERT_ADMIN_ORIGIN", AUDIENCE);
      vi.stubEnv("CONVERT_SIGN_IN_COOKIE_KEYS", Buffer.alloc(32, 1).toString("base64"));
      vi.stubEnv("CONVERT_CONSOLE_URL", "https://console.example.org");
      vi.stubEnv("CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED", "true");
      vi.stubEnv("CONVERT_SHOPIFY_API_KEY", "0123456789abcdef0123456789abcdef");
      vi.stubEnv("CONVERT_SHOPIFY_API_SECRET", "s".repeat(48));
    });

    it("names the account menu only in a frame that offers Sign out", async () => {
      await signIn({ store_id: STORE_A, store_role: "owner" });
      const page = await Dashboard(arrival());
      const advice = "Open the account menu and choose Sign out. Then open Convert";
      const standalone = render(await Layout({ children: page }));
      expect(standalone).toContain(advice);
      expect(standalone).not.toContain("/auth/start");
      expect(standalone).not.toContain("ask your administrator");
      vi.stubEnv("CONVERT_ADMIN_EMBEDDED", "1");
      const embedded = render(await Layout({ children: page }));
      expect(embedded).not.toContain(advice);
      expect(embedded).toContain("Open Convert from the intended store");
      vi.stubEnv("CONVERT_ADMIN_EMBEDDED", undefined);
      vi.stubEnv("CONVERT_SIGN_IN_COOKIE_KEYS", undefined);
      const withoutMenuAction = render(await Layout({ children: page }));
      expect(withoutMenuAction).not.toContain(advice);
      expect(withoutMenuAction).toContain("Open Convert from the intended store");
      expect(upstream).not.toHaveBeenCalled();
    });

    it("offers explicit Console sign-in for a standalone named link without a session", async () => {
      headerMock.mockResolvedValue(new Headers());
      const html = render(await Layout({ children: await Experiments(arrival()) }));
      expect(html).toContain("Sign in to open this store");
      expect(html).not.toContain("Choose a store in Archway Console");
      expect(html).toContain('href="https://console.example.org"');
      const destination = "/experiments?org_id=org-1&store_id=" + STORE_B;
      expect(html).toContain('href="/auth/start?returnTo=' + encodeURIComponent(destination) + '"');
      expect(html).toContain("Continue with Archway");
      expect(html).not.toMatch(/choose Sign out|Loading store workspace|Checkout test|Sample data/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("keeps the reporting period on the explicit Console sign-in link", async () => {
      headerMock.mockResolvedValue(new Headers());
      const page = await Experiments(query({ org_id: "org-1", store_id: STORE_B, days: "90" }));
      const destination = "/experiments?days=90&org_id=org-1&store_id=" + STORE_B;
      expect(render(page)).toContain(
        'href="/auth/start?returnTo=' + encodeURIComponent(destination) + '"',
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("keeps the Shopify loader for unnamed visits and the picker for incomplete links", async () => {
      headerMock.mockResolvedValue(new Headers());
      const plain = render(await Dashboard());
      expect(plain).toContain("Loading store workspace");
      expect(plain).not.toContain("/auth/start");
      const incomplete = render(await Dashboard(query({ org_id: "org-1" })));
      expect(incomplete).toContain("Choose a store in Archway Console");
      expect(incomplete).not.toContain("Sign in to open this store");
      expect(incomplete).not.toContain("/auth/start");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([EMBED_QUERY_HEADER, SHOPIFY_QUERY_HEADER, "environment"])(
      "keeps Console sign-in out of embedded visits via %s",
      async (source) => {
        const headers = new Headers();
        if (source === "environment") vi.stubEnv("CONVERT_ADMIN_EMBEDDED", "1");
        else headers.set(source, "1");
        headerMock.mockResolvedValue(headers);
        const html = render(await Dashboard(arrival()));
        expect(html).toContain("Choose a store in Archway Console");
        expect(html).not.toMatch(/auth\/start|Continue with Archway|Checkout test/);
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it.each([undefined, "invalid"])(
      "omits the action when browser sign-in keys are %s",
      async (keys) => {
        vi.stubEnv("CONVERT_SIGN_IN_COOKIE_KEYS", keys);
        headerMock.mockResolvedValue(new Headers());
        const html = render(await Dashboard(arrival()));
        expect(html).toContain("Choose a store in Archway Console");
        expect(html).not.toMatch(/auth\/start|Continue with Archway|Checkout test/);
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it("keeps a matching Console session on the requested experiments page", async () => {
      await signIn({ store_id: STORE_A, store_role: "admin" });
      upstream.mockImplementation(() => Response.json(report));
      const page = await Experiments(query({ org_id: "org-1", store_id: STORE_A }));
      const html = render(page);
      expect(html).toContain("Checkout test");
      expect(html).not.toContain("/auth/start");
      expect(upstream).toHaveBeenCalledTimes(2);
    });
  });

  it("does not show sample data or sign-out instructions for an unverified Console arrival", async () => {
    vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
    for (const api of [base, undefined]) {
      vi.stubEnv("CONVERT_API_URL", api);
      for (const Page of Object.values(namedPages)) {
        const html = render(await Page());
        expect(html).toContain("Choose a store in Archway Console");
        expect(html).not.toMatch(/sign out|Sample data|Checkout test/i);
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps a direct experiment or settings view with the Console arrival through sign-in", async () => {
    vi.stubEnv("CONSOLE_OIDC_ISSUER", "https://console.example.org");
    vi.stubEnv("CONVERT_ADMIN_ORIGIN", AUDIENCE);
    vi.stubEnv("CONVERT_SIGN_IN_COOKIE_KEYS", Buffer.alloc(32, 1).toString("base64"));
    headerMock.mockResolvedValue(new Headers());
    const target = "org_id=org-1&store_id=" + STORE_B;
    await expect(namedPages.Experiment()).rejects.toThrow(
      "Redirect to /auth/start?returnTo=" +
        encodeURIComponent("/experiments/checkout-pair?" + target),
    );
    await expect(namedPages.Activity()).rejects.toThrow(
      "Redirect to /auth/start?returnTo=" + encodeURIComponent("/config?view=activity&" + target),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["Overview", Dashboard, "7", "/?days=7"],
    ["Experiments", Experiments, "45", "/experiments?days=45"],
    ["Surveys", Surveys, "365", "/surveys?days=365"],
    ["Surveys", Surveys, "366", "/surveys"],
    ["Overview", Dashboard, "30", "/"],
    ["Overview", Dashboard, "7&new=1", "/"],
    ["Experiments", Experiments, ["7", "14"], "/experiments"],
  ] as const)(
    "keeps only the valid reporting period on %s through sign-in, case %#",
    async (_name, Page, days, path) => {
      vi.stubEnv("CONSOLE_OIDC_ISSUER", "https://console.example.org");
      vi.stubEnv("CONVERT_ADMIN_ORIGIN", AUDIENCE);
      vi.stubEnv("CONVERT_SIGN_IN_COOKIE_KEYS", Buffer.alloc(32, 1).toString("base64"));
      headerMock.mockResolvedValue(new Headers());
      const search = { days: typeof days === "string" ? days : [...days], new: "1" };
      await expect(Page(query(search))).rejects.toThrow(
        new Error("Redirect to /auth/start?returnTo=" + encodeURIComponent(path)),
      );
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("keeps the Console arrival in the local return path through browser sign-in", async () => {
    vi.stubEnv("CONSOLE_OIDC_ISSUER", "https://console.example.org");
    vi.stubEnv("CONVERT_ADMIN_ORIGIN", AUDIENCE);
    vi.stubEnv("CONVERT_SIGN_IN_COOKIE_KEYS", Buffer.alloc(32, 1).toString("base64"));
    headerMock.mockResolvedValue(new Headers());
    const destination = "/?org_id=org-1&store_id=" + STORE_B;
    await expect(
      Dashboard(query({ org_id: "org-1", store_id: STORE_B, new: "1" })),
    ).rejects.toThrow("Redirect to /auth/start?returnTo=" + encodeURIComponent(destination));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("offers a trusted store picker for an incomplete Console arrival", async () => {
    vi.stubEnv("CONSOLE_OIDC_ISSUER", "https://console.example.org");
    const html = render(await Dashboard(query({ store_id: STORE_A })));
    expect(html).toContain('href="https://console.example.org/stores?app=convert"');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the normal sign-in prompt for a missing session", async () => {
    vi.stubEnv("CONVERT_CONSOLE_URL", "https://console.example.org");
    headerMock.mockResolvedValue(new Headers());
    const html = render(await Dashboard(query({ org_id: "org-1", store_id: STORE_B })));
    expect(html).toContain("Sign in");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("opens a matching Console arrival without another sign-in", async () => {
    await signIn({ store_id: STORE_A, store_role: "admin" });
    upstream.mockImplementation(() => Response.json(report));
    const html = render(
      await Dashboard(query({ org_id: "org-1", store_id: STORE_A.toUpperCase() })),
    );
    expect(html).toContain("Checkout test");
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("asks for a store on all six pages when the token omits store_id", async () => {
    await signIn();
    await expectSelectStoreOnEveryPage();
    expect(upstream).not.toHaveBeenCalled();
  });

  it("reports a Console sign-in outage on all six pages when the keys cannot be fetched", async () => {
    await signIn({ store_id: STORE_A, store_role: "owner" });
    fetchMock.mockImplementation(async () => new Response(null, { status: 503 }));
    for (const [name, Page] of Object.entries(pages)) {
      resetConsoleOidcKeyCache();
      const html = render(await Page());
      expect(html, name).toContain("Archway Console sign-in is temporarily unavailable.");
      expect(html, name).toContain("<code>console_oidc_unavailable</code>");
      expect(html, name).not.toContain("not connected to a live store");
    }
  });

  describe("the shared menu's data", () => {
    const frame = {
      schema: "archway.console-frame.v1",
      org: { id: "org-1", name: "Fieldwork Group", role: "owner" },
      otherOrgs: [],
      apps: [],
      stores: [{ id: STORE_A, name: "Fieldwork Goods", host: "shopify" }],
      attention: { total: 0, byApp: {}, incomplete: [] },
      links: {
        home: "/",
        stores: "/stores",
        attention: "/",
        people: null,
        orgSettings: null,
        mySettings: "/account",
      },
    };
    const ask = async () =>
      consoleFrame(new Request(`${AUDIENCE}/api/console/frame`, { headers: await headerMock() }));

    it("asks Console with the person's verified token", async () => {
      await signIn({ store_id: STORE_A, store_role: "owner" });
      upstream.mockImplementation(() => Response.json(frame));
      const response = await ask();
      expect(await response.json()).toEqual({ frame, consoleUrl: ISSUER });
      expect(response.headers.get("X-Convert-Store-Id")).toBe(STORE_A);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(upstream.mock.calls).toEqual([[`${ISSUER}/api/apps/v1/frame`]]);
      const [, init] = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/frame"))!;
      const sent = (await headerMock()).get("authorization");
      expect(new Headers(init?.headers).get("authorization")).toBe(sent);
    });

    it("never sends a token it could not verify", async () => {
      headerMock.mockResolvedValue(new Headers({ authorization: "Bearer a.b.c" }));
      expect((await ask()).status).toBe(401);
      headerMock.mockResolvedValue(new Headers());
      expect((await ask()).status).toBe(401);
      expect(upstream).not.toHaveBeenCalled();
    });

    it("answers no frame when Console does not", async () => {
      await signIn({ store_id: STORE_A, store_role: "owner" });
      upstream.mockImplementation(() => new Response(null, { status: 503 }));
      expect(await (await ask()).json()).toEqual({ frame: null, consoleUrl: null });
    });

    it("answers no frame, and calls nobody, without Console sign-in", async () => {
      headerMock.mockResolvedValue(new Headers());
      vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
      expect(await (await ask()).json()).toEqual({ frame: null, consoleUrl: null });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("links all six pages back to the validated Console URL", async () => {
    await signIn();
    vi.stubEnv("CONVERT_CONSOLE_URL", "https://console.example.org/");
    for (const [name, Page] of Object.entries(pages))
      expect(render(await Page()), name).toContain('href="https://console.example.org"');
    vi.stubEnv("CONVERT_CONSOLE_URL", "javascript:alert(1)");
    expect(render(await Dashboard())).not.toContain("Open Archway Console");
  });

  it("asks for a store on all six pages when the API requires a selection", async () => {
    await signIn({ store_id: STORE_A, store_role: "owner" });
    upstream.mockImplementation(() =>
      Response.json({ error: "store_selection_required" }, { status: 403 }),
    );
    await expectSelectStoreOnEveryPage();
    // Overview and Surveys each ask for a report and for the configuration they can edit.
    expect(upstream).toHaveBeenCalledTimes(8);
  });

  it.each(["owner", "admin"])("renders live reports for store_role %s", async (store_role) => {
    await signIn({ store_id: STORE_A, store_role });
    upstream.mockImplementation(() => Response.json(report));
    expect(render(await Dashboard())).toContain("Checkout test");
  });

  it.each(["viewer", "member"])(
    "explains the missing permission for the refused store_role %s",
    async (store_role) => {
      await signIn({ store_id: STORE_A, store_role });
      for (const [name, Page] of Object.entries(pages)) {
        const html = render(await Page());
        expect(html, name).toContain("Your account does not have permission to view this store.");
        expect(html, name).not.toContain("Select a store");
      }
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it.each(["/", "/surveys"])(
    "marks %s configured in the layout without CONVERT_API_URL",
    async (path) => {
      pathnameMock.mockReturnValue(path);
      vi.stubEnv("CONVERT_API_URL", undefined);
      vi.stubEnv("CONVERT_ADMIN_EMBEDDED", "1");
      const html = render(await Layout({ children: null }));
      expect(html).toContain("Store workspace");
      expect(html).not.toContain("Live workspace");
      vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
      expect(render(await Layout({ children: null }))).toContain("Sample workspace");
    },
  );
});

it("shows the assignment check inline for uneven traffic", async () => {
  pathnameMock.mockReturnValue("/experiments");
  mockReports(report, exportPair);
  const html = await mounted(await Dashboard(), true);
  expect(plainText(html)).toContain(
    "Recorded exposures were 100 and 200. Expected split is 50 / 50.",
  );
  expect(plainText(html)).toContain("Check traffic split");
  expect(html).not.toContain("View checks");
});

it("keeps the standalone Shopify sample preview read-only", async () => {
  pathnameMock.mockReturnValue("/experiments");
  vi.stubEnv("CONVERT_API_URL", undefined);
  const html = render(await Experiments({ searchParams: Promise.resolve({ preview: "1" }) }));
  expect(plainText(html)).toContain("Open Convert in Shopify Admin to manage the live store.");
  expect(html).toMatch(/<button[^>]*disabled[^>]*>New experiment/);
  expect(html).not.toContain('href="/experiments?new=1"');
});

it("shows only disabled row controls in the standalone preview", async () => {
  pathnameMock.mockReturnValue("/experiments");
  const rows = reportRows({
    ...report,
    experiments: [experiment, { ...experiment, experimentKey: "finished", status: "concluded" }],
  });
  const html = await mounted(
    <OverviewReport preview sample shopDomain={undefined} rows={rows} activeCount={1} />,
  );
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Open<\/button>/);
  expect(html).toMatch(/<button[^>]*disabled[^>]*>•••<\/button>/);
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Duplicate<\/button>/);
});

it("explains lift below the experiment list with the calculation closed", async () => {
  pathnameMock.mockReturnValue("/experiments");
  serveOverview(() => Response.json(pairExport));
  const html = await mounted(await Experiments({}));
  const visible = plainText(html.replace(/<details[^>]*>[\s\S]*?<\/details>/g, ""));
  expect(visible).toContain("Lift compares versions.");
  expect(visible).not.toContain("Wilson/Newcombe");
  expect(html).toContain("Wilson/Newcombe");
});

it("explains both order shortfalls using only the matching published checks", async () => {
  pathnameMock.mockReturnValue("/experiments");
  const profile = {
    ...pairProfile,
    experiments: pairProfile.experiments.map((e) => ({
      ...e,
      guardrails: { minConversionsPerArm: 63 },
    })),
  };
  const digest = computeProfileDigest(profile);
  for (const current of [true, false]) {
    serveOverview(() => Response.json({ ...pairExport, profile, digest }), {
      ...report,
      configVersion: 5,
      configDigest: current ? digest : "c".repeat(64),
      experiments: [
        {
          ...experiment,
          srmWarning: false,
          guardrailReasons: [
            "insufficient_control_conversions",
            "insufficient_treatment_conversions",
            "below_min_win_probability",
          ],
        },
      ],
    });
    const text = plainText(await mounted(await Experiments({}), true));
    if (current) {
      expect(text).toContain("Each version needs 63 orders before it can be promoted.");
      expect(text).not.toContain("Control needs more orders");
    } else {
      expect(text).toContain("Control needs more orders");
      expect(text).not.toContain("63 orders");
    }
    expect(text).toContain("Chance to beat control is still below the threshold");
  }
});
