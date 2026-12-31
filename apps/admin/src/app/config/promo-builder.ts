import { formatMinorUnitsMoney } from "../../money";
import {
  currencyDigits,
  currencyDigitsOrUndefined,
  formatMinorUnits,
  parseDecimalMoneyToMinorUnits,
} from "@archwayai/convert-config/currency";
import {
  HexColorSchema,
  PromoStyleSchema,
  PromoPlacementSchema,
} from "@archwayai/convert-config/schema";

export type Json = { [key: string]: unknown };
export type Built = { readonly ok: true; readonly profile: Json } | Failure;
export type Failure = { readonly ok: false; readonly message: string };

export const MALFORMED_MESSAGE =
  "Fix JSON syntax in convert-profile.json before using guided builders.";
export const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const OVERLAY_KEY_RE = /^[a-z_][a-z0-9_.-]{0,127}$/;
const SLOT_REF_RE = /^(?:doppler|vault|kms|aws-sm|gcp-sm|env|slot):[A-Za-z0-9._:/-]+$/;
const UNSAFE_RE = /[<>\p{Cc}\p{Cf}\u2028\u2029]/u;

export const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const entries = (profile: Json, collection: string): readonly unknown[] => {
  const value = profile[collection];
  return Array.isArray(value) ? value : [];
};
/** Whether promos can be merged in: a missing list is fine, any other value must not be replaced. */
export const hasPromoList = (profile: Json) =>
  profile["promoPlacements"] === undefined || Array.isArray(profile["promoPlacements"]);
export const fail = (message: string): Failure => ({ ok: false, message });

export function readDraft(text: string): Json | null {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

export function upsert(profile: Json, collection: string, entry: Json, field = "key"): Json {
  const current = entries(profile, collection);
  const index = current.findIndex((item) => isObject(item) && item[field] === entry[field]);
  return {
    ...profile,
    [collection]: index === -1 ? [...current, entry] : current.with(index, entry),
  };
}

export const findEntry = (
  profile: Json | null,
  collection: string,
  key: string,
  field = "key",
): Json | undefined =>
  profile
    ? entries(profile, collection).find(
        (item): item is Json => isObject(item) && item[field] === key,
      )
    : undefined;

export const str = (value: unknown, fallback = "") =>
  typeof value === "string" ? value : fallback;
export const numeric = (value: unknown, fallback = "") =>
  typeof value === "number" ? String(value) : fallback;
export const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
export const objects = (value: unknown): readonly Json[] => list(value).filter(isObject);

export function plain(value: string, label: string, max: number): string | Failure {
  const text = value.trim();
  if (!text) return fail(`Enter ${label}.`);
  if (text.length > max) return fail(`Keep ${label} to ${max} characters.`);
  if (UNSAFE_RE.test(text))
    return fail(`Remove angle brackets and control characters from ${label}.`);
  return text;
}
export const failed = (value: unknown): value is Failure =>
  isObject(value) && value["ok"] === false;

export function wholeNumber(
  value: string,
  label: string,
  min: number,
  max: number,
): number | Failure {
  const number = Number(value);
  if (value.trim() === "" || !Number.isInteger(number) || number < min || number > max)
    return fail(`Enter ${label} as a whole number from ${min} to ${max}.`);
  return number;
}

export const slug = (label: string) =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 128);

export const splitList = (value: string) =>
  value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

/** `cart_value` triggers have no guided fields, so an edit can only keep the existing one. */
export type PromoTrigger = "exit_intent" | "scroll_percent" | "dwell_seconds" | "cart_value";

function waitLabel(hours: number) {
  const days = hours / 24;
  return hours > 0 && Number.isInteger(days)
    ? `${days} ${days === 1 ? "day" : "days"}`
    : `${hours} ${hours === 1 ? "hour" : "hours"}`;
}

/** The focused popup editor can edit independent triggers. The guided builder
 * still edits its first trigger and carries the others through unchanged. */
