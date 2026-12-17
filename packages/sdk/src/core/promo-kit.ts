import type { Cart } from "./cart.js";
import {
  formatMoneyCents,
  computeEligibleSubtotalCents,
  type ProgressBarExclusions,
} from "./progress-bar.js";

type Utm = Readonly<Record<string, string>>;
export interface PromoContext {
  pathname: string;
  countryCode?: string;
  device?: string;
  utm?: Utm;
}
interface Targeting {
  countries?: readonly string[];
  devices?: readonly string[];
  utm?: Utm;
  suppressOnPaths?: readonly string[];
}
interface Experiment {
  experimentId: string;
  variantKey: string;
}
interface Promotion {
  key: string;
  enabled: boolean;
  ctaLabel?: string;
  ctaHref?: string;
  experiment?: Experiment;
}
export interface SmartBarConfig extends Promotion, ProgressBarExclusions {
  messages: readonly string[];
  freeShippingThresholdCents?: number;
  currencyCode?: string;
  dismissible?: boolean;
  targeting?: Targeting & { pathPrefixes?: readonly string[] };
}
export interface SmartBarInput {
  context: PromoContext;
  cart?: Cart;
  dismissedKeys?: readonly string[];
  activeIndex?: number;
}
export type PromoCountdownConfig = (
  | { mode: "fixed"; endsAtIso: string }
  | { mode: "evergreen"; durationSeconds: number; startedAtMs: number }
) & {
  message?: string;
  onExpire?: "hide" | "show_expired_message";
  expiredMessage?: string;
};
export interface TrustBadge {
  id: string;
  label: string;
  sublabel?: string;
  iconKey?: string;
  iconUrl?: string;
  ariaLabel?: string;
}
export type OverlayTrigger =
  | { type: "exit_intent" }
  | { type: "scroll_percent"; minPercent: number }
  | { type: "dwell_seconds"; minSeconds: number }
  | { type: "cart_value"; minCents?: number; maxCents?: number };
