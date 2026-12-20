import { afterEach, describe, expect, it, vi } from "vitest";
import { formatMoneyCents } from "../src/core/progress-bar.js";
import {
  createOverlayTriggerController,
  evaluatePromoCountdown,
  evaluatePromoOverlay,
  evaluateSmartBar,
  readOverlayState,
  resolveTrustBadges,
  submitLeadCapture,
  writeOverlayState,
  type LeadCaptureConfig,
  type LeadCaptureInput,
  type OverlayTrigger,
  type PromoOverlayConfig,
} from "../src/core/promo-kit.js";

vi.mock("../src/core/progress-bar.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/progress-bar.js")>();
  return { ...actual, formatMoneyCents: vi.fn(actual.formatMoneyCents) };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const context = {
  pathname: "/shop/items",
  countryCode: "US",
  device: "mobile",
  utm: { source: "mail" },
};
const experiment = { experimentId: "welcome", variantKey: "a" };
const promo = { enabled: true, key: "welcome", experiment };
const targeting = { countries: ["US"], devices: ["mobile"], utm: { source: "mail" } };
const capture: LeadCaptureConfig = {
  channels: ["email", "sms"],
  consentRequired: true,
  consentText: "Send me offers",
};
const incentive = { couponCode: "SAVE" };
const bar = { ...promo, messages: ["Hello", "Spend {remaining} more"], dismissible: true };
const overlay: PromoOverlayConfig = {
  ...promo,
  heading: "Hello",
  triggers: [{ type: "exit_intent" }],
  incentive,
};
const visit = { context, nowMs: 4_000_000, exitIntent: true };

describe("announcement and shipping progress", () => {
  it("rotates copy and excludes variants and tagged lines before rounding", () => {
    const line = { lineId: "1", productId: "p", variantId: "v", quantity: 3, unitPriceCents: 333 };
    const cart = {
      currencyCode: "USD",
      subtotalCents: 2997,
      lines: [
        line,
        { ...line, lineId: "2", variantId: "excluded" },
        { ...line, lineId: "3", tags: ["skip"] },
      ],
    };
    const config = {
      ...bar,
      excludedVariantIds: ["excluded"],
      excludedTags: ["skip"],
      freeShippingThresholdCents: 1000,
    };
    expect(evaluateSmartBar(config, { context, cart, activeIndex: 3 })).toMatchObject({
      visible: true,
      message: "Spend $0.01 more",
      remainingCents: 1,
      unlocked: false,
      experiment,
    });
    expect(
      evaluateSmartBar({ ...config, freeShippingThresholdCents: 999 }, { context, cart }),
    ).toMatchObject({ remainingCents: 0, unlocked: true, progressPercent: 100 });
    expect(
      evaluateSmartBar({ ...config, freeShippingThresholdCents: 1998 }, { context, cart }),
    ).toMatchObject({ remainingCents: 999, progressPercent: 50 });
  });
  it("keeps the final cent in template copy at the safe integer limit", () => {
    const cart = { currencyCode: "USD", subtotalCents: 0, lines: [] };
    const config = { ...bar, freeShippingThresholdCents: Number.MAX_SAFE_INTEGER };
    expect(evaluateSmartBar(config, { context, cart, activeIndex: 1 })).toMatchObject({
      remainingCents: Number.MAX_SAFE_INTEGER,
      message: "Spend $90,071,992,547,409.91 more",
    });
  });
  it("gates by dismissal, path, country, device and campaign", () => {
    const config = {
      ...bar,
      targeting: { ...targeting, pathPrefixes: ["/shop"], suppressOnPaths: ["/shop/private"] },
    };
    expect(evaluateSmartBar(config, { context })).toMatchObject({
      message: "Hello",
      visible: true,
      dismissible: true,
    });
    expect(evaluateSmartBar(config, { context, dismissedKeys: ["welcome"] }).visible).toBe(false);
    for (const change of [
      { pathname: "/other" },
      { pathname: "/shop/private/item" },
      { countryCode: "CA" },
      { device: "desktop" },
      { utm: { source: "search" } },
    ]) {
      expect(evaluateSmartBar(config, { context: { ...context, ...change } }).visible).toBe(false);
    }
  });
  it("inserts formatted money verbatim, never expanding replacement patterns", () => {
    vi.mocked(formatMoneyCents).mockReturnValueOnce("$&$$$'$`");
    const cart = { currencyCode: "USD", subtotalCents: 0, lines: [] };
    const config = { ...bar, freeShippingThresholdCents: 1000 };
    expect(evaluateSmartBar(config, { context, cart, activeIndex: 1 }).message).toBe(
      "Spend $&$$$'$` more",
    );
  });
  it("rejects missing copy, control characters and invalid thresholds", () => {
    for (const patch of [
      { messages: [] },
      { messages: ["bad\u0000"] },
      ...[-1, NaN, Infinity, 0.1].map((freeShippingThresholdCents) => ({
        freeShippingThresholdCents,
      })),
    ]) {
      expect(() => evaluateSmartBar({ ...bar, ...patch }, { context })).toThrow();
    }
  });
});