export function popupFields(entry?: Json) {
  const triggers = objects(entry?.["triggers"]);
  const kinds = new Set(triggers.map((row) => row["type"]));
  const targeting = entry?.["targeting"];
  const frequency = entry?.["frequency"];
  const incentive = entry?.["incentive"];
  return {
    simple: !kinds.has("cart_value") && kinds.size === triggers.length,
    exit: kinds.has("exit_intent"),
    scroll: entry
      ? numeric(triggers.find((row) => row["type"] === "scroll_percent")?.["minPercent"])
      : "50",
    dwell: numeric(triggers.find((row) => row["type"] === "dwell_seconds")?.["minSeconds"]),
    cooldown:
      isObject(frequency) && typeof frequency["cooldownHours"] === "number"
        ? waitLabel(frequency["cooldownHours"])
        : "",
    countries: isObject(targeting) ? list(targeting["countries"]).join(", ") : "",
    hidden: isObject(targeting) ? list(targeting["suppressOnPaths"]).join("\n") : "",
    coupon: isObject(incentive) ? str(incentive["couponCode"]) : "",
  };
}

export interface PromoForm {
  readonly experimentKey?: string;
  readonly popup?: ReturnType<typeof popupFields>;
  readonly kind: "promo_bar" | "promo_overlay";
  readonly enabled?: boolean;
  readonly key: string;
  readonly message: string;
  readonly secondMessage: string;
  readonly rotationSeconds: string;
  readonly completedMessage: string;
  readonly freeShippingThreshold: string;
  readonly countdown: "none" | "fixed" | "evergreen";
  readonly timeZone?: string;
  readonly endsAt: string;
  readonly durationHours: string;
  readonly heading: string;
  readonly teaserLabel: string;
  readonly trigger: PromoTrigger;
  readonly triggerValue: string;
  readonly leadCapture: boolean;
  readonly email: boolean;
  readonly sms: boolean;
  readonly twoStepCapture: boolean;
  readonly consentText: string;
  readonly submitLabel: string;
  readonly slotRef: string;
  readonly styleBgColor: string;
  readonly styleTextColor: string;
  readonly styleAccentColor: string;
  readonly styleAccentTextColor: string;
  readonly styleBorderRadiusPx: string;
  readonly styleImageUrl: string;
}

export const promoDefaults: PromoForm = {
  kind: "promo_bar",
  enabled: true,
  key: "new-promo",
  message: "Free shipping on orders over $50",
  secondMessage: "",
  rotationSeconds: "",
  completedMessage: "You unlocked free shipping",
  freeShippingThreshold: "50",
  countdown: "none",
  endsAt: "",
  durationHours: "48",
  heading: "Get early access to the next drop",
  teaserLabel: "",
  trigger: "exit_intent",
  triggerValue: "50",
  leadCapture: false,
  email: true,
  sms: false,
  twoStepCapture: false,
  consentText: "I agree to receive marketing messages. Unsubscribe anytime.",
  submitLabel: "Notify me",
  slotRef: "",
  styleBgColor: "",
  styleTextColor: "",
  styleAccentColor: "",
  styleAccentTextColor: "",
  styleBorderRadiusPx: "",
  styleImageUrl: "",
};

