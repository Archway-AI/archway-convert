// @vitest-environment happy-dom
import { act, useLayoutEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const headerMock = vi.hoisted(() => vi.fn<() => Promise<Headers>>());
vi.mock("next/headers", () => ({ headers: headerMock }));
const router = vi.hoisted(() => ({ push() {}, replace() {}, refresh() {} }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => router,
}));
// The config package loads the database migrator, which cannot start in a browser environment.
vi.mock("../../../packages/db/dist/migrate.js", () => ({}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  computeProfileDigest,
  serializeCanonicalProfile,
  type ConvertProfile,
} from "@archwayai/convert-config";
import { parseConvertProfile } from "@archwayai/convert-config/schema";
import { GET as baselineRoute } from "../src/app/api/config/baseline/route";
import Blocks from "../src/app/blocks/page";
import ConfigPage from "../src/app/config/page";
import Landing from "../src/app/landing-pages/page";
import Dashboard from "../src/app/page";
import Promos from "../src/app/promos/page";
import Rulesets from "../src/app/rulesets/page";
import Shell from "../src/app/shell";
import { ShopifyWorkspaceLoader } from "../src/app/shopify-workspace-loader";
import { recoveryMessage } from "../src/report-error";
import Surveys from "../src/app/surveys/page";
import { sample } from "../src/sample";

const TENANT = "5b0c1f9e-8f5d-4c6a-9e3b-1f2a3b4c5d6e";
const TOKEN = "header.payload.signature";
const SHOP = "tea-house.myshopify.com";
const [firstExperiment, ...restExperiments] = sample.experiments;
const [firstBlock, ...restBlocks] = sample.blocks;
const liveProfile = {
  ...sample,
  host: { ...sample.host, shopDomain: SHOP },
  experiments: [{ ...firstExperiment!, name: "Live tea pairing test" }, ...restExperiments],
  blocks: [{ ...firstBlock!, heading: "Live matching cups" }, ...restBlocks],
};
const digest = computeProfileDigest(liveProfile);
const baselineBody = {
  source: "live",
  version: 4,
  digest,
  profile: liveProfile,
  canonicalProfile: serializeCanonicalProfile(liveProfile as ConvertProfile),
  applyEnabled: true,
  shopDomain: SHOP,
  tenantId: TENANT,
};
const overviewBody = {
  tenantId: TENANT,
  days: 30,
  currencyCode: "USD",
  activeExperimentsCount: 0,
  incrementalRevenueCents: 0,
  surveyImpressions: 0,
  surveyResponses: 0,
  surveyResponseRate: null,
  experiments: [],
};
const plan = {
  valid: true,
  validationErrors: [],
  hasChanges: false,
  currentDigest: digest,
  desiredDigest: digest,
  summary: { added: 0, updated: 0, removed: 0 },
  changes: [],
};
const auditBody = {
  tenantId: TENANT,
  entries: [
    {
      auditId: "0f8fad5b-d9cb-469f-a165-70867728950e",
      fromVersion: 3,
      toVersion: 4,
      profileDigest: digest,
      actor: "shopify:70123",
      appliedAt: "2026-12-01T10:00:00.000Z",
      summary: { kind: "config_apply", added: 1, updated: 0, removed: 0 },
    },
  ],
};

type Route = (url: string) => Response;
const fetchMock = vi.fn<typeof fetch>();
const idToken = vi.fn(async () => TOKEN);

function serve(routes: Record<string, Route>) {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    const route = Object.entries(routes).find(([prefix]) => url.startsWith(prefix));
    return route ? route[1](url) : new Response("{}", { status: 404 });
  });
}

const ok = (body: unknown) => () => Response.json(body);
const refuse = (status: number, error: string) => () => Response.json({ error }, { status });