describe("countdown", () => {
  it("derives parts from a zoned deadline and swaps copy at expiry", () => {
    const config = {
      mode: "fixed",
      endsAtIso: "2028-01-02T02:02:03+01:00",
      onExpire: "show_expired_message",
      expiredMessage: "Ended",
    } as const;
    expect(evaluatePromoCountdown(config, Date.UTC(2028, 0, 1))).toMatchObject({
      visible: true,
      expired: false,
      days: 1,
      hours: 1,
      minutes: 2,
      seconds: 3,
      remainingMs: 90123000,
    });
    expect(evaluatePromoCountdown(config, Date.parse(config.endsAtIso))).toMatchObject({
      visible: true,
      expired: true,
      message: "Ended",
      remainingMs: 0,
    });
  });
  it.each(["2027-02-29", "2024-04-31T00:00:00Z", "Jan 1 2030", "2027-01-01T25:00:00Z"])(
    "fails closed for %s",
    (endsAtIso) => {
      expect(
        evaluatePromoCountdown(
          { mode: "fixed", endsAtIso, onExpire: "show_expired_message", expiredMessage: "Ended" },
          0,
        ),
      ).toMatchObject({ visible: false, expired: true });
    },
  );
  it("uses the persisted start and bounds duration to one week", () => {
    const config = { mode: "evergreen", startedAtMs: 100, durationSeconds: 604800 } as const;
    expect(evaluatePromoCountdown(config, 100).days).toBe(7);
    expect(evaluatePromoCountdown(config, 604800100)).toMatchObject({
      visible: false,
      expired: true,
      remainingMs: 0,
    });
    for (const durationSeconds of [0, 1.5, 604801, NaN, Infinity]) {
      expect(() => evaluatePromoCountdown({ ...config, durationSeconds }, 100)).toThrow();
    }
  });
});

const lead: LeadCaptureInput = {
  tenantId: "tenant",
  overlayKey: "welcome",
  channel: "email",
  email: " user+list@example.org ",
  consentGranted: true,
  pagePath: context.pathname,
  utm: context.utm,
  experiment,
};

