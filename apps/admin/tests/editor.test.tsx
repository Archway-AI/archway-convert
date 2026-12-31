// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { computeProfileDigest, serializeCanonicalProfile } from "@archwayai/convert-config";
import Page from "../src/app/config/page";
import { ConfigView } from "../src/app/config/view";
import { PlanChanges, changeLines } from "../src/app/config/plan-changes";
import {
  fetchBaseline,
  isLocked,
  publishProfile,
  submitApply,
  submitPlan,
} from "../src/app/config/model";
import { review } from "../src/plan";
import { sample } from "../src/sample";

// The config package loads the database migrator, which cannot start in a browser environment.
vi.mock("../../../packages/db/dist/migrate.js", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const digest = "b".repeat(64);
const next = "c".repeat(64);
const text = serializeCanonicalProfile(sample);

function respond(body: unknown, status = 200) {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json(body, { status }));
  vi.stubGlobal("fetch", send);
  return send;
}

it("applies against the tracked version and digest with same-origin credentials", async () => {
  const send = respond({ applied: true, noOp: false, dryRun: false, version: 8, digest: next });
  const outcome = await submitApply(text, { version: 7, digest });
  const [url, init] = send.mock.calls[0]!;
  expect(url).toBe("/api/config/apply");
  expect(init).toMatchObject({ method: "POST", credentials: "same-origin" });
  expect(JSON.parse(String(init?.body))).toEqual({
    profile: JSON.parse(text),
    expectedVersion: 7,
    expectedDigest: digest,
  });
  expect(outcome).toEqual({
    ok: true,
    tracked: { version: 8, digest: next },
    message: "Changes applied. Version 8 is live.",
  });
});

it("tracks a no-op apply without inventing a new version", async () => {
  respond({ applied: false, noOp: true, dryRun: false, version: 7, digest });
  expect(await submitApply(text, { version: 7, digest })).toEqual({
    ok: true,
    tracked: { version: 7, digest },
    message: "No changes to publish. Version 7 is current.",
  });
});

it("explains how to sign in, conflicts and outages", async () => {
  respond({ error: "Sign in to publish changes." }, 401);
  expect(await submitApply(text, { version: 7, digest })).toEqual({
    ok: false,
    message: "Sign in through Archway Console to publish changes.",
  });
  const conflict = "Configuration changed since this draft was loaded. Refresh and review again.";
  respond({ error: conflict }, 409);
  expect(await submitApply(text, { version: 7, digest })).toEqual({ ok: false, message: conflict });
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockRejectedValue(new TypeError("offline")));
  expect(await submitApply(text, { version: 7, digest })).toEqual({
    ok: false,
    message: "Unable to confirm changes. Check the current profile before retrying.",
  });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockResolvedValue(new Response("<html>", { status: 502 })),
  );
  expect(await submitApply(text, { version: 7, digest })).toMatchObject({ ok: false });
});

it("plans with same-origin credentials", async () => {
  const plan = review(sample);
  const send = respond(plan);
  expect(await submitPlan(text, new AbortController().signal)).toEqual({ ok: true, plan });
  expect(send.mock.calls[0]![1]).toMatchObject({ method: "POST", credentials: "same-origin" });
});

it("keeps the editor unlocked once an apply settles", () => {
  expect(isLocked({ status: "applying" })).toBe(true);
  expect(isLocked({ status: "applied", message: "Changes applied." })).toBe(false);
  expect(isLocked({ status: "error", message: "Conflict" })).toBe(false);
});

it("renders the sample baseline as a disabled preview", () => {
  const markup = renderToStaticMarkup(
    <ConfigView
      baseline={{
        source: "sample",
        version: 1,
        digest: computeProfileDigest(sample),
        profile: sample,
        applyEnabled: false,
        notice: "Sign in through Archway Console to load the live profile.",
      }}
    />,
  );
  expect(markup).toContain("<textarea");
  expect(markup).toContain("convert-profile.json");
  expect(markup).toContain("Sample data");
  expect(markup).toContain("Sign in through Archway Console");
  expect(markup).toContain("<p>Connect a live store to publish changes.</p>");
  expect(markup).toContain(review(sample).desiredDigest);
  expect(markup).toMatch(/<button[^>]+disabled[^>]*>Publish<\/button>/);
  expect(markup).toMatch(/data-variant="secondary"[^>]*>Validate</);
  expect(markup).toMatch(/data-variant="secondary"[^>]*>Review changes</);
  expect(markup).toMatch(/<code class="digest">[a-f0-9]{64}<\/code>/);
});

