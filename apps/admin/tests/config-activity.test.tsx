import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup as render } from "react-dom/server";

const headerMock = vi.hoisted(() => vi.fn<() => Promise<Headers>>());
vi.mock("next/headers", () => ({ headers: headerMock }));
vi.mock("next/navigation", () => ({ usePathname: () => "/config" }));

import { computeProfileDigest } from "@archwayai/convert-config";
import { GET } from "../src/app/api/config/audit/route";
import Config from "../src/app/config/page";
import { configAuditApi, loadConfigAudit } from "../src/plan";
import { sample } from "../src/sample";

const T1 = "2addbd77-1599-4bd3-953b-24a2e136b818";
const T2 = "7d1a3b1e-4c53-4b0a-9d0e-0b1f7a0c9a11";
const API = "https://api.example.org/base";
const token = "Bearer gateway-token";
const digest = "a".repeat(64);
const fetchMock = vi.fn<typeof fetch>();

const entry = (over: Record<string, unknown> = {}) => ({
  auditId: "0199c0de-0000-7000-8000-000000000001",
  fromVersion: 6,
  toVersion: 7,
  profileDigest: digest,
  actor: "console:user-1",
  appliedAt: "2026-12-01T15:04:05.000Z",
  summary: { kind: "config_apply", added: 1, updated: 2, removed: 0 },
  ...over,
});
const promotion = {
  kind: "promote_winner",
  experimentKey: "checkout-pair",
  winnerVariantKey: "treatment",
  force: false,
  days: 30,
};

let audit: () => Response | Promise<Response>;
const live = (entries: unknown[], tenantId: string = T1) => {
  audit = () => Response.json({ tenantId, entries });
};
const auditCalls = () =>
  fetchMock.mock.calls.filter(([url]) => String(url).includes("/v1/config/audit"));