describe("safe links and badges", () => {
  it("preserves safe icons and accessible labels", () => {
    const items = [
      { id: "delivery", label: " Shipping ", iconUrl: "/icon.svg", ariaLabel: "Fast shipping" },
      {
        id: "lock",
        label: "Secure",
        iconUrl: "https://example.org/icon.svg",
        sublabel: "Verified",
      },
    ];
    expect(resolveTrustBadges(items)).toEqual([{ ...items[0], label: "Shipping" }, items[1]]);
  });
  it.each([
    "javascript:alert(1)",
    "data:text/html,hi",
    "http://localhost",
    "//example.org",
    "/\\evil",
    "https://name:pass@example.org",
    "/news\n",
    "https://127.0.0.1/admin",
    "https://2130706433/",
    "https://10.0.0.8/",
    "https://192.168.1.1/",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/",
    "https://[fd00::1]/",
    "https://localhost/",
    "https://intranet/",
    "https://printer.local/",
    "https://metadata.google.internal/",
    "/shop/../admin",
    "/shop/%2e%2e/admin",
    "/shop/.%2E/admin",
    "/shop/./item",
    "https://example.org/shop/../admin",
    "https://example.org/%2e%2e/admin",
  ])("rejects %j at every URL boundary", async (href) => {
    expect(() => evaluateSmartBar({ ...bar, ctaHref: href }, { context })).toThrow();
    expect(() => evaluatePromoOverlay({ ...overlay, ctaHref: href }, visit)).toThrow();
    expect(resolveTrustBadges([{ id: "icon", label: "Icon", iconUrl: href }])).toEqual([]);
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    expect((await submitLeadCapture(capture, { ...lead, endpointUrl: href })).ok).toBe(false);
    expect(
      (
        await submitLeadCapture(
          { ...capture, privacyPolicyHref: href },
          { ...lead, onLeadCaptured: send },
        )
      ).ok,
    ).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("overlay eligibility", () => {
  it("suppresses checkout paths unless overridden", () => {
    expect(
      evaluatePromoOverlay(overlay, { ...visit, context: { pathname: "/checkout-faq" } }).eligible,
    ).toBe(true);
    for (const pathname of ["/checkout", "/checkout/address", "/checkouts/123"]) {
      const input = { ...visit, context: { pathname } };
      expect(evaluatePromoOverlay(overlay, input)).toMatchObject({
        eligible: false,
        triggered: false,
      });
      expect(
        evaluatePromoOverlay({ ...overlay, targeting: { suppressOnPaths: [] } }, input).eligible,
      ).toBe(true);
    }
  });
  it("matches literal prefixes and campaign attributes", () => {
    const config = { ...overlay, targeting: { ...targeting, includePathPrefixes: ["/shop"] } };
    expect(evaluatePromoOverlay(config, visit)).toMatchObject({
      eligible: true,
      triggered: true,
      experiment,
      showIncentiveImmediately: true,
    });
    expect(
      evaluatePromoOverlay({ ...config, leadCapture: capture }, visit).showIncentiveImmediately,
    ).toBe(false);
    for (const change of [
      { pathname: "/other" },
      { countryCode: "CA" },
      { device: "desktop" },
      { utm: { source: "other" } },
    ]) {
      expect(
        evaluatePromoOverlay(config, { ...visit, context: { ...context, ...change } }).eligible,
      ).toBe(false);
    }
    expect(
      evaluatePromoOverlay({ ...overlay, targeting: { includePathPrefixes: ["/sh.*"] } }, visit)
        .eligible,
    ).toBe(false);
  });
  it("treats triggers as alternatives with inclusive bounds", () => {
    const config: PromoOverlayConfig = {
      ...overlay,
      triggers: [
        { type: "scroll_percent", minPercent: 60 },
        { type: "dwell_seconds", minSeconds: 3 },
        { type: "cart_value", minCents: 50, maxCents: 100 },
      ],
    };
    const input = { context, nowMs: 1000, dwellSeconds: 2, scrollPercent: 59, cartValueCents: 49 };
    expect(evaluatePromoOverlay(config, input)).toMatchObject({ eligible: true, triggered: false });
    expect(evaluatePromoOverlay(config, { ...input, cartValueCents: 101 }).triggered).toBe(false);
    for (const patch of [
      { scrollPercent: 60 },
      { dwellSeconds: 3 },
      { cartValueCents: 50 },
      { cartValueCents: 100 },
    ]) {
      expect(evaluatePromoOverlay(config, { ...input, ...patch }).triggered).toBe(true);
    }
  });
  it("validates every trigger even after a match", () => {
    const invalid: OverlayTrigger[] = [
      { type: "scroll_percent", minPercent: 0 },
      { type: "scroll_percent", minPercent: 101 },
      { type: "dwell_seconds", minSeconds: 3601 },
      { type: "cart_value", minCents: 2, maxCents: 1 },
    ];
    for (const triggers of [[], ...invalid.map((t) => [...overlay.triggers, t])]) {
      expect(() => evaluatePromoOverlay({ ...overlay, triggers }, visit)).toThrow();
    }
  });
  it("enforces impression, cooldown and conversion limits independently", () => {
    const config = {
      ...overlay,
      frequency: { maxImpressions: 2, cooldownHours: 1, suppressAfterConversion: true },
    };
    const state = {
      impressions: { welcome: 1 },
      lastDismissedAtMs: { welcome: 400000 },
      convertedKeys: [],
    };
    expect(evaluatePromoOverlay(config, { ...visit, state }).eligible).toBe(true);
    for (const patch of [
      { impressions: { welcome: 2 } },
      { lastDismissedAtMs: { welcome: 400001 } },
      { convertedKeys: ["welcome"] },
    ]) {
      expect(
        evaluatePromoOverlay(config, { ...visit, state: { ...state, ...patch } }).eligible,
      ).toBe(false);
    }
  });
});

describe("overlay side effects", () => {
  it("round trips only campaign keys and counters, including on reads from untrusted storage", () => {
    const clean = {
      impressions: { welcome: 1 },
      lastDismissedAtMs: { welcome: 0 },
      convertedKeys: ["welcome"],
    };
    const dirty = {
      ...clean,
      email: "user@example.org",
      phone: "+15555550123",
      convertedKeys: ["welcome", "user@example.org", "+15555550123"],
      impressions: { welcome: 1, "user@example.org": 2, bad: -1 },
    };
    const setItem = vi.fn();
    writeOverlayState({ setItem }, dirty, "visitor");
    expect(setItem).toHaveBeenCalledWith("visitor", expect.stringMatching(/\S/));
    writeOverlayState({ setItem }, dirty, dirty.email);
    writeOverlayState({ setItem }, dirty, dirty.phone);
    expect(setItem).toHaveBeenCalledOnce();
    expect(JSON.parse(setItem.mock.calls[0]?.[1])).toEqual(clean);
    expect(readOverlayState({ getItem: () => JSON.stringify(dirty) })).toEqual(clean);
  });
  it("survives private mode and corrupt snapshots", () => {
    const denied = vi.fn(() => {
      throw new Error("Storage denied");
    });
    const empty = { impressions: {}, lastDismissedAtMs: {}, convertedKeys: [] };
    vi.stubGlobal("window", Object.defineProperty({}, "localStorage", { get: denied }));
    expect(readOverlayState()).toEqual(empty);
    expect(() => writeOverlayState(undefined, empty)).not.toThrow();
    expect(denied).toHaveBeenCalledTimes(2);
    expect(readOverlayState({ getItem: denied })).toEqual(empty);
    expect(readOverlayState({ getItem: () => "{" })).toEqual(empty);
    expect(() => writeOverlayState({ setItem: denied }, empty)).not.toThrow();
  });
  it("can mount and dispose on the server", () => {
    expect(() =>
      createOverlayTriggerController(overlay, { onTrigger: vi.fn() }).dispose(),
    ).not.toThrow();
  });
  it("fires only above the viewport, after enough scroll or dwell, and detaches on disposal", () => {
    vi.useFakeTimers();
    const doc = Object.assign(new EventTarget(), { documentElement: { scrollHeight: 1500 } });
    const win = Object.assign(new EventTarget(), {
      innerHeight: 500,
      scrollY: 499,
      setTimeout,
      clearTimeout,
    });
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", win);
    const onTrigger = vi.fn();
    const triggers: OverlayTrigger[] = [
      { type: "exit_intent" },
      { type: "scroll_percent", minPercent: 50 },
      { type: "dwell_seconds", minSeconds: 1 },
    ];
    const mount = () => createOverlayTriggerController({ ...overlay, triggers }, { onTrigger });
    const first = mount();
    const leave = (clientY: number) =>
      doc.dispatchEvent(Object.assign(new Event("mouseout"), { clientY, relatedTarget: null }));
    leave(1);
    win.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(999);
    expect(onTrigger).not.toHaveBeenCalled();
    leave(0);
    doc.dispatchEvent(Object.assign(new Event("mouseleave"), { clientY: 0, relatedTarget: null }));
    win.scrollY = 500;
    win.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(1);
    expect(onTrigger.mock.calls.map(([trigger]) => trigger)).toEqual(triggers);
    first.dispose();
    first.dispose();
    mount().dispose();
    leave(-1);
    win.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(2000);
    expect(onTrigger).toHaveBeenCalledTimes(3);
  });
});

describe("lead delivery", () => {
  it("requires explicit consent before contacting a bridge", async () => {
    const onLeadCaptured = vi.fn();
    const missing = { ...lead, onLeadCaptured };
    delete missing.consentGranted;
    for (const input of [missing, { ...missing, consentGranted: false }]) {
      expect(await submitLeadCapture(capture, input)).toEqual({
        ok: false,
        error: "consent_required",
      });
    }
    expect(onLeadCaptured).not.toHaveBeenCalled();
  });
  it("delivers only the agreed event fields, returning the bridge's coupon separately", async () => {
    const onLeadCaptured = vi.fn().mockResolvedValue({ incentive });
    expect(await submitLeadCapture(capture, { ...lead, onLeadCaptured })).toEqual({
      ok: true,
      incentive,
    });
    expect(onLeadCaptured).toHaveBeenCalledExactlyOnceWith({
      event: "lead_captured",
      tenantId: "tenant",
      overlayKey: "welcome",
      channel: "email",
      email: "user+list@example.org",
      consentGranted: true,
      consentText: capture.consentText,
      pagePath: context.pathname,
      utm: context.utm,
      ...experiment,
      capturedAtIso: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
    });
  });
  it("validates contact details, channels and attribution before delivery", async () => {
    const onLeadCaptured = vi.fn();
    const invalid: Partial<LeadCaptureInput>[] = [
      ...[
        "bad",
        "x@y",
        "x@@y.org",
        "x y@example.org",
        "a".repeat(250) + "@x.org",
        "a@example.org\n",
      ].map((email) => ({ email })),
      ...["+01234567", "12345678", "+123456", "+1234567890123456", "+15555550123\t"].map(
        (phone) => ({ channel: "sms" as const, phone }),
      ),
      { pagePath: "/shop\r" },
      { utm: { source: "\x00hidden" } },
      { utm: { "bad\n": "ad" } },
    ];
    for (const change of invalid) {
      expect(await submitLeadCapture(capture, { ...lead, ...change, onLeadCaptured })).toEqual({
        ok: false,
        error: expect.stringMatching(/\S/),
      });
    }
    for (const config of [
      { ...capture, channels: ["sms"] as const },
      { ...capture, consentText: "I agree\n" },
    ]) {
      expect((await submitLeadCapture(config, { ...lead, onLeadCaptured })).ok).toBe(false);
    }
    expect(onLeadCaptured).not.toHaveBeenCalled();
  });
  it("reveals only a valid server-issued reward after delivery", async () => {
    const reward = { couponCode: "SERVER10", label: "10% off", autoApply: true };
    const send = vi.fn().mockResolvedValue(Response.json({ accepted: true, incentive: reward }));
    vi.stubGlobal("fetch", send);
    const input = { ...lead, endpointUrl: "/leads" };
    expect(await submitLeadCapture(capture, input)).toEqual({ ok: true, incentive: reward });
    send.mockResolvedValue(Response.json({ incentive: { couponCode: "BAD\u202e" } }));
    expect(await submitLeadCapture(capture, input)).toEqual({ ok: true });
    send.mockResolvedValue(Response.json({ accepted: true }));
    expect(await submitLeadCapture(capture, input)).toEqual({ ok: true });
    expect(
      await submitLeadCapture(capture, {
        ...lead,
        onLeadCaptured: vi.fn().mockResolvedValue(undefined),
      }),
    ).toEqual({ ok: true });
  });
  it("drops prototype keys from campaign attribution", async () => {
    const onLeadCaptured = vi.fn();
    const utm = JSON.parse('{"__proto__":"x","constructor":"y","prototype":"z","source":"mail"}');
    expect((await submitLeadCapture(capture, { ...lead, utm, onLeadCaptured })).ok).toBe(true);
    const sent = onLeadCaptured.mock.calls[0]?.[0].utm;
    expect(sent).toEqual({ source: "mail" });
    expect(Object.getPrototypeOf(sent)).toBe(Object.prototype);
    expect(
      evaluateSmartBar(
        { ...bar, targeting: { utm: JSON.parse('{"constructor":"y","source":"mail"}') } },
        { context },
      ).visible,
    ).toBe(true);
  });
  it("posts E.164 phone numbers to a relative endpoint", async () => {
    const send = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", send);
    const phone = "+15555550123";
    const result = await submitLeadCapture(capture, {
      tenantId: "tenant",
      overlayKey: "welcome",
      channel: "sms",
      phone,
      consentGranted: true,
      pagePath: "/",
      endpointUrl: "/leads",
    });
    expect(result).toEqual({ ok: true });
    expect(send).toHaveBeenCalledWith(
      "/leads",
      expect.objectContaining({ method: "POST", redirect: "error", credentials: "omit" }),
    );
    const payload = JSON.parse(send.mock.calls[0]?.[1].body);
    expect(payload).toMatchObject({ channel: "sms", phone });
    expect(payload).not.toHaveProperty("email");
  });
  it("cancels an unread error body and hides incentives on transport failures", async () => {
    const cancel = vi.fn().mockRejectedValue(new Error("closed"));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, body: { cancel } }));
    const failure = { ok: false, error: expect.stringMatching(/\S/) };
    expect(
      await submitLeadCapture(capture, { ...lead, endpointUrl: "https://example.org/leads" }),
    ).toEqual(failure);
    expect(cancel).toHaveBeenCalledOnce();
    expect(
      await submitLeadCapture(capture, {
        ...lead,
        onLeadCaptured: vi.fn().mockRejectedValue(new Error("offline")),
      }),
    ).toEqual(failure);
  });
  it("aborts slow requests without revealing the coupon", async () => {
    let aborted = false;
    vi.stubGlobal(
      "fetch",
      (_url: string, { signal }: RequestInit) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("timed out"));
          });
        }),
    );
    expect(
      await submitLeadCapture(capture, { ...lead, endpointUrl: "/leads", timeoutMs: 5 }),
    ).toEqual({ ok: false, error: expect.stringMatching(/\S/) });
    expect(aborted).toBe(true);
  });
});