function localDateTime(iso: string, timeZone = "UTC"): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const part = (name: string) => parts.find((p) => p.type === name)!.value;
  return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}`;
}

// Try the offsets on both sides of a clock change. A gap has no matching
// instant and an overlapping hour has two. Neither is safe to guess.
function deadline(value: string, timeZone = "UTC") {
  const wall = Date.parse(value + "Z");
  if (!Number.isFinite(wall)) return null;
  const matches = new Set<string>();
  for (const delta of [-86400000, 0, 86400000]) {
    const probe = wall + delta;
    const local = localDateTime(new Date(probe).toISOString(), timeZone);
    const iso = new Date(wall + probe - Date.parse(local + "Z")).toISOString();
    if (localDateTime(iso, timeZone) === value) matches.add(iso);
  }
  return matches.size === 1 ? [...matches][0] : null;
}

/** The currency whose precision applies: an omitted or unknown code defaults to USD (2 decimals). */
export const promoCurrency = (entry: Json | undefined) => {
  const code = str(entry?.["currencyCode"], "USD");
  return currencyDigitsOrUndefined(code) === undefined ? "USD" : code;
};

/** Saved minor units as typed text without trailing decimal zeros, matching `block-builder.ts:major`. */
function formatThreshold(cents: unknown, entry: Json): string {
  if (typeof cents !== "number" || !Number.isSafeInteger(cents) || cents < 0) return "";
  const exact = formatMinorUnits(cents, promoCurrency(entry));
  return exact.includes(".") ? exact.replace(/\.?0+$/, "") : exact;
}

/** Keeps countdown copy when the mode changes, and everything else when it does not. */
function countdownBase(existing: Json | undefined, mode: string): Json {
  const countdown = existing?.["countdown"];
  if (!isObject(countdown)) return { mode };
  if (countdown["mode"] === mode) return { ...countdown };
  const {
    endsAtIso: _ends,
    durationSeconds: _duration,
    startedAtMs: _started,
    ...copy
  } = countdown;
  return { ...copy, mode };
}

function buildStyle(form: PromoForm, existing: unknown): Json | undefined | Failure {
  const style: Json = isObject(existing) ? { ...existing } : {};
  for (const [key, raw, label] of [
    ["bgColor", form.styleBgColor, "background color"],
    ["textColor", form.styleTextColor, "text color"],
    ["accentColor", form.styleAccentColor, "accent color"],
    ["accentTextColor", form.styleAccentTextColor, "accent text color"],
  ] as const) {
    const value = raw.trim();
    if (!value) {
      delete style[key];
      continue;
    }
    if (!HexColorSchema.safeParse(value).success) {
      return fail(`Enter ${label} as a 3- or 6-digit hex color such as #1c1917.`);
    }
    style[key] = value;
  }
  if (form.styleBorderRadiusPx.trim()) {
    const radius = wholeNumber(form.styleBorderRadiusPx, "corner radius", 0, 32);
    if (failed(radius)) return radius;
    style["borderRadiusPx"] = radius;
  } else delete style["borderRadiusPx"];

  const imageUrl = form.styleImageUrl.trim();
  if (imageUrl) {
    if (!PromoStyleSchema.shape.imageUrl.safeParse(imageUrl).success) {
      return fail("Enter image URL as a public HTTPS URL.");
    }
    style["imageUrl"] = imageUrl;
  } else delete style["imageUrl"];

  return Object.keys(style).length > 0 ? style : undefined;
}

