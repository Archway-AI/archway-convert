import {
  evaluatePromoCountdown,
  evaluatePromoOverlay,
  evaluateSmartBar,
  type PromoContext,
  type PromoCountdownConfig,
  type PromoOverlayConfig,
  type SmartBarConfig,
} from "@archway/convert-sdk/promo";
import { isObject, list, str, type Json } from "../config/promo-builder";

/* Runs the storefront's own promo evaluators against simulated shoppers. */

export type Device = "desktop" | "mobile";
export type CartState = "empty" | "below" | "met";
export type CountdownState = "active" | "expired";
export type Visitor = "eligible" | "excluded";
export type OverlayState = "triggered" | "waiting" | "suppressed";

const DAY_MS = 86_400_000;
const strings = (value: unknown) =>
  list(value).filter((item): item is string => typeof item === "string");

/** The placement as `POST /v1/promos` projects it for the storefront SDK. */
function storefrontConfig(entry: Json): Json {
  const {
    kind: _kind,
    experimentKey: _experiment,
    countdown: _countdown,
    leadCapture,
    incentive,
    ...config
  } = entry;
  // A coupon behind lead capture is only revealed after signup.
  if (leadCapture !== undefined) return { ...config, leadCapture };
  return incentive === undefined ? config : { ...config, incentive };
}

const targetingOf = (entry: Json): Json => (isObject(entry["targeting"]) ? entry["targeting"] : {});

/** A visitor's device, using the promo's own name for it when it targets neither frame. */
function deviceFor(targeting: Json, device: Device): string {
  const devices = strings(targeting["devices"]);
  return !devices.length || devices.includes("desktop") || devices.includes("mobile")
    ? device
    : devices[0]!;
}

/** Visitors who match the targeting rules, on the most specific allowed page first. */
function eligibleContexts(entry: Json, device: Device): PromoContext[] {
  const targeting = targetingOf(entry);
  const utm = isObject(targeting["utm"]) ? (targeting["utm"] as Record<string, string>) : {};
  const paths = strings(targeting["pathPrefixes"] ?? targeting["includePathPrefixes"]);
  return [...paths, "/", "/collections/all", "/products/sample"].map((pathname) => ({
    pathname,
    countryCode: strings(targeting["countries"])[0] ?? "US",
    device: deviceFor(targeting, device),
    utm,
  }));
}

/** A visitor who breaks one targeting rule, or null when the promo has none. */
function excludedContext(entry: Json, device: Device): PromoContext | null {
  const targeting = targetingOf(entry);
  const context = eligibleContexts(entry, device)[0]!;
  const [hidden] = strings(targeting["suppressOnPaths"]);
  if (hidden) return { ...context, pathname: hidden };
  if (strings(targeting["pathPrefixes"] ?? targeting["includePathPrefixes"]).length)
    return { ...context, pathname: "/outside-targeting" };
  if (strings(targeting["countries"]).length) return { ...context, countryCode: undefined };
  if (strings(targeting["devices"]).length) return { ...context, device: "unmatched" };
  if (Object.keys(context.utm ?? {}).length) return { ...context, utm: {} };
  return null;
}

/** The first context the evaluator accepts, so a preview never fails on an arbitrary page. */
const firstMatch = <T>(
  contexts: readonly PromoContext[],
  evaluate: (context: PromoContext) => T,
  accepts: (result: T) => boolean,
): T => {
  const results = contexts.map(evaluate);
  return results.find(accepts) ?? results[0]!;
};

export const cartCents = (thresholdCents: number, state: CartState, currency: string) =>
  state === "empty"
    ? 0
    : state === "met"
      ? thresholdCents
      : currency === "USD" && thresholdCents > 9200
        ? 9200
        : Math.floor(thresholdCents / 2);

export interface BarScenario {
  readonly device: Device;
  readonly cart: CartState;
  readonly visitor: Visitor;
  readonly messageIndex: number;
}