it("renders the live baseline version", () => {
  const markup = renderToStaticMarkup(
    <ConfigView
      baseline={{ source: "live", version: 7, digest, profile: sample, applyEnabled: true }}
    />,
  );
  expect(markup).toContain("Never add passwords, API keys, or customer data.");
  // Nothing has changed yet, so there is nothing to count.
  expect(markup).toContain("Your store settings are up to date.");
  expect(markup).not.toMatch(/\d+ (added|updated|removed)/);
  expect(markup).not.toContain("<p>Publishing is turned off in this environment.</p>");
  expect(markup).not.toContain("Connect a live store to publish changes.");
});

it("never asks a connected read-only store to connect", () => {
  const markup = renderToStaticMarkup(<ConfigView baseline={{ ...live, applyEnabled: false }} />);
  expect(markup).toContain("<p>Publishing is turned off in this environment.</p>");
  expect(markup).not.toContain("Connect a live store to publish changes.");
});

const live = { source: "live", version: 7, digest, profile: sample, applyEnabled: true } as const;

it("shows validity next to the file controls", () => {
  const html = renderToStaticMarkup(<ConfigView baseline={live} initialView="transfer" />);
  expect(html).toMatch(/These settings are valid<.*?>Validate<.*?>Review changes</s);
  expect(html).not.toContain("Your store settings are up to date.");
});
it("offers Source JSON beside the guided builders", () => {
  const markup = renderToStaticMarkup(<ConfigView baseline={live} />);
  const order = [">Change plan<", ">Guided builders<", 'id="profile"'].map((s) =>
    markup.indexOf(s),
  );
  expect(order.every((at) => at > 0)).toBe(true);
  expect(order).toEqual(order.toSorted((a, b) => a - b));
  expect(markup).toMatch(/Source JSON<\/button>.*?Proposed SHA-256 <code class="digest">/s);
  expect(markup).not.toContain("<span>Source JSON</span>");
});

const renderPage = async (view?: string) =>
  renderToStaticMarkup(
    await Page({ searchParams: Promise.resolve(view === undefined ? {} : { view }) }),
  );

it("opens source JSON for ?view=source only", async () => {
  vi.stubEnv("CONVERT_API_URL", undefined);
  vi.stubEnv("CONVERT_CONFIG_APPLY_URL", undefined);
  vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", undefined);
  expect(await renderPage("source")).toMatch(/Hide Source JSON<\/button>/);
  for (const view of [undefined, "other"])
    expect(await renderPage(view)).not.toContain("<details open");
});

const changed = (path: string, before: string, after: string) =>
  `<li><strong>${path}</strong><dl class="change-values">` +
  `<div><dt>Before</dt><dd>${before}</dd></div><div><dt>After</dt><dd>${after}</dd></div></dl></li>`;

it("renders readable before and after values", () => {
  const [bar] = sample.promoPlacements!;
  const [survey] = sample.surveys;
  const current = {
    ...sample,
    promoPlacements: [
      { ...bar!, enabled: false, freeShippingThresholdCents: 5000, messages: ["One", "Two"] },
    ],
  } as typeof sample;
  const desired = {
    ...sample,
    promoPlacements: [
      { ...bar!, enabled: true, freeShippingThresholdCents: 7500, messages: ["Uno", "Two"] },
    ],
    surveys: [
      {
        ...survey!,
        options: survey!.options.map((o) =>
          o.key === "social" ? { ...o, label: "Social & Creators" } : o,
        ),
      },
    ],
    landingPages: [],
  };
  const { changes } = review(desired, current);
  const markup = renderToStaticMarkup(<PlanChanges changes={changes} draft={desired} />).replaceAll(
    "&amp;",
    "&",
  );
  for (const line of [
    "<h3>Promo placement</h3>",
    changed("Status", "off", "on"),
    changed("Free shipping threshold", "$50.00", "$75.00"),
    changed("Message 1", "One", "Uno"),
    `<h3>${survey!.prompt}</h3>`,
    "Updated Survey",
    changed("Answer 2 · Label", "Social media", "Social & Creators"),
    "<h3>Landing page</h3>",
    "Removed Landing page",
  ])
    expect(markup).toContain(line);
  expect(markup).not.toContain("messages[2]");
  expect(markup).toContain("<code>studio</code>");
  expect(markup).toContain("<code>options.social.label</code>");
});