function promoBar(form: PromoForm, existing: Json | undefined): Json | Failure {
  if (!KEY_RE.test(form.key))
    return fail("Use a key of lowercase letters, numbers, hyphens or underscores.");
  const messages: unknown[] = [];
  for (const [value, label] of [
    [form.message, "a message"],
    [form.secondMessage, "the second message"],
  ] as const) {
    if (!value.trim() && messages.length) continue;
    const text = plain(value, label, 500);
    if (failed(text)) return text;
    messages.push(text);
  }
  messages.push(...list(existing?.["messages"]).slice(2));
  const entry: Json = { ...existing, kind: "promo_bar", key: form.key, messages };
  if (form.rotationSeconds.trim()) {
    const seconds = wholeNumber(form.rotationSeconds, "rotation interval", 3, 60);
    if (failed(seconds)) return seconds;
    entry["rotationSeconds"] = seconds;
  } else delete entry["rotationSeconds"];
  if (form.completedMessage.trim()) {
    const text = plain(form.completedMessage, "the completed message", 500);
    if (failed(text)) return text;
    entry["completedMessage"] = text;
  } else delete entry["completedMessage"];
  const threshold = form.freeShippingThreshold.trim();
  if (threshold) {
    const currencyCode = promoCurrency(existing);
    const cents = parseDecimalMoneyToMinorUnits(threshold, currencyCode);
    if (cents === undefined) {
      const digits = currencyDigits(currencyCode);
      return fail(
        `Enter the free shipping threshold as an amount of 0 or more${
          digits ? ` with up to ${digits} decimals` : " without decimals"
        }.`,
      );
    }
    entry["freeShippingThresholdCents"] = cents;
  } else delete entry["freeShippingThresholdCents"];
  if (form.countdown === "fixed") {
    if (!form.endsAt) return fail("Choose when the countdown ends.");
    const countdown = countdownBase(existing, "fixed");
    // The input has minute precision, so an untouched value keeps the exact saved instant.
    if (localDateTime(str(countdown["endsAtIso"]), form.timeZone) !== form.endsAt) {
      const ends = deadline(form.endsAt, form.timeZone);
      if (!ends) return fail("Choose a valid end time outside the skipped or repeated hour.");
      countdown["endsAtIso"] = ends;
    }
    entry["countdown"] = countdown;
  } else if (form.countdown === "evergreen") {
    const seconds = Math.round(Number(form.durationHours) * 3600);
    if (!form.durationHours.trim() || !(seconds >= 1 && seconds <= 604800))
      return fail("Enter an evergreen duration from 1 second up to 168 hours.");
    entry["countdown"] = { ...countdownBase(existing, "evergreen"), durationSeconds: seconds };
  } else delete entry["countdown"];
  const style = buildStyle(form, existing?.["style"]);
  if (failed(style)) return style;
  if (style) entry["style"] = style;
  else delete entry["style"];
  return entry;
}

function overlayTrigger(form: PromoForm, current: unknown): Json | Failure {
  if (form.trigger === "cart_value")
    return isObject(current) && current["type"] === "cart_value"
      ? current
      : fail("Add cart value triggers in Source JSON.");
  if (form.trigger === "scroll_percent") {
    const minPercent = wholeNumber(form.triggerValue, "the scroll depth", 1, 100);
    return failed(minPercent) ? minPercent : { type: "scroll_percent", minPercent };
  }
  if (form.trigger === "dwell_seconds") {
    const minSeconds = wholeNumber(form.triggerValue, "the dwell time", 0, 3600);
    return failed(minSeconds) ? minSeconds : { type: "dwell_seconds", minSeconds };
  }
  return { type: "exit_intent" };
}

function leadCapture(form: PromoForm, current: Json | undefined): Json | Failure {
  const chosen = [form.email && "email", form.sms && "sms"].filter(Boolean);
  if (!chosen.length) return fail("Choose email, SMS or both for lead capture.");
  const saved = list(current?.["channels"]);
  const channels =
    saved.length === chosen.length && chosen.every((channel) => saved.includes(channel))
      ? saved
      : chosen;
  const consentText = plain(form.consentText, "consent text", 2000);
  if (failed(consentText)) return consentText;
  const capture: Json = { ...current, channels, consentRequired: true, consentText };
  // The label is optional in the schema, so an entry saved without one stays editable.
  if (current && !form.submitLabel.trim()) delete capture["submitLabel"];
  else {
    const submitLabel = plain(form.submitLabel, "a submit label", 200);
    if (failed(submitLabel)) return submitLabel;
    capture["submitLabel"] = submitLabel;
  }
  const ref = form.slotRef.trim();
  if (!ref) delete capture["campaignsWebhookSlotRef"];
  else if (ref !== current?.["campaignsWebhookSlotRef"]) {
    if (!SLOT_REF_RE.test(ref) || ref.length > 256)
      return fail(
        "Use a secret slot reference such as doppler:convert/campaigns-webhook, never a URL or raw secret.",
      );
    capture["campaignsWebhookSlotRef"] = ref;
  }
  return capture;
}