/** Use opaque overlay keys starting with a letter or underscore, followed by letters, digits, dots, underscores or hyphens. */
export interface OverlayVisitorState {
  impressions: Record<string, number>;
  lastDismissedAtMs: Record<string, number>;
  convertedKeys: string[];
}
type Channel = "email" | "sms";
export interface LeadCaptureConfig {
  channels: readonly Channel[];
  consentRequired: true;
  consentText: string;
  submitLabel?: string;
  privacyPolicyHref?: string;
}
interface Incentive {
  couponCode: string;
  label?: string;
  autoApply?: boolean;
}
export interface PromoOverlayConfig extends Promotion {
  heading: string;
  body?: string;
  badge?: string;
  triggers: readonly OverlayTrigger[];
  targeting?: Targeting & { includePathPrefixes?: readonly string[] };
  frequency?: {
    cooldownHours?: number;
    maxImpressions?: number;
    suppressAfterConversion?: boolean;
  };
  leadCapture?: LeadCaptureConfig;
  incentive?: Incentive;
}
export interface PromoOverlayInput {
  context: PromoContext;
  nowMs: number;
  state?: OverlayVisitorState;
  exitIntent?: boolean;
  scrollPercent?: number;
  dwellSeconds?: number;
  cartValueCents?: number;
}
interface Contact {
  tenantId: string;
  overlayKey: string;
  channel: Channel;
  pagePath: string;
  email?: string;
  phone?: string;
  utm?: Utm;
}
export interface LeadCapturedPayload extends Contact, Partial<Experiment> {
  event: "lead_captured";
  consentGranted: true;
  consentText: string;
  capturedAtIso: string;
}
export interface LeadCaptureInput extends Contact {
  consentGranted?: boolean;
  experiment?: Experiment;
  incentive?: Incentive;
  endpointUrl?: string;
  onLeadCaptured?: (payload: LeadCapturedPayload) => void | Promise<void>;
  timeoutMs?: number;
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new RangeError("Invalid promotion input");
}
function integer(n: number, min = 0, max = Number.MAX_SAFE_INTEGER) {
  check(Number.isSafeInteger(n) && n >= min && n <= max);
  return n;
}
function list(items: readonly unknown[]) {
  check(Array.isArray(items) && items.length);
}
function clean(s: string) {
  check(typeof s === "string" && !/\p{Cc}/u.test(s) && s.trim());
  return s.trim();
}
function validateCopy(...values: (string | undefined)[]) {
  for (const s of values) if (s !== undefined) clean(s);
}
function validateUrl(s?: string) {
  if (s === undefined) return;
  check(!/[\\\s]/u.test(clean(s)) && s === s.trim());
  if (s.startsWith("/")) check(!s.includes("//"));
  else check(/^https:\/\/[^/@?#]+(?:[/?#]|$)/i.test(s) && new URL(s).protocol === "https:");
}
function validateUtm(map: Utm = {}) {
  check(typeof map === "object" && !Array.isArray(map));
  for (const [k, v] of Object.entries(map)) {
    clean(k);
    clean(v);
  }
}
function validateExperiment(e?: Experiment) {
  if (e) {
    clean(e.experimentId);
    clean(e.variantKey);
  }
}
function targeted(
  config: Promotion,
  context: PromoContext,
  t: Targeting = {},
  prefixes?: readonly string[],
  defaults: string[] = [],
) {
  clean(config.key);
  for (const values of [t.countries, t.devices]) values?.forEach(clean);
  validateCopy(config.ctaLabel, context.countryCode, context.device);
  validateUrl(config.ctaHref);
  validateExperiment(config.experiment);
  validateUtm(t.utm);
  validateUtm(context.utm);
  const path = clean(context.pathname);
  check(path.startsWith("/") && !path.startsWith("//"));
  for (const paths of [prefixes, t.suppressOnPaths])
    paths?.forEach((pathname) =>
      check(clean(pathname).startsWith("/") && pathname === pathname.trim()),
    );
  const matches = (prefix: string) =>
    path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : prefix + "/");
  return (
    config.enabled === true &&
    !(t.suppressOnPaths ?? defaults).some(matches) &&
    (!prefixes || prefixes.some(matches)) &&
    (!t.countries || (!!context.countryCode && t.countries.includes(context.countryCode))) &&
    (!t.devices || (!!context.device && t.devices.includes(context.device))) &&
    Object.entries(t.utm ?? {}).every(([k, v]) => context.utm?.[k] === v)
  );
}

/** Rotates by activeIndex. Use {remaining} in copy for a formatted shipping shortfall. */
export function evaluateSmartBar(
  config: SmartBarConfig,
  { context, cart, dismissedKeys, activeIndex = 0 }: SmartBarInput,
) {
  const {
    messages,
    freeShippingThresholdCents: goal,
    targeting: t,
    ctaLabel,
    ctaHref,
    dismissible = false,
    experiment,
  } = config;
  list(messages);
  messages.forEach(clean);
  let message = messages[integer(activeIndex) % messages.length]!;
  const visible =
    targeted(config, context, t, t?.pathPrefixes) && !dismissedKeys?.includes(config.key);
  let remainingCents, unlocked, progressPercent;
  if (goal !== undefined) integer(goal);
  if (config.currencyCode !== undefined) check(/^[a-z]{3}$/i.test(config.currencyCode));
  for (const values of [config.excludedVariantIds, config.excludedTags]) values?.forEach(clean);
  if (goal !== undefined && cart) {
    integer(cart.subtotalCents);
    const total = computeEligibleSubtotalCents(cart.lines, config);
    remainingCents = Math.max(0, goal - total);
    unlocked = !remainingCents;
    progressPercent = unlocked ? 100 : Number((BigInt(total) * 100n) / BigInt(goal));
    const amount = formatMoneyCents(
      remainingCents,
      config.currencyCode ?? cart.currencyCode,
      "en-US",
    );
    message = message.replaceAll("{remaining}", amount);
  }
  return {
    visible,
    reason: visible ? undefined : "suppressed",
    message,
    remainingCents,
    unlocked,
    progressPercent,
    ctaLabel,
    ctaHref,
    dismissible,
    experiment,
  };
}

// Require a timezone on timestamps. Date.parse alone normalizes impossible days.
function parseDeadline(s: string) {
  const m =
    /^(\d{4}-\d\d-\d\d)(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.exec(
      s,
    );
  if (m) {
    const day = new Date(m[1]!);
    if (Number.isFinite(+day) && day.toISOString().startsWith(m[1]!)) return Date.parse(s);
  }
  return NaN;
}
export function evaluatePromoCountdown(config: PromoCountdownConfig, nowMs: number) {
  validateCopy(config.message, config.expiredMessage);
  const end =
    config.mode === "fixed"
      ? parseDeadline(config.endsAtIso)
      : integer(integer(config.startedAtMs) + integer(config.durationSeconds, 1, 604800) * 1000);
  const remainingMs = Math.max(0, end - integer(nowMs)) || 0;
  const expired = !remainingMs;
  const visible = !expired || (Number.isFinite(end) && config.onExpire === "show_expired_message");
  const n = Math.ceil(remainingMs / 1000);
  const days = Math.floor(n / 86400),
    hours = Math.floor(n / 3600) % 24,
    minutes = Math.floor(n / 60) % 60,
    seconds = n % 60;
  const formatted = [days, hours, minutes, seconds]
    .map((x) => String(x).padStart(2, "0"))
    .join(":");
  return {
    visible,
    expired,
    remainingMs,
    days,
    hours,
    minutes,
    seconds,
    formatted,
    message: (expired ? config.expiredMessage : config.message) ?? "",
  };
}

export function resolveTrustBadges(items: readonly TrustBadge[]) {
  check(Array.isArray(items));
  const result: TrustBadge[] = [];
  for (const b of items) {
    try {
      validateUrl(b.iconUrl);
      const badge: TrustBadge = { id: clean(b.id), label: clean(b.label) };
      for (const k of ["sublabel", "iconUrl", "iconKey", "ariaLabel"] as const)
        if (b[k] !== undefined) badge[k] = clean(b[k]);
      result.push(badge);
    } catch {
      /* Skip malformed badges independently. */
    }
  }
  return result;
}

function validateLead(config: LeadCaptureConfig) {
  check(
    config.consentRequired === true &&
      Array.isArray(config.channels) &&
      config.channels.length &&
      config.channels.every((channel) => channel === "email" || channel === "sms"),
  );
  clean(config.consentText);
  validateCopy(config.submitLabel);
  validateUrl(config.privacyPolicyHref);
}
function triggers(config: PromoOverlayConfig) {
  list(config.triggers);
  for (const t of config.triggers) {
    switch (t.type) {
      case "scroll_percent":
        integer(t.minPercent, 1, 100);
        break;
      case "dwell_seconds":
        integer(t.minSeconds, 0, 3600);
        break;
      case "cart_value":
        check(integer(t.minCents ?? 0) <= integer(t.maxCents ?? Number.MAX_SAFE_INTEGER));
        break;
      default:
        check(t.type === "exit_intent");
    }
  }
  return config.triggers;
}
export function evaluatePromoOverlay(config: PromoOverlayConfig, input: PromoOverlayInput) {
  const { key, frequency = {}, targeting, leadCapture, incentive, experiment } = config;
  const { state, scrollPercent = 0, dwellSeconds = 0, cartValueCents } = input;
  check(validKey(key));
  clean(config.heading);
  validateCopy(config.body, config.badge, incentive?.label);
  if (incentive) clean(incentive.couponCode);
  if (leadCapture) validateLead(leadCapture);
  integer(input.nowMs);
  integer(scrollPercent, 0, 100);
  integer(dwellSeconds);
  if (cartValueCents !== undefined) integer(cartValueCents);
  const hours = frequency.cooldownHours ?? 0;
  check(Number.isFinite(hours) && hours >= 0);
  const cap = integer(frequency.maxImpressions ?? Number.MAX_SAFE_INTEGER);
  const count = state && Object.hasOwn(state.impressions, key) ? state.impressions[key]! : 0;
  const last =
    state && Object.hasOwn(state.lastDismissedAtMs, key) ? state.lastDismissedAtMs[key] : undefined;
  let reason: string | undefined;
  if (
    !targeted(config, input.context, targeting, targeting?.includePathPrefixes, [
      "/checkout",
      "/checkouts",
    ])
  )
    reason = "suppressed";
  else if (integer(count) >= cap) reason = "cap";
  else if (frequency.suppressAfterConversion && state?.convertedKeys.includes(key))
    reason = "converted";
  else if (last !== undefined && input.nowMs - integer(last) < hours * 3600000) reason = "cooldown";
  const eligible = !reason;
  const matched = triggers(config).some((t) => {
    switch (t.type) {
      case "exit_intent":
        return input.exitIntent === true;
      case "scroll_percent":
        return scrollPercent >= t.minPercent;
      case "dwell_seconds":
        return dwellSeconds >= t.minSeconds;
      case "cart_value":
        return (
          cartValueCents !== undefined &&
          cartValueCents >= (t.minCents ?? 0) &&
          cartValueCents <= (t.maxCents ?? Infinity)
        );
    }
  });
  return {
    eligible,
    triggered: eligible && matched,
    reason,
    showIncentiveImmediately: eligible && !!incentive && !leadCapture,
    experiment,
  };
}

/** Each browser trigger fires once per mount. Re-evaluate eligibility with current cart and visitor state before opening. */
export function createOverlayTriggerController(
  config: PromoOverlayConfig,
  { onTrigger }: { onTrigger: (trigger: OverlayTrigger) => void },
) {
  const off: (() => void)[] = [];
  const active = typeof window !== "undefined" && typeof document !== "undefined" && config.enabled;
  for (const t of active ? triggers(config) : []) {
    // A single exit can emit both mouseout and mouseleave.
    let fired = false;
    const fire = () => {
      if (fired) return;
      fired = true;
      onTrigger(t);
    };
    if (t.type === "dwell_seconds") {
      const timer = window.setTimeout(fire, t.minSeconds * 1000);
      off.push(() => window.clearTimeout(timer));
    } else if (t.type === "scroll_percent") {
      const scroll = () => {
        const height = document.documentElement.scrollHeight - window.innerHeight;
        if (height > 0 && window.scrollY * 100 >= height * t.minPercent) fire();
      };
      window.addEventListener("scroll", scroll, { passive: true });
      off.push(() => window.removeEventListener("scroll", scroll));
    } else if (t.type === "exit_intent") {
      const exit = (e: MouseEvent) => {
        if (e.clientY <= 0 && !e.relatedTarget) fire();
      };
      for (const name of ["mouseleave", "mouseout"] as const) {
        document.addEventListener(name, exit);
        off.push(() => document.removeEventListener(name, exit));
      }
    }
  }
  return {
    dispose() {
      off.splice(0).forEach((fn) => fn());
    },
  };
}

// Only opaque campaign identifiers and counters may cross the storage boundary.
function validKey(k: string) {
  return typeof k === "string" && /^[a-z_][\w.-]*$/i.test(k);
}
function snapshot(s?: OverlayVisitorState): OverlayVisitorState {
  const counters = (map: Record<string, number> = {}) =>
    Object.fromEntries(
      Object.entries(map).filter(([k, v]) => validKey(k) && Number.isSafeInteger(v) && v >= 0),
    );
  return {
    impressions: counters(s?.impressions),
    lastDismissedAtMs: counters(s?.lastDismissedAtMs),
    convertedKeys: (s?.convertedKeys ?? []).filter(validKey),
  };
}
export function readOverlayState(storage?: Pick<Storage, "getItem">, key = "promo") {
  try {
    check(validKey(key));
    return snapshot(JSON.parse((storage ?? window.localStorage).getItem(key) ?? "{}"));
  } catch {
    return snapshot();
  }
}
/** Pass undefined to access localStorage inside the private-browsing guard. */
export function writeOverlayState(
  storage: Pick<Storage, "setItem"> | undefined,
  state: OverlayVisitorState,
  key = "promo",
) {
  try {
    if (validKey(key))
      (storage ?? window.localStorage).setItem(key, JSON.stringify(snapshot(state)));
  } catch {
    /* Storage may be disabled. */
  }
}

type LeadResult = { ok: true; incentive?: Incentive } | { ok: false; error: string };
export async function submitLeadCapture(
  config: LeadCaptureConfig,
  input: LeadCaptureInput,
): Promise<LeadResult> {
  if (input.consentGranted !== true) return { ok: false, error: "consent_required" };
  const {
    tenantId,
    overlayKey,
    channel,
    pagePath,
    utm,
    experiment: e,
    incentive,
    onLeadCaptured,
    endpointUrl,
    timeoutMs = 5000,
  } = input;
  try {
    validateLead(config);
    clean(tenantId);
    clean(overlayKey);
    check(clean(pagePath).startsWith("/"));
    validateCopy(incentive?.label);
    validateUtm(utm);
    validateExperiment(e);
    if (incentive) clean(incentive.couponCode);
    check(config.channels.includes(channel));
    validateUrl(endpointUrl);
    integer(timeoutMs, 1, 2147483647);
    const email = input.email === undefined ? undefined : clean(input.email);
    const phone = input.phone === undefined ? undefined : clean(input.phone).replace(/[ ()-]/g, "");
    if (channel === "email" || email) {
      check(
        config.channels.includes("email") &&
          email &&
          email.length <= 254 &&
          email.indexOf("@") <= 64 &&
          email
            .split("@")[1]
            ?.split(".")
            .every(
              (label) => label.length <= 63 && !label.startsWith("-") && !label.endsWith("-"),
            ) &&
          /^[\w.!#$%&'*+/=?^\x60{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email) &&
          !/(^\.|\.\.|\.@|@\.)/.test(email),
      );
    }
    if (channel === "sms" || phone !== undefined)
      check(config.channels.includes("sms") && phone && /^\+[1-9]\d{6,14}$/.test(phone));
    const payload: LeadCapturedPayload = {
      event: "lead_captured",
      tenantId,
      overlayKey,
      channel,
      ...(email && { email }),
      ...(phone && { phone }),
      consentGranted: true,
      consentText: config.consentText,
      pagePath,
      ...(utm && { utm }),
      ...(e && { experimentId: e.experimentId, variantKey: e.variantKey }),
      capturedAtIso: new Date().toISOString(),
    };
    if (onLeadCaptured) await onLeadCaptured(payload);
    else {
      check(endpointUrl);
      const response = await fetch(endpointUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { ok: false, error: "delivery_failed" };
      }
    }
    return { ok: true, ...(incentive && { incentive }) };
  } catch {
    return { ok: false, error: "capture_failed" };
  }
}