export function simulateBar(entry: Json, scenario: BarScenario) {
  const threshold = entry["freeShippingThresholdCents"];
  const currencyCode = str(entry["currencyCode"], "USD");
  const cents =
    typeof threshold === "number" ? cartCents(threshold, scenario.cart, currencyCode) : 0;
  const config = { ...storefrontConfig(entry), enabled: true } as unknown as SmartBarConfig;
  const cart = {
    currencyCode,
    subtotalCents: cents,
    lines: cents
      ? [
          {
            lineId: "preview-line",
            productId: "preview-product",
            variantId: "preview-variant",
            quantity: 1,
            unitPriceCents: cents,
          },
        ]
      : [],
  };
  const evaluate = (context: PromoContext) =>
    evaluateSmartBar(config, { context, cart, activeIndex: scenario.messageIndex });
  const excluded = scenario.visitor === "excluded" ? excludedContext(entry, scenario.device) : null;
  const bar = excluded
    ? evaluate(excluded)
    : firstMatch(eligibleContexts(entry, scenario.device), evaluate, ({ visible }) => visible);
  if (scenario.visitor === "excluded" && entry["enabled"] === false)
    return { ...bar, suppressed: "Off" };
  const suppressed = bar.visible
    ? null
    : bar.reason === "currency_mismatch"
      ? "Suppressed by currency"
      : threshold === undefined && bar.message.includes("{remaining}")
        ? "Hidden until a free shipping threshold is set"
        : "Suppressed by targeting";
  return { ...bar, suppressed };
}

export function simulateCountdown(entry: Json, state: CountdownState, nowMs: number) {
  const saved = entry["countdown"];
  if (!isObject(saved)) return null;
  // A timer that was never started runs from now, as it does for a shopper's first visit.
  const started = saved["startedAtMs"];
  const startedAtMs =
    typeof started === "number" && Number.isSafeInteger(started) ? started : nowMs;
  const config = { ...saved, startedAtMs } as unknown as PromoCountdownConfig;
  const end =
    config.mode === "fixed"
      ? Date.parse(config.endsAtIso)
      : startedAtMs + config.durationSeconds * 1000;
  // A deadline already behind us is still shown active, as shoppers saw it the day before.
  const earliest = config.mode === "fixed" ? 0 : startedAtMs;
  const active = nowMs < end ? nowMs : Math.max(earliest, end - DAY_MS);
  return {
    ...evaluatePromoCountdown(config, state === "expired" ? end : active),
    ended: end <= nowMs,
  };
}

const suppressedLabels: Readonly<Record<string, string>> = {
  suppressed: "Suppressed by targeting or excluded path",
  cooldown: "Suppressed by cooldown",
  cap: "Suppressed by impression limit",
  converted: "Suppressed after conversion",
};

export function simulateOverlay(
  entry: Json,
  scenario: { readonly device: Device; readonly state: OverlayState },
  nowMs: number,
) {
  const config = { ...storefrontConfig(entry), enabled: true } as unknown as PromoOverlayConfig;
  const [trigger] = config.triggers;
  const signals =
    scenario.state === "waiting" || !trigger
      ? {}
      : trigger.type === "exit_intent"
        ? { exitIntent: true }
        : trigger.type === "scroll_percent"
          ? { scrollPercent: trigger.minPercent }
          : trigger.type === "dwell_seconds"
            ? { dwellSeconds: trigger.minSeconds }
            : { cartValueCents: trigger.minCents ?? trigger.maxCents ?? 0 };
  const { cooldownHours = 0, maxImpressions } = config.frequency ?? {};
  const visitor =
    scenario.state !== "suppressed"
      ? {}
      : cooldownHours > 0
        ? { lastDismissedAtMs: { [config.key]: nowMs } }
        : maxImpressions !== undefined
          ? { impressions: { [config.key]: maxImpressions } }
          : null;
  const evaluate = (context: PromoContext) =>
    evaluatePromoOverlay(config, {
      context,
      nowMs,
      state: { impressions: {}, lastDismissedAtMs: {}, convertedKeys: [], ...visitor },
      ...signals,
    });
  const eligible = eligibleContexts(entry, scenario.device);
  // With no visitor limit to hit, exclude the visitor by page. Checkout is excluded by default.
  const excluded = excludedContext(entry, scenario.device) ?? {
    ...eligible[0]!,
    pathname: "/checkout",
  };
  const overlay =
    visitor === null
      ? evaluate(excluded)
      : firstMatch(eligible, evaluate, (result) => result.reason !== "suppressed");
  return {
    ...overlay,
    suppressed: overlay.reason ? (suppressedLabels[overlay.reason] ?? "Suppressed") : null,
  };
}

/** The evaluators reject unsafe copy and links by throwing, exactly as the storefront would. */
export function attempt<T>(evaluate: () => T): T | null {
  try {
    return evaluate();
  } catch {
    return null;
  }
}