const change = (field: string, before: unknown, after: unknown) =>
  ({
    domain: "promoPlacements",
    key: "bar",
    action: "update",
    fieldChanges: [{ field, before, after }],
  }) as const;

const tier = (fixedCentsOff: number) => ({ minQuantity: 2, fixedCentsOff });

it("shows amounts in the entry currency, reorders, and differences past the length limit", () => {
  const draft = { promoPlacements: [{ key: "bar", currencyCode: "JPY" }] };
  expect(changeLines(change("freeShippingThresholdCents", 5000, undefined), draft)).toEqual([
    { path: "freeShippingThresholdCents", before: "¥5,000", after: "not set" },
  ]);
  expect(changeLines(change("fixedCentsOff", 500, 750))).toEqual([
    { path: "fixedCentsOff", before: "500 minor units", after: "750 minor units" },
  ]);
  expect(changeLines(change("quantityBreakTiers", [tier(500)], [tier(750)]), draft)).toEqual([
    { path: "quantityBreakTiers[1].fixedCentsOff", before: "¥500", after: "¥750" },
  ]);
  // Lists that gain or lose tiers are shown whole.
  expect(changeLines(change("quantityBreakTiers", undefined, [tier(750)]))).toEqual([
    {
      path: "quantityBreakTiers",
      before: "not set",
      after: '[{"minQuantity":2,"fixedCentsOff":"750 minor units"}]',
    },
  ]);
  const [a, b] = [{ key: "a" }, { key: "b" }];
  expect(changeLines(change("options", [a, b], [b, a]))).toEqual([
    { path: "options order", before: "a, b", after: "b, a" },
  ]);
  const [long] = changeLines(change("body", "x".repeat(400) + "1", "x".repeat(400) + "2"));
  expect(long!.before).not.toBe(long!.after);
  expect(long!.before.length).toBeLessThan(200);
});

it("never shows an overlay cart value in a currency the store did not set", () => {
  const [overlay] = sample.promoPlacements!.filter(({ kind }) => kind === "promo_overlay");
  const withMinimum = (minCents: number) =>
    ({
      ...sample,
      promoPlacements: [{ ...overlay!, triggers: [{ type: "cart_value", minCents }] }],
    }) as typeof sample;
  const desired = withMinimum(7500);
  const { changes } = review(desired, withMinimum(5000));
  const markup = renderToStaticMarkup(<PlanChanges changes={changes} draft={desired} />);
  expect(markup).toContain(
    changed("Trigger 1 · Minimum subtotal", "5,000 minor units", "7,500 minor units"),
  );
  expect(markup).not.toContain("$");
});

it("reads each side in its own currency when the currency or the promo type changes", () => {
  const threshold = { field: "freeShippingThresholdCents", before: 5000, after: 7500 };
  const lines = (entry: object, ...others: { field: string; before: unknown; after: unknown }[]) =>
    changeLines(
      { ...change("", 0, 0), fieldChanges: [threshold, ...others] },
      { promoPlacements: [{ key: "bar", ...entry }] },
    )[0];
  expect(lines({ kind: "promo_bar" })).toMatchObject({ before: "$50.00", after: "$75.00" });
  expect(
    lines(
      { kind: "promo_bar", currencyCode: "EUR" },
      { field: "currencyCode", before: undefined, after: "EUR" },
    ),
  ).toMatchObject({ before: "$50.00", after: "€75.00" });
  expect(
    lines({ currencyCode: "JPY" }, { field: "currencyCode", before: undefined, after: "JPY" }),
  ).toMatchObject({ before: "5,000 minor units", after: "¥7,500" });
  expect(
    lines(
      { kind: "promo_overlay" },
      { field: "kind", before: "promo_bar", after: "promo_overlay" },
    ),
  ).toMatchObject({ before: "$50.00", after: "7,500 minor units" });
});