beforeEach(() => {
  fetchMock.mockReset();
  idToken.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  (window as unknown as { shopify?: unknown }).shopify = { idToken };
  window.localStorage.clear();
  window.sessionStorage.clear();
});
afterEach(() => {
  delete (window as unknown as { shopify?: unknown }).shopify;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  document.body.innerHTML = "";
});

/** Mounts a node in the admin shell and waits until it has left the loading state. */
async function mount(node: ReactNode): Promise<string> {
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
  for (let i = 0; i < 20 && container.textContent?.includes("Loading store workspace"); i++) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  }
  const html = container.innerHTML;
  act(() => root.unmount());
  return html;
}

const requested = () =>
  fetchMock.mock.calls.map(([input, init]) => ({
    url: String(input),
    authorization: new Headers(init?.headers).get("authorization"),
    credentials: init?.credentials,
  }));

describe("ShopifyWorkspaceLoader", () => {
  it("shows a calm loading state before any data arrives", () => {
    const html = render(<ShopifyWorkspaceLoader page="blocks" />);
    expect(html).toContain("Loading store workspace...");
    expect(html).toContain('role="status"');
    expect(html).not.toContain("Complete the set");
    expect(html.match(/aui-table__skeleton/g)).toHaveLength(9);
    expect(html).toContain("New block");
  });

  it("reads the embedded report and baseline again after a failed read", async () => {
    const view = mounted();
    try {
      serve({
        "/api/config/baseline": ok(baselineBody),
        "/api/analytics/overview": refuse(503, "api_unavailable"),
      });
      view.show(<ShopifyWorkspaceLoader page="overview" days={30} />);
      await settle();
      const retry = [...view.container.querySelectorAll("button")].find(
        (b) => b.textContent === "Try again",
      )!;
      serve({
        "/api/config/baseline": ok(baselineBody),
        "/api/analytics/overview": ok(overviewBody),
      });
      await act(async () => retry.click());
      await settle();
      expect(requested().map((r) => r.url)).toHaveLength(4);
      expect(view.container.textContent).toContain("Live tea pairing test");
    } finally {
      view.unmount();
    }
  });

  it("reloads both embedded reads after a failed promotion on a loaded Overview", async () => {
    const view = mounted();
    try {
      serve({
        "/api/config/baseline": ok(baselineBody),
        "/api/analytics/overview": ok({
          ...overviewBody,
          activeExperimentsCount: 1,
          configVersion: 4,
          configDigest: digest,
          experiments: [
            {
              experimentKey: "checkout-pair",
              name: "Checkout pairings",
              surface: "checkout",
              status: "running",
              controlVariantKey: "control_holdout",
              treatmentVariantKey: "treatment",
              controlExposures: 5000,
              controlConversions: 3200,
              treatmentExposures: 5000,
              treatmentConversions: 3390,
              expectedWeights: [50, 50],
              controlRatePct: 64,
              treatmentRatePct: 67.8,
              liftPp: 3.8,
              ciLowPp: 1.9,
              ciHighPp: 5.6,
              pValue: 0.0001,
              srmPValue: 1,
              srmWarning: false,
              bayesianWinProbability: 0.99,
              guardrailsPassed: true,
              guardrailReasons: [],
              significant: true,
              statusLabel: "Significant",
              aovLiftCents: null,
              aovPValue: null,
            },
          ],
        }),
        "/api/experiments/promote-winner": refuse(503, "api_unavailable"),
      });
      view.show(
        <Shell reportingConfigured workspaceConfigured>
          <ShopifyWorkspaceLoader page="overview" days={30} />
        </Shell>,
      );
      await settle();
      const click = async (label: string) => {
        const button = [...document.querySelectorAll("button")].find(
          (b) => b.textContent === label,
        );
        expect(button, label).toBeDefined();
        await act(async () => button!.click());
        await settle();
      };
      await click("Promote winner");
      await click("Confirm promote");
      expect(view.container.textContent).toContain("Promotion failed");
      await click("Reload results");
      expect(
        requested()
          .map((r) => r.url)
          .filter((url) => !url.includes("promote-winner"))
          .toSorted(),
      ).toEqual([
        "/api/analytics/overview?days=30",
        "/api/analytics/overview?days=30",
        "/api/config/baseline",
        "/api/config/baseline",
      ]);
    } finally {
      view.unmount();
    }
  });

  it("hydrates Overview with the App Bridge token and the live report", async () => {
    serve({
      "/api/config/baseline": ok(baselineBody),
      "/api/analytics/overview": ok(overviewBody),
    });
    const html = await mount(
      <ShopifyWorkspaceLoader page="overview" initialNew={false} days={30} />,
    );
    expect(html).toContain("Live tea pairing test");
    expect(html).not.toContain("Loading store workspace");
    const calls = requested();
    expect(calls.map((call) => call.url).toSorted()).toEqual([
      "/api/analytics/overview?days=30",
      "/api/config/baseline",
    ]);
    for (const call of calls) {
      expect(call.authorization).toBe(`Bearer ${TOKEN}`);
      expect(call.credentials).toBe("omit");
    }
  });

  it("hydrates Blocks from the live baseline", async () => {
    serve({ "/api/config/baseline": ok(baselineBody) });
    const html = await mount(<ShopifyWorkspaceLoader page="blocks" initialNew={false} />);
    expect(html).toContain("Live matching cups");
    expect(html).not.toContain("Complete the set");
    expect(requested().map((call) => call.url)).toEqual(["/api/config/baseline"]);
  });

  it("hydrates the Configuration activity log", async () => {
    serve({
      "/api/config/baseline": ok(baselineBody),
      "/api/config/audit": ok(auditBody),
    });
    const html = await mount(<ShopifyWorkspaceLoader page="config-activity" />);
    expect(html).toContain("Archway staff");
    expect(html).not.toContain("shopify:70123");
    expect(html).toMatch(/<td[^>]*>4<\/td>/);
    expect(html).toContain(SHOP);
  });

  it("hydrates Configuration review with the server's plan for the loaded store", async () => {
    serve({
      "/api/config/baseline": ok(baselineBody),
      "/api/config/plan": ok(plan),
    });
    const html = await mount(<ShopifyWorkspaceLoader page="config" configView="review" />);
    expect(html).toContain("Version 4 is live");
    const calls = requested();
    expect(calls.map((call) => call.url)).toEqual([
      "/api/config/baseline",
      `/api/config/plan?tenantId=${TENANT}`,
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]!.body))).toMatchObject({
      host: { shopDomain: SHOP },
    });
  });

  it.each([
    [401, "unauthorized", "Your Shopify session could not be verified"],
    [403, "forbidden", "This store is not connected to Convert"],
    [503, "shopify_admin_auth_unconfigured", "Shopify Admin sign-in is not configured"],
    [502, "api_unavailable", "The Convert service is temporarily unavailable."],
  ])("fails closed on %i without any sample data", async (status, error, message) => {
    serve({
      "/api/config/baseline": refuse(status, error),
      "/api/analytics/overview": ok(overviewBody),
    });
    const html = await mount(<ShopifyWorkspaceLoader page="overview" initialNew={false} />);
    expect(html).toContain(message);
    if (error === "api_unavailable") {
      expect(html).toMatch(/<button[^>]*>Try again<\/button>/);
      expect(html.match(/Try again/g)).toHaveLength(1);
    }
    expect(html).toContain('role="alert"');
    for (const sampleText of ["Checkout pairings", "Complete the set", "Traffic mismatch"])
      expect(html).not.toContain(sampleText);
  });

  it("names the Shopify dual-credential recovery for a 401 dual_credentials_rejected", async () => {
    expect(recoveryMessage("dual_credentials_rejected", 401, "shopify")).toBe(
      "Your session sent conflicting credentials. Reload Convert from Shopify Admin and try again.",
    );
    serve({
      "/api/config/baseline": refuse(401, "dual_credentials_rejected"),
      "/api/analytics/overview": ok(overviewBody),
    });
    const html = await mount(<ShopifyWorkspaceLoader page="overview" initialNew={false} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain(
      "Your session sent conflicting credentials. Reload Convert from Shopify Admin and try again.",
    );
    expect(html).not.toContain("Your Shopify session could not be verified");
    expect(html).not.toContain("Live tea pairing test");
  });

  it("refuses an answer about another store", async () => {
    serve({
      "/api/config/baseline": ok(baselineBody),
      "/api/analytics/overview": ok({
        ...overviewBody,
        tenantId: "7d1a3b1e-4c53-4b0a-9d0e-0b1f7a0c9a11",
      }),
    });
    const html = await mount(<ShopifyWorkspaceLoader page="overview" initialNew={false} />);
    expect(html).toContain('role="alert"');
    expect(html).not.toContain("Live tea pairing test");
  });

  it("refuses to load outside Shopify Admin and never calls the API", async () => {
    delete (window as unknown as { shopify?: unknown }).shopify;
    serve({ "/api/config/baseline": ok(baselineBody) });
    const html = await mount(<ShopifyWorkspaceLoader page="blocks" initialNew={false} />);
    expect(html).toContain("Reopen Convert to load the workspace or renew your Shopify session.");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(html).not.toContain("Live matching cups");
  });
});

