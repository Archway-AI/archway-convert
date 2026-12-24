import type { Cart } from "./cart.js";
import {
  formatMoneyCents,
  computeEligibleSubtotalCents,
  type ProgressBarExclusions,
} from "./progress-bar.js";

type Utm = Readonly<Record<string, string>>;
export interface PromoContext {
  pathname: string;
  countryCode?: string | undefined;
  device?: string | undefined;
  utm?: Utm | undefined;
}
interface Targeting {
  countries?: readonly string[] | undefined;
  devices?: readonly string[] | undefined;
  utm?: Utm | undefined;
  suppressOnPaths?: readonly string[] | undefined;
}
interface Experiment {
  experimentId: string;
  variantKey: string;
}
export interface PromoStyle {
  readonly bgColor?: string | undefined;
  readonly textColor?: string | undefined;
  readonly accentColor?: string | undefined;
  readonly accentTextColor?: string | undefined;
  readonly borderRadiusPx?: number | undefined;
  readonly imageUrl?: string | undefined;
}
interface Promotion {
  key: string;
  enabled: boolean;
  ctaLabel?: string | undefined;
  ctaHref?: string | undefined;
  style?: PromoStyle | undefined;
  experiment?: Experiment | undefined;
}
export interface SmartBarConfig extends Promotion, ProgressBarExclusions {
  messages: readonly string[];
  completedMessage?: string | undefined;
  freeShippingThresholdCents?: number | undefined;
  currencyCode?: string | undefined;
  locale?: string | undefined;
  dismissible?: boolean | undefined;
  rotationSeconds?: number | undefined;
  targeting?: (Targeting & { pathPrefixes?: readonly string[] | undefined }) | undefined;
}
export interface SmartBarInput {
  context: PromoContext;
  cart?: Cart | undefined;
  dismissedKeys?: readonly string[] | undefined;
  activeIndex?: number | undefined;
}
export type PromoCountdownConfig = (
  | { mode: "fixed"; endsAtIso: string }
  | { mode: "evergreen"; durationSeconds: number; startedAtMs: number }
) & {
  message?: string | undefined;
  onExpire?: "hide" | "show_expired_message" | undefined;
  expiredMessage?: string | undefined;
};
export interface TrustBadge {
  id: string;
  label: string;
  sublabel?: string | undefined;
  iconKey?: string | undefined;
  iconUrl?: string | undefined;
  ariaLabel?: string | undefined;
}
export type OverlayTrigger =
  | { type: "exit_intent" }
  | { type: "scroll_percent"; minPercent: number }
  | { type: "dwell_seconds"; minSeconds: number }
  | { type: "cart_value"; minCents?: number | undefined; maxCents?: number | undefined };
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
  submitLabel?: string | undefined;
  privacyPolicyHref?: string | undefined;
}
interface Incentive {
  couponCode: string;
  label?: string | undefined;
  autoApply?: boolean | undefined;
}
interface LeadReward {
  incentive?: Incentive | undefined;
}
export interface PromoOverlayConfig extends Promotion {
  heading: string;
  body?: string | undefined;
  badge?: string | undefined;
  teaserLabel?: string | undefined;
  twoStepCapture?: boolean | undefined;
  triggers: readonly OverlayTrigger[];
  targeting?: (Targeting & { includePathPrefixes?: readonly string[] | undefined }) | undefined;
  frequency?:
    | {
        cooldownHours?: number | undefined;
        maxImpressions?: number | undefined;
        suppressAfterConversion?: boolean | undefined;
      }
    | undefined;
  leadCapture?: LeadCaptureConfig | undefined;
  incentive?: Incentive | undefined;
}
export interface PromoOverlayInput {
  context: PromoContext;
  nowMs: number;
  state?: OverlayVisitorState | undefined;
  exitIntent?: boolean | undefined;
  scrollPercent?: number | undefined;
  dwellSeconds?: number | undefined;
  cartValueCents?: number | undefined;
}
interface Contact {
  tenantId: string;
  overlayKey: string;
  channel: Channel;
  pagePath: string;
  email?: string | undefined;
  phone?: string | undefined;
  utm?: Utm | undefined;
}
export interface LeadCapturedPayload extends Contact, Partial<Experiment> {
  event: "lead_captured";
  consentGranted: true;
  consentText: string;
  capturedAtIso: string;
}
export interface LeadCaptureInput extends Contact {
  consentGranted?: boolean | undefined;
  experiment?: Experiment | undefined;
  endpointUrl?: string | undefined;
  /**
   * Resolve with `{ incentive }` to reveal a server-issued reward after delivery. Convert's
   * `POST /v1/promos/leads` answers 202 with `{ accepted: true, promoKey, incentive? }`, where
   * `incentive` is `{ couponCode, label?, autoApply? }` and appears only when the overlay configures
   * one. `POST /v1/promos` never sends that incentive for an overlay with `leadCapture`.
   */
  onLeadCaptured?:
    ((payload: LeadCapturedPayload) => void | LeadReward | Promise<void | LeadReward>) | undefined;
  timeoutMs?: number | undefined;
}