it("keeps sentences that contain the word to apart", () => {
  const markup = renderToStaticMarkup(
    <PlanChanges changes={[change("body", "Add $10 to unlock", "Go to checkout to save")]} />,
  );
  expect(markup).toContain(changed("Body", "Add $10 to unlock", "Go to checkout to save"));
});

it("asks for sign-in when a plan is unauthorized", async () => {
  for (const [body, status] of [
    [{ error: "unauthorized" }, 401],
    [{}, 401],
    [{ error: "unauthorized" }, 403],
  ] as const) {
    respond(body, status);
    expect(await submitPlan(text, new AbortController().signal)).toEqual({
      ok: false,
      message: "Sign in through Archway Console to review changes.",
    });
  }
});

const plan = () => submitPlan(text, new AbortController().signal);

const apply = () => submitApply(text, { version: 7, digest });

it("translates error codes into next steps for plan and apply", async () => {
  for (const [status, error, message] of [
    [
      403,
      "store_selection_required",
      "Select a store in Archway Console before reviewing or publishing changes.",
    ],
    [
      401,
      "dual_credentials_rejected",
      "Your session sent conflicting credentials. Reload from Archway Console and try again.",
    ],
    [403, "forbidden", "Your account does not have permission to edit this store's configuration."],
    [502, "api_unavailable", "Could not reach Convert right now. Try again in a moment."],
    [
      403,
      "tenant_mismatch",
      "The active store changed. Refresh to verify the store before publishing changes.",
    ],
  ] as const)
    for (const submit of [plan, apply]) {
      respond({ error }, status);
      expect(await submit()).toEqual({ ok: false, message });
    }
});

const STORE_A = "2addbd77-1599-4bd3-953b-24a2e136b818";
const STORE_B = "7d1a3b1e-4c53-4b0a-9d0e-0b1f7a0c9a11";

async function mountEditor() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      urls.push(String(input));
      return String(input).startsWith("/api/config/plan")
        ? Response.json(review(JSON.parse(String(init?.body)), sample))
        : Response.json({ applied: true, noOp: false, version: 8, digest: next });
    }),
  );
  vi.stubGlobal(
    "confirm",
    vi.fn(() => true),
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  const show = (tenantId: string | undefined) =>
    act(async () =>
      root.render(
        <ConfigView
          baseline={{ ...live, ...(tenantId ? { tenantId } : {}) }}
          initialView="source"
        />,
      ),
    );
  const button = (name: string) =>
    [...container.querySelectorAll("button")].find(
      (b) =>
        b.textContent === name ||
        (name === "Publish" && /^Publish \d+ changes?$/.test(b.textContent ?? "")),
    )!;
  const source = () => container.querySelector<HTMLTextAreaElement>("#profile")!;
  return {
    urls,
    show,
    button,
    source,
    click: (name: string) => act(async () => button(name).click()),
    type: (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          source(),
          value,
        );
        source().dispatchEvent(new Event("input", { bubbles: true }));
      }),
    unmount: () => act(async () => root.unmount()),
  };
}
const changedText = JSON.stringify({ ...sample, landingPages: [] });

it.each([
  [STORE_A, `?tenantId=${STORE_A}`],
  [undefined, ""],
])("pins plan and apply to the loaded store %s", async (tenantId, query) => {
  const editor = await mountEditor();
  await editor.show(tenantId);
  await editor.type(changedText);
  await editor.click("Review changes");
  await vi.waitFor(() => expect(editor.button("Publish").disabled).toBe(false));
  await editor.click("Publish");
  expect(new Set(editor.urls)).toEqual(
    new Set(["/api/config/plan" + query, "/api/config/apply" + query]),
  );
  await editor.unmount();
});