function applyPopupFields(
  entry: Json,
  fields: ReturnType<typeof popupFields>,
  existing?: Json,
): Json | Failure {
  const saved = popupFields(existing);
  if (fields.simple) {
    const triggers: Json[] = [];
    if (fields.exit) triggers.push({ type: "exit_intent" });
    if (fields.scroll.trim()) {
      const minPercent = wholeNumber(fields.scroll, "the scroll depth", 1, 100);
      if (failed(minPercent)) return minPercent;
      triggers.push({ type: "scroll_percent", minPercent });
    }
    if (fields.dwell.trim()) {
      const minSeconds = wholeNumber(fields.dwell, "the time on page", 0, 3600);
      if (failed(minSeconds)) return minSeconds;
      triggers.push({ type: "dwell_seconds", minSeconds });
    }
    if (!triggers.length) return fail("Choose at least one way to open the pop-up.");
    const order = objects(existing?.["triggers"]).map((row) => row["type"]);
    const rank = (row: Json) =>
      order.includes(row["type"]) ? order.indexOf(row["type"]) : order.length;
    entry["triggers"] = triggers.toSorted((a, b) => rank(a) - rank(b));
  }
  if (fields.coupon !== saved.coupon) {
    if (fields.coupon.trim())
      entry["incentive"] = {
        ...(isObject(entry["incentive"]) ? entry["incentive"] : {}),
        couponCode: fields.coupon.trim(),
      };
    else delete entry["incentive"];
  }
  if (fields.cooldown !== saved.cooldown) {
    const frequency = isObject(entry["frequency"]) ? { ...entry["frequency"] } : {};
    if (fields.cooldown.trim()) {
      const wait = /^(\d+(?:\.\d+)?|\.\d+)\s*(days?|hours?)?$/i.exec(fields.cooldown.trim());
      const hours = wait ? Number(wait[1]) * (/^day/i.test(wait[2] ?? "") ? 24 : 1) : NaN;
      if (!Number.isFinite(hours) || hours < 0)
        return fail("Enter a wait of zero or more hours or days.");
      frequency["cooldownHours"] = hours;
    } else delete frequency["cooldownHours"];
    entry["frequency"] = frequency;
  }
  return applyAudience(entry, fields, saved);
}

function applyAudience(
  entry: Json,
  fields: ReturnType<typeof popupFields>,
  saved: ReturnType<typeof popupFields>,
): Json | Failure {
  if (fields.countries !== saved.countries || fields.hidden !== saved.hidden) {
    const targeting = isObject(entry["targeting"]) ? { ...entry["targeting"] } : {};
    if (fields.countries !== saved.countries) {
      const codes = splitList(fields.countries.toUpperCase());
      if (codes.length) targeting["countries"] = codes;
      else delete targeting["countries"];
    }
    if (fields.hidden !== saved.hidden) {
      const paths = fields.hidden
        .split(/\n|,\s+(?=\/)/)
        .map((path) => path.trim())
        .filter(Boolean);
      if (paths.length) targeting["suppressOnPaths"] = paths;
      else delete targeting["suppressOnPaths"];
    }
    entry["targeting"] = targeting;
  }
  const result = PromoPlacementSchema.safeParse(entry);
  if (!result.success) {
    const field = result.error.issues[0]?.path[0];
    if (field === "targeting")
      return fail("Use two-letter countries and one store path per line, starting with /.");
    if (field === "incentive") return fail("Use a valid coupon code of up to 64 characters.");
    return fail("Check the promo settings before saving.");
  }
  return entry;
}