const MAX = Number.MAX_SAFE_INTEGER;
const { hasOwn, entries } = Object;
const { isArray } = Array;
const BAD_C = /[\p{Cc}\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/u;
const BAD_D = /[\p{Cc}\p{Cf}\u2028\u2029\\]/u;
const BAD_U = /\s|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i;
const PROTO = /^(?:__proto__|constructor|prototype)$/;
const PUBLIC_HOST =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LOCAL_HOST = /(?:^|\.)(?:localhost|local|internal|localdomain|home\.arpa)$/;
const DOT_SEG = /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i;
const isRec = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !isArray(v);
const isInt = (n: unknown, lo = 0, hi = MAX): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= lo && n <= hi;
const badUrl = (s: string) => BAD_D.test(s) || BAD_U.test(s);
function fail(): never {
  throw new RangeError("Invalid promotion input");
}
function ok(v: unknown): asserts v {
  if (!v) fail();
}
function int(n: number, lo = 0, hi = MAX) {
  ok(isInt(n, lo, hi));
  return n;
}
function clean(s: string) {
  ok(typeof s === "string" && !BAD_C.test(s) && s.trim());
  return s.trim();
}
function copy(...vals: (string | undefined)[]) {
  for (const s of vals) if (s !== undefined) clean(s);
}
function url(s?: string) {
  if (s === undefined) return;
  ok(typeof s === "string" && s && s === s.trim() && !badUrl(s));
  const b = s.split(/[?#]/, 1)[0]!;
  ok(!DOT_SEG.test(b));
  if (s.startsWith("/")) {
    ok(!b.includes("//") && !/%(?:2f|5c)/i.test(b));
  } else {
    ok(/^https:\/\/[^/@?#]+(?:[/?#]|$)/i.test(s));
    const h = new URL(s).hostname;
    ok(PUBLIC_HOST.test(h) && !LOCAL_HOST.test(h));
  }
}
function safePath(raw: string, lit = false) {
  const s = clean(raw);
  ok((!lit || raw === s) && s.startsWith("/") && !s.startsWith("//") && !badUrl(s));
  return s;
}
function normPath(raw: string, lit = false) {
  const s = safePath(raw, lit);
  let dec: string;
  try {
    dec = decodeURIComponent(s.split(/[?#]/, 1)[0]!);
  } catch {
    fail();
  }
  ok(!BAD_D.test(dec) && dec.startsWith("/") && !dec.startsWith("//"));
  const p = new URL(dec, "https://x.invalid").pathname.replace(/\/{2,}/g, "/").toLowerCase();
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}
function utmMap(m?: Utm) {
  if (m === undefined) return undefined;
  ok(isRec(m));
  const out: Record<string, string> = {};
  for (const [k, v] of entries(m)) {
    const key = clean(k),
      val = clean(v);
    if (!PROTO.test(key)) out[key] = val;
  }
  return out;
}
function expVal(e?: Experiment) {
  return e ? { experimentId: clean(e.experimentId), variantKey: clean(e.variantKey) } : undefined;
}
function targeted(
  c: Promotion,
  ctx: PromoContext,
  t: Targeting = {},
  pre?: readonly string[],
  defs: readonly string[] = [],
) {
  clean(c.key);
  for (const a of [t.countries, t.devices]) a?.forEach(clean);
  copy(c.ctaLabel, ctx.countryCode, ctx.device);
  url(c.ctaHref);
  expVal(c.experiment);
  const want = utmMap(t.utm),
    got = utmMap(ctx.utm),
    p = normPath(ctx.pathname),
    norm = (a?: readonly string[]) => a?.map((x) => normPath(x, true)),
    inc = norm(pre),
    sup = norm(t.suppressOnPaths ?? defs)!,
    hit = (x: string) => x === "/" || p === x || p.startsWith(x + "/");
  return (
    c.enabled === true &&
    !sup.some(hit) &&
    (!inc || inc.some(hit)) &&
    (!t.countries || (!!ctx.countryCode && t.countries.includes(ctx.countryCode))) &&
    (!t.devices || (!!ctx.device && t.devices.includes(ctx.device))) &&
    entries(want ?? {}).every(([k, v]) => !!got && hasOwn(got, k) && got[k] === v)
  );
}

export function evaluateSmartBar(
  config: SmartBarConfig,
  { context, cart, dismissedKeys, activeIndex = 0 }: SmartBarInput,
) {
  const {
    messages: m,
    completedMessage: d,
    freeShippingThresholdCents: g,
    targeting: t,
    ctaLabel,
    ctaHref,
    dismissible = false,
    experiment,
    currencyCode: c,
    locale,
    excludedVariantIds: ev,
    excludedTags: et,
  } = config;
  ok(isArray(m) && m.length);
  m.forEach(clean);
  let message = m[int(activeIndex) % m.length]!;
  let visible =
    targeted(config, context, t, t?.pathPrefixes) && !dismissedKeys?.includes(config.key);
  let reason: string | undefined = visible ? undefined : "suppressed";
  let remainingCents, unlocked, progressPercent;
  if (g !== undefined) int(g);
  if (c !== undefined) ok(/^[a-z]{3}$/i.test(c));
  copy(locale, d);
  ev?.forEach(clean);
  et?.forEach(clean);
  if (g !== undefined && cart && c && c.toUpperCase() !== cart.currencyCode.toUpperCase()) {
    visible = false;
    reason = "currency_mismatch";
  } else if (g !== undefined && cart) {
    int(cart.subtotalCents);
    const total = computeEligibleSubtotalCents(cart.lines, config);
    const rem = Math.max(0, g - total);
    remainingCents = rem;
    unlocked = !rem;
    progressPercent = unlocked ? 100 : Number((BigInt(total) * 100n) / BigInt(g));
    message =
      unlocked && d !== undefined
        ? d.trim()
        : message.replaceAll("{remaining}", () =>
            formatMoneyCents(rem, c ?? cart.currencyCode, locale ?? "en-US"),
          );
  } else if (message.includes("{remaining}")) {
    visible = false;
    reason = "suppressed";
  }
  return {
    visible,
    reason,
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

function parseDeadline(s: string) {
  const m =
    /^(\d{4}-\d\d-\d\d)(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.exec(
      s,
    );
  if (m) {
    const d = new Date(m[1]!);
    if (Number.isFinite(+d) && d.toISOString().startsWith(m[1]!)) return Date.parse(s);
  }
  return NaN;
}
export function evaluatePromoCountdown(config: PromoCountdownConfig, nowMs: number) {
  copy(config.message, config.expiredMessage);
  const end =
    config.mode === "fixed"
      ? parseDeadline(config.endsAtIso)
      : int(int(config.startedAtMs) + int(config.durationSeconds, 1, 604800) * 1000);
  const remainingMs = Math.max(0, end - int(nowMs)) || 0,
    expired = !remainingMs,
    visible = !expired || (Number.isFinite(end) && config.onExpire === "show_expired_message"),
    n = Math.ceil(remainingMs / 1000),
    parts = [
      Math.floor(n / 86400),
      Math.floor(n / 3600) % 24,
      Math.floor(n / 60) % 60,
      n % 60,
    ] as const,
    [days, hours, minutes, seconds] = parts,
    formatted = parts.map((x) => String(x).padStart(2, "0")).join(":");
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
  ok(isArray(items));
  const out: TrustBadge[] = [],
    seen = new Set<string>();
  for (const b of items) {
    try {
      url(b.iconUrl);
      const id = clean(b.id);
      if (seen.has(id)) continue;
      const badge: TrustBadge = { id, label: clean(b.label) };
      for (const k of ["sublabel", "iconUrl", "iconKey", "ariaLabel"] as const)
        if (b[k] !== undefined) badge[k] = clean(b[k]);
      seen.add(id);
      out.push(badge);
    } catch {}
  }
  return out;
}

function validateLead(c: LeadCaptureConfig) {
  ok(
    c.consentRequired === true &&
      isArray(c.channels) &&
      c.channels.length &&
      new Set(c.channels).size === c.channels.length &&
      c.channels.every((ch) => ch === "email" || ch === "sms"),
  );
  const text = clean(c.consentText);
  copy(c.submitLabel);
  url(c.privacyPolicyHref);
  return text;
}
function triggers(c: PromoOverlayConfig) {
  ok(isArray(c.triggers) && c.triggers.length);
  for (const t of c.triggers) {
    if (t.type === "scroll_percent") int(t.minPercent, 1, 100);
    else if (t.type === "dwell_seconds") int(t.minSeconds, 0, 3600);
    else if (t.type === "cart_value") ok(int(t.minCents ?? 0) <= int(t.maxCents ?? MAX));
    else ok(t.type === "exit_intent");
  }
  return c.triggers;
}
export function evaluatePromoOverlay(config: PromoOverlayConfig, input: PromoOverlayInput) {
  const {
    key,
    frequency: {
      cooldownHours: hrs = 0,
      maxImpressions: maxI = MAX,
      suppressAfterConversion: sc,
    } = {},
    targeting: tg,
    leadCapture: lc,
    incentive: inc,
    experiment,
  } = config;
  const { state: st, scrollPercent: sp = 0, dwellSeconds: dw = 0, cartValueCents: cv } = input;
  ok(validKey(key));
  clean(config.heading);
  copy(config.body, config.badge, inc?.label);
  if (inc) clean(inc.couponCode);
  if (lc) validateLead(lc);
  int(input.nowMs);
  int(sp, 0, 100);
  int(dw);
  if (cv !== undefined) int(cv);
  ok(Number.isFinite(hrs) && hrs >= 0);
  const cap = int(maxI);
  const get = (m?: Record<string, number>) => (m && hasOwn(m, key) ? m[key] : undefined);
  const cnt = get(st?.impressions) ?? 0,
    last = get(st?.lastDismissedAtMs);
  if (last !== undefined) int(last);
  const reason = !targeted(config, input.context, tg, tg?.includePathPrefixes, [
    "/checkout",
    "/checkouts",
  ])
    ? "suppressed"
    : int(cnt) >= cap
      ? "cap"
      : sc && st?.convertedKeys.includes(key)
        ? "converted"
        : hrs > 0 && last !== undefined && input.nowMs - last < hrs * 3600000
          ? "cooldown"
          : undefined;
  const eligible = !reason;
  const matched = triggers(config).some((t) =>
    t.type === "exit_intent"
      ? input.exitIntent === true
      : t.type === "scroll_percent"
        ? sp >= t.minPercent
        : t.type === "dwell_seconds"
          ? dw >= t.minSeconds
          : cv !== undefined && cv >= (t.minCents ?? 0) && cv <= (t.maxCents ?? Infinity),
  );
  return {
    eligible,
    triggered: eligible && matched,
    reason,
    showIncentiveImmediately: eligible && !!inc && !lc,
    experiment,
  };
}

function on(el: EventTarget, name: string, fn: EventListener, opts?: AddEventListenerOptions) {
  el.addEventListener(name, fn, opts);
  return () => el.removeEventListener(name, fn);
}

export function createOverlayTriggerController(
  config: PromoOverlayConfig,
  { onTrigger }: { onTrigger: (trigger: OverlayTrigger) => void },
) {
  const off: (() => void)[] = [];
  if (typeof window === "undefined" || typeof document === "undefined" || config.enabled !== true)
    return { dispose() {} };
  const win = window,
    doc = document;
  for (const t of triggers(config)) {
    let fired = false,
      detach: (() => void) | undefined;
    const fire = () => {
      if (fired) return;
      fired = true;
      detach?.();
      onTrigger(t);
    };
    if (t.type === "dwell_seconds") {
      const id = win.setTimeout(fire, t.minSeconds * 1000);
      detach = () => win.clearTimeout(id);
    } else if (t.type === "scroll_percent") {
      detach = on(
        win,
        "scroll",
        () => {
          const h = (doc.documentElement?.scrollHeight ?? 0) - win.innerHeight;
          if (h > 0 && win.scrollY * 100 >= h * t.minPercent) fire();
        },
        { passive: true },
      );
    } else if (t.type === "exit_intent") {
      const onExit: EventListener = (e) => {
        const m = e as MouseEvent;
        if (m.clientY <= 0 && !m.relatedTarget) fire();
      };
      const a = on(doc, "mouseleave", onExit),
        b = on(doc, "mouseout", onExit);
      detach = () => {
        a();
        b();
      };
    }
    if (detach) off.push(detach);
  }
  return {
    dispose() {
      off.splice(0).forEach((fn) => fn());
    },
  };
}

function validKey(k: unknown): k is string {
  return typeof k === "string" && /^[a-z_][\w.-]*$/i.test(k) && !PROTO.test(k);
}
function snapshot(s?: unknown): OverlayVisitorState {
  const o = isRec(s) ? s : {};
  const map = (m: unknown): Record<string, number> =>
    Object.fromEntries(
      isRec(m)
        ? entries(m).filter((e): e is [string, number] => validKey(e[0]) && isInt(e[1]))
        : [],
    );
  return {
    impressions: map(o.impressions),
    lastDismissedAtMs: map(o.lastDismissedAtMs),
    convertedKeys: isArray(o.convertedKeys) ? o.convertedKeys.filter(validKey) : [],
  };
}
export function readOverlayState(storage?: { getItem(k: string): string | null }, key = "promo") {
  try {
    ok(validKey(key));
    return snapshot(JSON.parse((storage ?? window.localStorage).getItem(key) ?? "{}"));
  } catch {
    return snapshot();
  }
}
export function writeOverlayState(
  storage: { setItem(k: string, v: string): void } | undefined,
  state: OverlayVisitorState,
  key = "promo",
) {
  try {
    if (validKey(key))
      (storage ?? window.localStorage).setItem(key, JSON.stringify(snapshot(state)));
  } catch {}
}

type LeadResult = { ok: true; incentive?: Incentive | undefined } | { ok: false; error: string };
function rewardOf(r: unknown): Incentive | undefined {
  try {
    const i = isRec(r) && r.incentive;
    if (!isRec(i)) return;
    return {
      couponCode: clean(i.couponCode as string),
      ...(i.label !== undefined && { label: clean(i.label as string) }),
      ...(typeof i.autoApply === "boolean" && { autoApply: i.autoApply }),
    };
  } catch {}
}
export async function submitLeadCapture(
  config: LeadCaptureConfig,
  input: LeadCaptureInput,
): Promise<LeadResult> {
  if (!isRec(input) || input.consentGranted !== true)
    return { ok: false, error: "consent_required" };
  try {
    const { onLeadCaptured: cb, endpointUrl: ep, timeoutMs: ms = 5000, channel: ch } = input;
    const { channels } = config;
    const consentText = validateLead(config),
      tenantId = clean(input.tenantId),
      overlayKey = clean(input.overlayKey),
      pagePath = safePath(input.pagePath),
      utm = utmMap(input.utm),
      e = expVal(input.experiment);
    ok(validKey(overlayKey) && channels.includes(ch));
    url(ep);
    int(ms, 1, 2147483647);
    const opt = (v?: string) => (v === undefined ? undefined : clean(v));
    const email = opt(input.email),
      phone = opt(input.phone)?.replace(/[ ()-]/g, "");
    if (ch === "email" || email !== undefined)
      ok(
        channels.includes("email") &&
          email &&
          email.length <= 254 &&
          email.indexOf("@") <= 64 &&
          /^[\w.!#$%&'*+/=?^\x60{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(
            email,
          ) &&
          !/(^\.|\.\.|\.@|@\.)/.test(email),
      );
    if (ch === "sms" || phone !== undefined)
      ok(channels.includes("sms") && phone && /^\+[1-9]\d{6,14}$/.test(phone));
    const payload: LeadCapturedPayload = {
      event: "lead_captured",
      tenantId,
      overlayKey,
      channel: ch,
      ...(email && { email }),
      ...(phone && { phone }),
      consentGranted: true,
      consentText,
      pagePath,
      ...(utm && { utm }),
      ...(e && { experimentId: e.experimentId, variantKey: e.variantKey }),
      capturedAtIso: new Date().toISOString(),
    };
    let reward: unknown;
    if (cb) reward = await cb(payload);
    else {
      ok(ep);
      const ac = new AbortController(),
        timer = setTimeout(() => ac.abort(), ms);
      try {
        const res = await fetch(ep, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: ac.signal,
          redirect: "error",
          credentials: "omit",
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return { ok: false, error: "delivery_failed" };
        }
        reward = await res.json().catch(() => {});
      } finally {
        clearTimeout(timer);
      }
    }
    const incentive = rewardOf(reward);
    return { ok: true, ...(incentive && { incentive }) };
  } catch {
    return { ok: false, error: "capture_failed" };
  }
}