beforeEach(() => {
  vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
  vi.stubEnv("CONVERT_API_URL", API);
  vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", undefined);
  vi.stubEnv("CONVERT_CONFIG_APPLY_URL", undefined);
  vi.stubEnv("CONVERT_TENANT_ID", T1);
  vi.stubGlobal("fetch", fetchMock);
  headerMock.mockResolvedValue(new Headers({ authorization: token }));
  live([entry()]);
  fetchMock.mockImplementation(async (input) =>
    String(input).includes("/v1/config/audit")
      ? audit()
      : Response.json({
          tenantId: T1,
          version: 7,
          digest: computeProfileDigest(sample),
          profile: sample,
        }),
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

const page = async (view?: string) =>
  render(await Config(view ? { searchParams: Promise.resolve({ view }) } : {}));
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const preview = () => {
  vi.stubEnv("CONVERT_API_URL", undefined);
  vi.stubEnv("CONVERT_TENANT_ID", undefined);
};

describe("audit endpoint", () => {
  it("sits next to whichever configuration endpoint is set, or fails closed", () => {
    expect(configAuditApi()?.audit).toBe(`${API}/v1/config/audit`);
    vi.stubEnv("CONVERT_CONFIG_APPLY_URL", "https://apply.example.org/v1/config/apply");
    expect(configAuditApi()?.audit).toBe("https://apply.example.org/v1/config/audit");
    vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", "https://export.example.org/v1/config/export");
    expect(configAuditApi()?.audit).toBe("https://export.example.org/v1/config/audit");
    vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", "https://export.example.org/profile");
    expect(configAuditApi()).toBeNull();
  });
});

describe("loadConfigAudit", () => {
  it("previews only when nothing live is configured", async () => {
    preview();
    expect(await loadConfigAudit(null)).toEqual({ source: "preview" });
    // Half configured still counts as live, so it fails instead.
    vi.stubEnv("CONVERT_API_URL", API);
    expect(await loadConfigAudit(token)).toEqual({
      source: "error",
      status: 503,
      error: "api_unconfigured",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks for the configured store with the caller's credential", async () => {
    expect(await loadConfigAudit(token, undefined, 5)).toEqual({
      source: "live",
      tenantId: T1,
      entries: [entry()],
    });
    const [url, init] = auditCalls()[0]!;
    expect(String(url)).toBe(`${API}/v1/config/audit?tenantId=${T1}&limit=5`);
    expect(init).toMatchObject({ method: "GET", cache: "no-store", redirect: "error" });
    expect(await loadConfigAudit(null)).toMatchObject({ status: 401, error: "unauthorized" });
  });
});

const call = (query = "") =>
  GET(
    new Request(`https://console.example.org/api/config/audit${query}`, {
      headers: { authorization: token },
    }),
  );

describe("GET /api/config/audit", () => {
  it("returns only the documented fields", async () => {
    live([
      entry({
        secret: "leaky",
        summary: { ...promotion, liftPp: 3.2, note: "leaky" },
      }),
    ]);
    const response = await call();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      tenantId: T1,
      entries: [entry({ summary: promotion })],
    });
  });

  it.each(["0", "51", "abc", "-1", "", "05"])("refuses limit=%s", async (limit) => {
    const response = await call(`?limit=${limit}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ["another store", () => live([entry()], T2)],
    ["more rows than asked for", () => live([entry(), entry()])],
    ["an unknown kind", () => live([entry({ summary: { kind: "other" } })])],
    ["a malformed digest", () => live([entry({ profileDigest: "abc" })])],
    ["a malformed time", () => live([entry({ appliedAt: "yesterday" })])],
    ["an impossible date", () => live([entry({ appliedAt: "2026-02-30T00:00:00.000Z" })])],
    [
      "a malformed experiment",
      () => live([entry({ summary: { ...promotion, experimentKey: "Bad Key!" } })]),
    ],
    [
      "a malformed winner",
      () => live([entry({ summary: { ...promotion, winnerVariantKey: "../x" } })]),
    ],
    ["no list", () => (audit = () => Response.json({ tenantId: T1 }))],
    ["an outage", () => (audit = () => Response.json({ error: "leaky" }, { status: 500 }))],
    ["a network failure", () => (audit = () => Promise.reject(new Error("leaky")))],
  ])("answers 502 for %s", async (_name, setup) => {
    setup();
    const response = await call("?limit=1");
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "api_unavailable" });
  });
});

describe("/config?view=activity", () => {
  it("lists publishes and promotions in plain words", async () => {
    live([
      entry({ toVersion: 9, fromVersion: 8, summary: promotion }),
      entry({ auditId: "0199c0de-0000-7000-8000-000000000002" }),
      entry({
        auditId: "0199c0de-0000-7000-8000-000000000003",
        summary: { kind: "config_apply", added: 0, updated: 0, removed: 0 },
      }),
      entry({
        auditId: "0199c0de-0000-7000-8000-000000000004",
        actor: "redacted",
        profileDigest: "redacted",
        summary: { kind: "redacted" },
      }),
    ]);
    const html = await page("activity");
    const copy = text(html);
    expect(copy).toMatch(
      /Promoted experiment winner.*Version 8 to version 9.*Winner treatment for checkout-pair/,
    );
    expect(copy).toMatch(/Published store settings.*Version 6 to version 7.*1 added, 2 updated /);
    expect(copy).not.toContain("0 removed");
    for (const line of [
      "No field changes",
      "Redacted after store uninstall",
      "console:user-1",
      "Dec 1, 2026, 3:04 PM UTC",
      "example.myshopify.com",
    ])
      expect(copy).toContain(line);
    expect(html.match(/<details class="technical">/g)).toHaveLength(4);
    expect(html).toContain(`<code>${digest}</code>`);
    expect(copy).not.toMatch(/[–— →]/);
    expect(html).not.toMatch(/<button|<form|<textarea|Sample data/);
    expect(html).toMatch(/<a aria-current="page" href="\/config\?view=activity">Activity<\/a>/);
  });

  it("says when nothing has been published", async () => {
    live([]);
    expect(text(await page("activity"))).toContain("No published changes recorded yet.");
  });

  it.each([
    [500, undefined, "Could not reach Convert right now."],
    [401, undefined, "Your session expired."],
    [403, "store_selection_required", "Select a store in Archway Console"],
    [422, undefined, "an entry may contain private data"],
  ])("explains an upstream %i without falling back to the sample", async (status, error, copy) => {
    audit = () => Response.json({ error: error ?? "leaky" }, { status });
    const html = await page("activity");
    expect(html).toContain('class="warning" role="alert"');
    expect(text(html)).toContain(copy);
    expect(html).not.toMatch(/leaky|Sample data|No published changes/);
  });

  it("explains what the log is for in preview", async () => {
    preview();
    const html = await page("activity");
    expect(text(html)).toContain(
      "Activity log records live store publishes and winner promotions. Connect a live store to view history.",
    );
    expect(html).toContain("Sample data");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never loads the log on the other views", async () => {
    for (const view of [undefined, "source", "other"]) {
      const html = await page(view);
      expect(html).toMatch(/<a aria-current="page" href="\/config">Review and publish<\/a>/);
      expect(html).toContain('<a href="/config?view=activity">Activity</a>');
      expect(html).not.toContain("Activity log");
      expect(html.includes("<details open")).toBe(view === "source");
    }
    expect(auditCalls()).toEqual([]);
  });
});