function promoOverlay(form: PromoForm, existing: Json | undefined): Json | Failure {
  if (!OVERLAY_KEY_RE.test(form.key))
    return fail("Use an overlay key that starts with a lowercase letter or underscore.");
  const heading = plain(form.heading, "a heading", 200);
  if (failed(heading)) return heading;
  const [current, ...otherTriggers] = list(existing?.["triggers"]);
  const trigger = overlayTrigger(form, current);
  if (failed(trigger)) return trigger;
  const entry: Json = {
    ...existing,
    kind: "promo_overlay",
    key: form.key,
    heading,
    triggers: [trigger, ...otherTriggers],
  };
  if (form.teaserLabel.trim()) {
    const teaser = plain(form.teaserLabel, "a teaser label", 40);
    if (failed(teaser)) return teaser;
    entry["teaserLabel"] = teaser;
  } else delete entry["teaserLabel"];
  if (form.leadCapture) {
    const saved = existing?.["leadCapture"];
    const capture = leadCapture(form, isObject(saved) ? saved : undefined);
    if (failed(capture)) return capture;
    entry["leadCapture"] = capture;
  } else delete entry["leadCapture"];
  if (form.leadCapture && form.email && form.sms && form.twoStepCapture) {
    entry["twoStepCapture"] = true;
  } else if (existing?.["twoStepCapture"] === false && !form.twoStepCapture) {
    entry["twoStepCapture"] = false;
  } else {
    delete entry["twoStepCapture"];
  }
  const style = buildStyle(form, existing?.["style"]);
  if (failed(style)) return style;
  if (style) entry["style"] = style;
  else delete entry["style"];
  return form.popup ? applyPopupFields(entry, form.popup, existing) : entry;
}

const promoKind = (kind: unknown) => (kind === "promo_bar" ? "promo bar" : "promo overlay");

export type BuiltEntry = { readonly ok: true; readonly entry: Json } | Failure;

/** The placement the form describes, patched onto `existing` so fields it does not show survive. */
export function buildPromoEntry(existing: Json | undefined, form: PromoForm): BuiltEntry {
  if (existing && existing["kind"] !== form.kind)
    return fail(
      `Key ${form.key} already exists as a ${promoKind(existing["kind"])}. Pick a new key or edit the existing placement.`,
    );
  const entry = form.kind === "promo_bar" ? promoBar(form, existing) : promoOverlay(form, existing);
  if (failed(entry)) return entry;
  if (form.kind === "promo_bar" && form.experimentKey !== undefined) {
    if (form.experimentKey) entry["experimentKey"] = form.experimentKey;
    else delete entry["experimentKey"];
  }
  if (form.kind === "promo_bar" && form.popup) {
    const updated = applyAudience(entry, form.popup, popupFields(existing));
    if (failed(updated)) return updated;
  }
  if (typeof form.enabled === "boolean") entry["enabled"] = form.enabled;
  return { ok: true, entry };
}

export function buildPromo(profile: Json, form: PromoForm): Built {
  const built = buildPromoEntry(findEntry(profile, "promoPlacements", form.key), form);
  return built.ok ? { ok: true, profile: upsert(profile, "promoPlacements", built.entry) } : built;
}