describe("server pages on a Shopify Admin document load", () => {
  const pages: [string, () => Promise<ReactNode>][] = [
    ["Overview", () => Dashboard({ searchParams: Promise.resolve({}) })],
    ["Offer rules", () => Rulesets({ searchParams: Promise.resolve({}) })],
    ["Blocks", () => Blocks({ searchParams: Promise.resolve({}) })],
    ["Promos", () => Promos({ searchParams: Promise.resolve({}) })],
    ["Surveys", () => Surveys({ searchParams: Promise.resolve({}) })],
    ["Landing pages", () => Landing({ searchParams: Promise.resolve({}) })],
    ["Publish", () => ConfigPage({ searchParams: Promise.resolve({}) })],
    ["Activity", () => ConfigPage({ searchParams: Promise.resolve({ view: "activity" }) })],
  ];

  it("renders the client loader, not a 401, when the navigation carries no Authorization", async () => {
    vi.stubEnv("CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED", "true");
    vi.stubEnv("CONVERT_SHOPIFY_API_KEY", "0123456789abcdef0123456789abcdef");
    vi.stubEnv("CONVERT_SHOPIFY_API_SECRET", "shopify-app-secret-" + "s".repeat(24));
    vi.stubEnv("CONVERT_API_URL", "https://api.example.org");
    headerMock.mockResolvedValue(new Headers());
    for (const [title, page] of pages) {
      const html = render(await page());
      expect(html, title).toContain(`<h1>${title}</h1>`);
      expect(html, title).toContain("Loading store workspace...");
      expect(html, title).not.toContain('role="alert"');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps server rendering when the request carries a credential, and when the flag is off", async () => {
    vi.stubEnv("CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED", "true");
    vi.stubEnv("CONVERT_SHOPIFY_API_KEY", "0123456789abcdef0123456789abcdef");
    vi.stubEnv("CONVERT_SHOPIFY_API_SECRET", "shopify-app-secret-" + "s".repeat(24));
    headerMock.mockResolvedValue(new Headers({ authorization: "Bearer not-a-session-token" }));
    const signedIn = render(await Blocks({ searchParams: Promise.resolve({}) }));
    expect(signedIn).not.toContain("Loading store workspace");
    expect(signedIn).toContain('role="alert"');

    vi.stubEnv("CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED", "false");
    vi.stubEnv("CONVERT_API_URL", undefined);
    vi.stubEnv("CONVERT_CONFIG_APPLY_URL", undefined);
    vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", undefined);
    vi.stubEnv("CONSOLE_OIDC_ENABLED", undefined);
    headerMock.mockResolvedValue(new Headers());
    const preview = render(await Blocks({ searchParams: Promise.resolve({}) }));
    expect(preview).not.toContain("Loading store workspace");
    expect(preview).toContain("Complete the set");
  });
});

/** Lets pending promises and the effects they trigger run. */
async function settle() {
  for (let i = 0; i < 5; i++)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

/** Holds every request open until the test answers it, in any order. */
function hold() {
  const pending: { url: string; answer: (body: unknown) => void }[] = [];
  fetchMock.mockImplementation(
    (input) =>
      new Promise<Response>((resolve) =>
        pending.push({ url: String(input), answer: (body) => resolve(Response.json(body)) }),
      ),
  );
  /** Answers the oldest open request whose URL starts with `prefix`. */
  const answer = async (prefix: string, body: unknown) => {
    await settle();
    const index = pending.findIndex((request) => request.url.startsWith(prefix));
    expect(index, `an open ${prefix} request`).toBeGreaterThanOrEqual(0);
    pending.splice(index, 1)[0]!.answer(body);
    await settle();
  };
  return { answer };
}

/** Records the DOM as committed with the props, before any effect of that commit can correct it. */
function Probe({ onCommit }: { onCommit: () => void }) {
  useLayoutEffect(onCommit);
  return null;
}

/**
 * A root whose `show` rerenders the same loader instance and returns the text committed in that very
 * frame: what the merchant sees before the loader's own effects run.
 */
function mounted() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let frame = "";
  const record = () => {
    frame = container.textContent ?? "";
  };
  return {
    container,
    show: (node: ReactNode) => {
      act(() =>
        root.render(
          <>
            {node}
            <Probe onCommit={record} />
          </>,
        ),
      );
      return frame;
    },
    unmount: () => act(() => root.unmount()),
  };
}

const named = (name: string) => ({
  ...baselineBody,
  profile: {
    ...liveProfile,
    experiments: [{ ...firstExperiment!, name }, ...restExperiments],
  },
});

describe("ShopifyWorkspaceLoader across navigation", () => {
  it("never shows an earlier reporting window under a new one", async () => {
    const { answer } = hold();
    const view = mounted();
    view.show(<ShopifyWorkspaceLoader page="overview" initialNew={false} days={7} />);
    await answer("/api/config/baseline", named("Seven day test"));
    await answer("/api/analytics/overview?days=7", { ...overviewBody, days: 7 });
    expect(view.container.textContent).toContain("Seven day test");

    // Same component instance, new selection: the 7-day result must disappear at once.
    const frame = view.show(
      <ShopifyWorkspaceLoader page="overview" initialNew={false} days={30} />,
    );
    expect(frame).toContain("Loading store workspace");
    expect(frame).not.toContain("Seven day test");
    expect(view.container.textContent).not.toContain("Seven day test");

    // Switching again before the 30-day answer lands, then answering the abandoned request late.
    view.show(<ShopifyWorkspaceLoader page="overview" initialNew={false} days={90} />);
    await answer("/api/config/baseline", named("Thirty day test"));
    await answer("/api/analytics/overview?days=30", overviewBody);
    expect(view.container.textContent).toContain("Loading store workspace");
    expect(view.container.textContent).not.toContain("Thirty day test");

    await answer("/api/config/baseline", named("Ninety day test"));
    await answer("/api/analytics/overview?days=90", { ...overviewBody, days: 90 });
    await settle();
    expect(view.container.textContent).toContain("Ninety day test");
    expect(view.container.textContent).not.toMatch(/Seven day test|Thirty day test/);
    view.unmount();
  });

  it("never flashes an earlier result when navigation returns to it while another is pending", async () => {
    const { answer } = hold();
    const view = mounted();
    view.show(<ShopifyWorkspaceLoader page="overview" initialNew={false} days={7} />);
    await answer("/api/config/baseline", named("Seven day test"));
    await answer("/api/analytics/overview?days=7", { ...overviewBody, days: 7 });
    expect(view.container.textContent).toContain("Seven day test");

    // A -> B: the 30-day load is still pending.
    const toB = view.show(<ShopifyWorkspaceLoader page="overview" initialNew={false} days={30} />);
    expect(toB).toContain("Loading store workspace");
    await settle();

    // B -> A before B answers: a fresh 7-day load, never the retained 7-day result.
    const backToA = view.show(
      <ShopifyWorkspaceLoader page="overview" initialNew={false} days={7} />,
    );
    expect(backToA).toContain("Loading store workspace");
    expect(backToA).not.toContain("Seven day test");
    await settle();
    expect(view.container.textContent).toContain("Loading store workspace");
    expect(view.container.textContent).not.toContain("Seven day test");

    // The abandoned 30-day answers land late and are ignored.
    await answer("/api/config/baseline", named("Thirty day test"));
    await answer("/api/analytics/overview?days=30", overviewBody);
    expect(view.container.textContent).toContain("Loading store workspace");
    expect(view.container.textContent).not.toMatch(/Seven day test|Thirty day test/);

    await answer("/api/config/baseline", named("Fresh seven day test"));
    await answer("/api/analytics/overview?days=7", { ...overviewBody, days: 7 });
    expect(view.container.textContent).toContain("Fresh seven day test");
    expect(view.container.textContent).not.toContain("Thirty day test");
    view.unmount();
  });

  it("never renders Configuration review without its plan after visiting Activity", async () => {
    const { answer } = hold();
    const view = mounted();
    view.show(<ShopifyWorkspaceLoader page="config" configView="review" />);
    await answer("/api/config/baseline", baselineBody);
    await answer("/api/config/plan", plan);
    expect(view.container.textContent).toContain("Version 4 is live");

    // What /config?view=activity passes: the page changes, configView stays "review".
    const toActivity = view.show(
      <ShopifyWorkspaceLoader page="config-activity" configView="review" />,
    );
    expect(toActivity).toContain("Loading store workspace");
    expect(toActivity).not.toContain("Review changes");
    await answer("/api/config/baseline", baselineBody);
    await answer("/api/config/audit", auditBody);
    expect(view.container.textContent).toContain("Archway staff");

    // Back to Review: the activity result (which has no plan) must not reach ConfigReviewView.
    const toReview = view.show(<ShopifyWorkspaceLoader page="config" configView="review" />);
    expect(toReview).toContain("Loading store workspace");
    expect(toReview).not.toContain("Archway staff");
    await answer("/api/config/baseline", baselineBody);
    await answer("/api/config/plan", plan);
    expect(view.container.textContent).toContain("Version 4 is live");

    // Review to Source reloads too, rather than reusing a result for another selection.
    expect(view.show(<ShopifyWorkspaceLoader page="config" configView="source" />)).toContain(
      "Loading store workspace",
    );
    view.unmount();
  });
});

describe("ShopifyWorkspaceLoader query hydration", () => {
  it("opens the editor for ?edit=", async () => {
    serve({ "/api/config/baseline": ok(baselineBody) });
    const html = await mount(
      <ShopifyWorkspaceLoader page="blocks" initialEditKey={firstBlock!.key} />,
    );
    expect(html).not.toContain("Loading store workspace");
    expect(html).toContain('value="Live matching cups"');
  });

  it("opens a blank editor for ?new=1", async () => {
    serve({ "/api/config/baseline": ok(baselineBody) });
    const html = await mount(<ShopifyWorkspaceLoader page="blocks" initialNew />);
    expect(html).toContain("New block</h1>");
    expect(html).not.toContain('value="Live matching cups"');
  });

  it("prefills the planned visitor count in the embedded editor", async () => {
    serve({ "/api/config/baseline": ok(baselineBody) });
    const html = await mount(
      <ShopifyWorkspaceLoader page="overview" initialNew plannedVisitors="49777" days={30} />,
    );
    expect(html).toContain('value="49777"');
    expect(requested().map((call) => call.url)).toEqual(["/api/config/baseline"]);
  });

  it("skips the report while editing on Overview", async () => {
    serve({
      "/api/config/baseline": ok(baselineBody),
      "/api/analytics/overview": ok(overviewBody),
    });
    await mount(
      <ShopifyWorkspaceLoader page="overview" initialEditKey={firstExperiment!.key} days={30} />,
    );
    expect(requested().map((call) => call.url)).toEqual(["/api/config/baseline"]);
  });

  it("opens Source JSON for ?view=source", async () => {
    serve({
      "/api/config/baseline": ok(baselineBody),
      "/api/config/plan": ok(plan),
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(<ShopifyWorkspaceLoader page="config" configView="source" />),
    );
    for (let i = 0; i < 20 && container.querySelector("textarea") === null; i++)
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(container.querySelector("textarea")?.value).toBe(baselineBody.canonicalProfile);
    act(() => root.unmount());
  });

  it("plans compact JSON while Source JSON shows the indented canonical text", async () => {
    serve({
      "/api/config/baseline": ok(baselineBody),
      "/api/config/plan": ok(plan),
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(<ShopifyWorkspaceLoader page="config" configView="source" />),
    );
    for (let i = 0; i < 20 && container.querySelector("textarea") === null; i++)
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(container.querySelector("textarea")?.value).toBe(baselineBody.canonicalProfile);
    expect(baselineBody.canonicalProfile).toContain('\n  "');

    const [url, init] = fetchMock.mock.calls[1]!;
    expect(String(url)).toBe(`/api/config/plan?tenantId=${TENANT}`);
    const body = String(init!.body);
    // No pretty-printing, so a profile whose indented text tops the request limit still fits.
    expect(body).not.toMatch(/\n|": |, "|\{ |^\s/);
    const parsed = parseConvertProfile(liveProfile);
    if (!parsed.ok) throw new Error("the live profile must parse");
    expect(body).toBe(JSON.stringify(parsed.value));
    expect(body.length).toBeLessThan(baselineBody.canonicalProfile.length);
    act(() => root.unmount());
  });
});

/** The same profile with every object's keys reversed, so it is not in canonical order. */
const reversed = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.toReversed().map(reversed)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .toReversed()
            .map(([key, item]) => [key, reversed(item)]),
        )
      : value;

describe("Source JSON parity with server rendering", () => {
  const pilot = JSON.parse(
    readFileSync(
      join(import.meta.dirname, "../../../examples/merchant-pilot.convert-profile.json"),
      "utf8",
    ),
  ) as Record<string, unknown>;
  const stored = {
    schemaVersion: pilot["schemaVersion"],
    ...(reversed(pilot) as Record<string, unknown>),
  };

  it("loads byte-for-byte the canonical text the server renders", async () => {
    const parsed = parseConvertProfile(stored);
    if (!parsed.ok) throw new Error("the pilot profile must parse");
    const ssr = serializeCanonicalProfile(parsed.value);
    // The fixture really is out of canonical order, so a client re-serialization would differ.
    expect(Object.keys(stored)[0]).toBe("schemaVersion");
    expect(`${JSON.stringify(parsed.value, null, 2)}\n`).not.toBe(ssr);

    // The real baseline route, answering for a gateway tenant from a stored, out-of-order profile.
    vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
    vi.stubEnv("CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED", "false");
    vi.stubEnv("CONVERT_API_URL", "https://api.example.org");
    vi.stubEnv("CONVERT_CONFIG_APPLY_URL", undefined);
    vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", undefined);
    vi.stubEnv("CONVERT_TENANT_ID", TENANT);
    fetchMock.mockResolvedValueOnce(
      Response.json({
        tenantId: TENANT,
        version: 9,
        digest: computeProfileDigest(parsed.value),
        profile: stored,
      }),
    );
    const response = await baselineRoute(
      new Request("https://admin.example.org/api/config/baseline", {
        headers: { authorization: "Bearer gateway-token" },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body["canonicalProfile"]).toBe(ssr);

    fetchMock.mockReset();
    serve({
      "/api/config/baseline": ok(body),
      "/api/config/plan": ok({
        ...plan,
        currentDigest: body["digest"],
        desiredDigest: body["digest"],
      }),
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(<ShopifyWorkspaceLoader page="config" configView="source" />),
    );
    for (let i = 0; i < 20 && container.querySelector("textarea") === null; i++)
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(container.querySelector("textarea")?.value).toBe(ssr);
    // The plan carries the same profile as compact JSON, not the indented canonical text.
    const planned = String(fetchMock.mock.calls[1]![1]!.body);
    expect(planned).not.toContain("\n");
    expect(JSON.parse(planned)).toEqual(parsed.value);
    act(() => root.unmount());
  });

  it("fails closed when the baseline omits the canonical text", async () => {
    const { canonicalProfile: _omitted, ...withoutCanonical } = baselineBody;
    serve({
      "/api/config/baseline": ok(withoutCanonical),
      "/api/config/plan": ok(plan),
    });
    const html = await mount(<ShopifyWorkspaceLoader page="config" configView="review" />);
    expect(html).toContain('role="alert"');
    expect(html).not.toContain("Review changes");
    expect(requested().map((call) => call.url)).toEqual(["/api/config/baseline"]);
  });
});

/** Console OIDC and Shopify Admin session auth both enabled. */
function bothOn() {
  vi.stubEnv("CONSOLE_OIDC_ENABLED", "true");
  vi.stubEnv("CONSOLE_OIDC_ISSUER", "http://127.0.0.1:9");
  vi.stubEnv("CONSOLE_OIDC_AUDIENCE", "https://console.example.org/api");
  vi.stubEnv("CONSOLE_OIDC_CLIENT_ID", "archway-console");
  vi.stubEnv(
    "CONSOLE_OIDC_STORE_BINDINGS_JSON",
    JSON.stringify([{ orgId: "org-1", storeId: "store-1", tenantId: TENANT }]),
  );
  vi.stubEnv("CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED", "true");
  vi.stubEnv("CONVERT_SHOPIFY_API_KEY", "0123456789abcdef0123456789abcdef");
  vi.stubEnv("CONVERT_SHOPIFY_API_SECRET", "shopify-app-secret-" + "s".repeat(24));
  vi.stubEnv("CONVERT_API_URL", "https://api.example.org");
}

describe("Console OIDC and Shopify Admin auth together on a document load", () => {
  it("hands a headerless Shopify navigation to the client loader", async () => {
    bothOn();
    headerMock.mockResolvedValue(new Headers());
    for (const page of [
      () => Blocks({ searchParams: Promise.resolve({}) }),
      () => ConfigPage({ searchParams: Promise.resolve({}) }),
    ]) {
      const html = render(await page());
      expect(html).toContain("Loading store workspace...");
      expect(html).not.toContain('role="alert"');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("server-renders a Console navigation that carries a bearer token", async () => {
    bothOn();
    headerMock.mockResolvedValue(new Headers({ authorization: "Bearer console.token.value" }));
    for (const page of [
      () => Blocks({ searchParams: Promise.resolve({}) }),
      () => ConfigPage({ searchParams: Promise.resolve({}) }),
    ]) {
      const html = render(await page());
      expect(html).not.toContain("Loading store workspace");
      // The unverifiable Console token is refused, and never answered with sample data.
      expect(html).toMatch(/role="alert"|The live profile is unavailable/);
      for (const sampleText of ["Complete the set", "Checkout pairings"])
        expect(html).not.toContain(sampleText);
    }
  });
});