describe("hardened security, normalization, privacy and state resilience", () => {
  it("normalizes checkout paths against query, hash, case, dot-segments, percent-encoding and trailing slashes", () => {
    for (const pathname of [
      "/checkout?foo=1",
      "/checkout#payment",
      "/Checkout",
      "/Checkouts/123",
      "/%63heckout",
      "/checkout%2faddress",
      "/./checkout",
      "/shop/../checkout",
    ]) {
      expect(evaluatePromoOverlay(overlay, { ...visit, context: { pathname } }).eligible).toBe(
        false,
      );
    }
    expect(
      evaluatePromoOverlay(
        { ...overlay, targeting: { suppressOnPaths: ["/checkout/"] } },
        { ...visit, context: { pathname: "/checkout" } },
      ).eligible,
    ).toBe(false);
    // Rejects backslash and encoded slash/backslash parser differentials fail-closed
    for (const pathname of ["/checkout\\address", "/%2fcheckout", "/checkout%5caddress", "/%ZZ"]) {
      expect(() => evaluatePromoOverlay(overlay, { ...visit, context: { pathname } })).toThrow();
    }
    // Preserves normal %20 encoded spaces in benign paths
    expect(
      evaluatePromoOverlay(overlay, { ...visit, context: { pathname: "/shop/my%20item" } })
        .eligible,
    ).toBe(true);
  });

  it("blocks bidi/ZWSP/line-separator smuggling and parser-differential URLs", async () => {
    for (const badText of ["\u200b", "Hi\u202e!", "Line\u2028break", "\ufeff"]) {
      expect(() => evaluateSmartBar({ ...bar, messages: [badText] }, { context })).toThrow();
      expect(() => evaluatePromoOverlay({ ...overlay, heading: badText }, visit)).toThrow();
    }
    for (const badUrl of [
      "/./%2fexample.org",
      "/%2f/example.org",
      "/%5cexample.org",
      "/ok%00",
      "https://.",
      "https://..",
      "/shop\u202e",
    ]) {
      expect(() => evaluateSmartBar({ ...bar, ctaHref: badUrl }, { context })).toThrow();
      expect(resolveTrustBadges([{ id: "x", label: "X", iconUrl: badUrl }])).toEqual([]);
    }
    // Allows benign https:// inside relative URL query strings
    expect(
      evaluateSmartBar({ ...bar, ctaHref: "/share?u=https://example.org" }, { context }).visible,
    ).toBe(true);
  });

  it("blocks prototype-pollution keys and survives partially corrupt storage", () => {
    for (const protoKey of ["__proto__", "constructor", "prototype"]) {
      expect(() => evaluatePromoOverlay({ ...overlay, key: protoKey }, visit)).toThrow();
    }
    const raw =
      '{"impressions":{"__proto__":9,"ok":2},"lastDismissedAtMs":null,"convertedKeys":"bad"}';
    const loaded = readOverlayState({ getItem: () => raw });
    expect(loaded).toEqual({ impressions: { ok: 2 }, lastDismissedAtMs: {}, convertedKeys: [] });
    expect(Object.hasOwn(loaded.impressions, "__proto__")).toBe(false);
  });

  it("handles zero cooldown with clock skew, currency mismatches, unreplaced placeholders, duplicate badges and lead edge cases", async () => {
    // Cooldown disabled (0h) must not fail on clock skew
    expect(
      evaluatePromoOverlay(overlay, {
        ...visit,
        nowMs: 100,
        state: { impressions: {}, lastDismissedAtMs: { welcome: 500 }, convertedKeys: [] },
      }).eligible,
    ).toBe(true);

    // SmartBar currency mismatch and missing cart with {remaining}
    const usdBar = { ...bar, currencyCode: "USD", freeShippingThresholdCents: 1000 };
    const jpyCart = { currencyCode: "JPY", subtotalCents: 5000, lines: [] };
    expect(evaluateSmartBar(usdBar, { context, cart: jpyCart, activeIndex: 1 })).toMatchObject({
      visible: false,
      reason: "currency_mismatch",
      remainingCents: undefined,
    });
    expect(evaluateSmartBar(usdBar, { context, activeIndex: 1 })).toMatchObject({
      visible: false,
      reason: "suppressed",
    });

    // Duplicate TrustBadge IDs deduplicated
    expect(
      resolveTrustBadges([
        { id: "safe", label: "First" },
        { id: " safe ", label: "Duplicate" },
      ]),
    ).toEqual([{ id: "safe", label: "First" }]);

    // submitLeadCapture: nullish input, invalid overlayKey, untrusted pagePath, trimmed delivery
    expect(await submitLeadCapture(capture, null as unknown as LeadCaptureInput)).toEqual({
      ok: false,
      error: "consent_required",
    });
    expect(
      (
        await submitLeadCapture(capture, {
          ...lead,
          overlayKey: "bad@key.com",
          onLeadCaptured: vi.fn(),
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await submitLeadCapture(capture, {
          ...lead,
          pagePath: " //evil.com",
          onLeadCaptured: vi.fn(),
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await submitLeadCapture(
          { ...capture, channels: ["email", "email"] },
          { ...lead, onLeadCaptured: vi.fn() },
        )
      ).ok,
    ).toBe(false);

    const send = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", send);
    const trimmedResult = await submitLeadCapture(
      { ...capture, consentText: "  Agree  " },
      {
        ...lead,
        tenantId: "  t1  ",
        overlayKey: " welcome ",
        pagePath: " /shop ",
        utm: { " source ": " mail " },
        endpointUrl: "/leads",
      },
    );
    expect(trimmedResult).toEqual({ ok: true });
    const sent = JSON.parse(send.mock.calls[0]?.[1].body);
    expect(sent).toMatchObject({
      tenantId: "t1",
      overlayKey: "welcome",
      consentText: "Agree",
      pagePath: "/shop",
      utm: { source: "mail" },
    });
  });

  it("renders completedMessage once free shipping unlocks instead of substituting $0.00", () => {
    const config = {
      key: "ship_bar",
      enabled: true,
      messages: ["Add {remaining} for free shipping"],
      completedMessage: "Free shipping unlocked!",
      freeShippingThresholdCents: 6500,
      currencyCode: "USD",
      locale: "en-US",
    };
    const barContext = { pathname: "/cart" };
    const partial = evaluateSmartBar(config, {
      context: barContext,
      cart: {
        currencyCode: "USD",
        subtotalCents: 3500,
        lines: [
          { lineId: "l1", productId: "p1", variantId: "v1", quantity: 1, unitPriceCents: 3500 },
        ],
      },
    });
    expect(partial).toMatchObject({
      visible: true,
      unlocked: false,
      remainingCents: 3000,
      message: "Add $30.00 for free shipping",
    });
    const unlocked = evaluateSmartBar(config, {
      context: barContext,
      cart: {
        currencyCode: "USD",
        subtotalCents: 6500,
        lines: [
          { lineId: "l1", productId: "p1", variantId: "v1", quantity: 1, unitPriceCents: 6500 },
        ],
      },
    });
    expect(unlocked).toMatchObject({
      visible: true,
      unlocked: true,
      remainingCents: 0,
      progressPercent: 100,
      message: "Free shipping unlocked!",
    });
    expect(() =>
      evaluateSmartBar({ ...config, completedMessage: "  " }, { context: barContext }),
    ).toThrow(RangeError);
  });
});