/** The saved values of a placement. Fields it does not set are blank, never the create defaults. */
export function promoFormFromEntry(entry: Json, timeZone = "UTC"): PromoForm {
  const style = isObject(entry["style"]) ? entry["style"] : null;
  const shared = {
    ...promoDefaults,
    key: str(entry["key"]),
    enabled: entry["enabled"] !== false,
    styleBgColor: str(style?.["bgColor"]),
    styleTextColor: str(style?.["textColor"]),
    styleAccentColor: str(style?.["accentColor"]),
    styleAccentTextColor: str(style?.["accentTextColor"]),
    styleBorderRadiusPx: numeric(style?.["borderRadiusPx"]),
    styleImageUrl: str(style?.["imageUrl"]),
  };
  if (entry["kind"] !== "promo_overlay") {
    const messages = list(entry["messages"]);
    const cents = entry["freeShippingThresholdCents"];
    const countdown = isObject(entry["countdown"]) ? entry["countdown"] : {};
    const mode = countdown["mode"];
    const seconds = countdown["durationSeconds"];
    return {
      ...shared,
      kind: "promo_bar",
      experimentKey: str(entry["experimentKey"]),
      message: str(messages[0]),
      secondMessage: str(messages[1]),
      rotationSeconds: numeric(entry["rotationSeconds"]),
      completedMessage: str(entry["completedMessage"]),
      freeShippingThreshold: formatThreshold(cents, entry),
      countdown: mode === "fixed" || mode === "evergreen" ? mode : "none",
      timeZone,
      endsAt: localDateTime(str(countdown["endsAtIso"]), timeZone),
      durationHours:
        typeof seconds === "number" ? String(seconds / 3600) : promoDefaults.durationHours,
    };
  }
  const trigger = objects(entry["triggers"])[0] ?? {};
  const type = trigger["type"];
  const capture = isObject(entry["leadCapture"]) ? entry["leadCapture"] : null;
  const channels = list(capture?.["channels"]);
  return {
    ...shared,
    kind: "promo_overlay",
    heading: str(entry["heading"]),
    teaserLabel: str(entry["teaserLabel"]),
    trigger:
      type === "scroll_percent" || type === "dwell_seconds" || type === "cart_value"
        ? type
        : "exit_intent",
    triggerValue: numeric(
      trigger["minPercent"] ?? trigger["minSeconds"],
      promoDefaults.triggerValue,
    ),
    leadCapture: capture !== null,
    twoStepCapture: entry["twoStepCapture"] === true,
    ...(capture
      ? {
          email: channels.includes("email"),
          sms: channels.includes("sms"),
          consentText: str(capture["consentText"]),
          submitLabel: str(capture["submitLabel"]),
          slotRef: str(capture["campaignsWebhookSlotRef"]),
        }
      : {}),
  };
}

/** A free key derived from `key`: `key`, or `key-2`, `key-3` and so on when it is taken. */
export function uniqueKey(key: string, taken: readonly string[]): string {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? "" : `-${n}`;
    const candidate = key.slice(0, 128 - suffix.length) + suffix;
    if (!taken.includes(candidate)) return candidate;
  }
}

/** A disabled copy under a free key, without the experiment so it cannot join a live test. */
export function duplicatePromo(entry: Json, taken: readonly string[]): Json {
  const { experimentKey: _experiment, ...copy } = structuredClone(entry);
  return {
    ...copy,
    key: uniqueKey(str(entry["key"]).slice(0, 123) + "-copy", taken),
    enabled: false,
  };
}

const extra = (count: number, noun: string) =>
  count > 0 ? [`${count} extra ${noun}${count === 1 ? "" : "s"}`] : [];

/** Settings of a saved placement that the promo form keeps but does not show. */
export function advancedSettings(entry: Json): readonly string[] {
  const capture = entry["leadCapture"];
  return [
    ...(
      [
        ["experimentKey", "experiment key"],
        ["targeting", "targeting"],
        ["frequency", "frequency limits"],
        ["incentive", "coupon"],
        ["ctaHref", "button link"],
        ["body", "body copy"],
        ["badge", "badge"],
        ["currencyCode", "currency"],
        ["locale", "locale"],
        ["dismissible", "dismiss button"],
        ["excludedVariantIds", "excluded variants"],
        ["excludedTags", "excluded tags"],
      ] as const
    ).flatMap(([field, label]) => (entry[field] === undefined ? [] : [label])),
    ...(isObject(capture) && capture["privacyPolicyHref"] ? ["privacy policy link"] : []),
    ...extra(list(entry["messages"]).length - 2, "message"),
    ...(popupFields(entry).simple ? [] : extra(list(entry["triggers"]).length - 1, "trigger")),
  ];
}

export function shippingTitle(cents: number, currency: string) {
  const amount = formatMinorUnitsMoney(cents, currency).replace(/\.0+$/, "");
  return "Free shipping over " + amount;
}
