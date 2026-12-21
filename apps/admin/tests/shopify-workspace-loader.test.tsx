// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const headerMock = vi.hoisted(() => vi.fn<() => Promise<Headers>>());
vi.mock("next/headers", () => ({ headers: headerMock }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push() {}, replace() {}, refresh() {} }),
}));
// The config package loads the database migrator, which cannot start in a browser environment.
vi.mock("../../../packages/db/dist/migrate.js", () => ({}));

import { computeProfileDigest } from "@archwayai/convert-config";
import Blocks from "../src/app/blocks/page";
import ConfigPage from "../src/app/config/page";
import Landing from "../src/app/landing-pages/page";
import Dashboard from "../src/app/page";
import Promos from "../src/app/promos/page";
import Rulesets from "../src/app/rulesets/page";
import Shell from "../src/app/shell";
import { ShopifyWorkspaceLoader } from "../src/app/shopify-workspace-loader";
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
    expect(html).toContain("shopify:70123");
    expect(html).toContain("Version 3 to version 4");
    expect(html).toContain(SHOP);
  });

  it("hydrates Configuration review with the server's plan for the loaded store", async () => {
    const plan = {
      valid: true,
      validationErrors: [],
      hasChanges: false,
      currentDigest: digest,
      desiredDigest: digest,
      summary: { added: 0, updated: 0, removed: 0 },
      changes: [],
    };
    serve({
      "/api/config/baseline": ok(baselineBody),
      "/api/config/plan": ok(plan),
    });
    const html = await mount(<ShopifyWorkspaceLoader page="config" configView="review" />);
    expect(html).toContain("Review and publish changes to version 4");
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
    [502, "api_unavailable", "Could not reach Convert right now"],
  ])("fails closed on %i without any sample data", async (status, error, message) => {
    serve({
      "/api/config/baseline": refuse(status, error),
      "/api/analytics/overview": ok(overviewBody),
    });
    const html = await mount(<ShopifyWorkspaceLoader page="overview" initialNew={false} />);
    expect(html).toContain(message);
    expect(html).toContain('role="alert"');
    for (const sampleText of ["Checkout pairings", "Complete the set", "Traffic mismatch"])
      expect(html).not.toContain(sampleText);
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
    expect(html).toContain("Open Convert from Shopify Admin to load this workspace.");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(html).not.toContain("Live matching cups");
  });
});

describe("server pages on a Shopify Admin document load", () => {
  const pages: [string, () => Promise<ReactNode>][] = [
    ["Overview", () => Dashboard({ searchParams: Promise.resolve({}) })],
    ["Rulesets", () => Rulesets({ searchParams: Promise.resolve({}) })],
    ["Blocks", () => Blocks({ searchParams: Promise.resolve({}) })],
    ["Promos", () => Promos({ searchParams: Promise.resolve({}) })],
    ["Surveys", () => Surveys({ searchParams: Promise.resolve({}) })],
    ["Landing pages", () => Landing({ searchParams: Promise.resolve({}) })],
    ["Configuration", () => ConfigPage({ searchParams: Promise.resolve({}) })],
    ["Configuration", () => ConfigPage({ searchParams: Promise.resolve({ view: "activity" }) })],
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