it("drops local edits and the reviewed plan when the store changes", async () => {
  const editor = await mountEditor();
  await editor.show(STORE_A);
  await editor.type(changedText);
  await editor.click("Review changes");
  await vi.waitFor(() => expect(editor.button("Publish").disabled).toBe(false));
  // The same store keeps its edits when the page renders again.
  await editor.show(STORE_A);
  expect(editor.source().value).toBe(changedText);

  await editor.show(STORE_B);
  expect(editor.source().value).toBe(text);
  expect(editor.button("Publish").disabled).toBe(true);
  await editor.unmount();
});

/** Runs as if inside Shopify Admin, where App Bridge mints session tokens. */
function inShopify() {
  (window as unknown as { shopify?: unknown }).shopify = {
    idToken: async () => "header.payload.signature",
  };
}

describe("auth recovery copy inside and outside Shopify Admin", () => {
  const SHOPIFY_RELOAD =
    "Your Shopify session could not be verified. Reload Convert from Shopify Admin.";
  const SHOPIFY_DUAL =
    "Your session sent conflicting credentials. Reload Convert from Shopify Admin and try again.";
  const CONSOLE_DUAL =
    "Your session sent conflicting credentials. Reload from Archway Console and try again.";
  const tracked = { version: 7, digest };
  const calls = {
    submitPlan: async () => submitPlan(text, new AbortController().signal),
    publishProfile: async () => (await publishProfile(text, tracked)).outcome,
    fetchBaseline: async () => fetchBaseline(new AbortController().signal),
  };
  const consoleCopy = {
    submitPlan: "Sign in through Archway Console to review changes.",
    publishProfile: "Sign in through Archway Console to publish changes.",
    fetchBaseline: "Sign in through Archway Console to load the latest version.",
  };
  afterEach(() => {
    delete (window as unknown as { shopify?: unknown }).shopify;
  });

  for (const name of ["submitPlan", "publishProfile", "fetchBaseline"] as const) {
    it(`${name}: a 401 inside Shopify Admin says to reload from Shopify Admin`, async () => {
      inShopify();
      const send = respond({ error: "unauthorized" }, 401);
      expect(await calls[name]()).toEqual({ ok: false, message: SHOPIFY_RELOAD });
      expect(new Headers(send.mock.calls[0]![1]?.headers).get("authorization")).toBe(
        "Bearer header.payload.signature",
      );
    });

    it(`${name}: a 401 outside Shopify Admin keeps the Console wording`, async () => {
      respond({ error: "unauthorized" }, 401);
      expect(await calls[name]()).toEqual({ ok: false, message: consoleCopy[name] });
    });

    it(`${name}: conflicting credentials name the surface the merchant opened`, async () => {
      inShopify();
      respond({ error: "dual_credentials_rejected" }, 401);
      expect(await calls[name]()).toEqual({ ok: false, message: SHOPIFY_DUAL });
      delete (window as unknown as { shopify?: unknown }).shopify;
      respond({ error: "dual_credentials_rejected" }, 401);
      expect(await calls[name]()).toEqual({ ok: false, message: CONSOLE_DUAL });
    });
  }
});

it("names a shipping threshold in a compact review and keeps both amounts", () => {
  const draft = {
    promoPlacements: [
      { key: "bar", kind: "promo_bar", currencyCode: "USD", freeShippingThresholdCents: 12000 },
    ],
  };
  const html = renderToStaticMarkup(
    <PlanChanges
      compact="single"
      changes={[change("freeShippingThresholdCents", 10000, 12000)]}
      draft={draft}
    />,
  );
  expect(html).toContain("Free shipping over $120");
  expect(html).toContain("Promo, free shipping threshold");
  expect(html).toContain("$100.00");
  expect(html).toContain("$120.00");
});

it("offers Try again once when Publish cannot load", () => {
  const html = renderToStaticMarkup(
    <ConfigView
      baseline={{
        source: "unavailable",
        status: 503,
        error: "api_unavailable",
        applyEnabled: false,
        notice: "The live profile is unavailable for this session.",
      }}
    />,
  );
  expect(html.match(/Try again/g)).toHaveLength(1);
  expect(html).toContain(">Try again</a>");
});
