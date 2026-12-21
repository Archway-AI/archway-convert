"use client";

import { currencyDigitsOrUndefined } from "@archwayai/convert-config/currency";
import { Badge, Button } from "@archwayai/ui/ui";
import { useId, useState } from "react";

type Json = { [key: string]: unknown };
export type Built = { readonly ok: true; readonly profile: Json } | Failure;
type Failure = { readonly ok: false; readonly message: string };

export const MALFORMED_MESSAGE =
  "Fix JSON syntax in convert-profile.json before using guided builders.";
const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const OVERLAY_KEY_RE = /^[a-z_][a-z0-9_.-]{0,127}$/;
const SLOT_REF_RE = /^(?:doppler|vault|kms|aws-sm|gcp-sm|env|slot):[A-Za-z0-9._:/-]+$/;
const UNSAFE_RE = /[<>\p{Cc}\p{Cf}\u2028\u2029]/u;
const OFFER_BLOCK_TYPES = new Set(["upsell_offer", "smart_cart_cross_sell", "smart_cart_addon"]);

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const entries = (profile: Json, collection: string): readonly unknown[] => {
  const value = profile[collection];
  return Array.isArray(value) ? value : [];
};
const fail = (message: string): Failure => ({ ok: false, message });

export function readDraft(text: string): Json | null {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function upsert(profile: Json, collection: string, entry: Json, field = "key"): Json {
  const current = entries(profile, collection);
  const index = current.findIndex((item) => isObject(item) && item[field] === entry[field]);
  return {
    ...profile,
    [collection]: index === -1 ? [...current, entry] : current.with(index, entry),
  };
}

const findEntry = (profile: Json | null, collection: string, key: string): Json | undefined =>
  profile
    ? entries(profile, collection).find(
        (item): item is Json => isObject(item) && item["key"] === key,
      )
    : undefined;

const str = (value: unknown, fallback = "") => (typeof value === "string" ? value : fallback);
const numeric = (value: unknown, fallback = "") =>
  typeof value === "number" ? String(value) : fallback;
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const objects = (value: unknown): readonly Json[] => list(value).filter(isObject);

function plain(value: string, label: string, max: number): string | Failure {
  const text = value.trim();
  if (!text) return fail(`Enter ${label}.`);
  if (text.length > max) return fail(`Keep ${label} to ${max} characters.`);
  if (UNSAFE_RE.test(text))
    return fail(`Remove angle brackets and control characters from ${label}.`);
  return text;
}
const failed = (value: unknown): value is Failure => isObject(value) && value["ok"] === false;

function wholeNumber(value: string, label: string, min: number, max: number): number | Failure {
  const number = Number(value);
  if (value.trim() === "" || !Number.isInteger(number) || number < min || number > max)
    return fail(`Enter ${label} as a whole number from ${min} to ${max}.`);
  return number;
}

const slug = (label: string) =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 128);

const splitList = (value: string) =>
  value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

/** `cart_value` triggers have no guided fields, so an edit can only keep the existing one. */
type PromoTrigger = "exit_intent" | "scroll_percent" | "dwell_seconds" | "cart_value";

export interface PromoForm {
  readonly kind: "promo_bar" | "promo_overlay";
  readonly enabled?: boolean;
  readonly key: string;
  readonly message: string;
  readonly secondMessage: string;
  readonly completedMessage: string;
  readonly freeShippingThreshold: string;
  readonly countdown: "none" | "fixed" | "evergreen";
  readonly endsAt: string;
  readonly durationHours: string;
  readonly heading: string;
  readonly trigger: PromoTrigger;
  readonly triggerValue: string;
  readonly leadCapture: boolean;
  readonly email: boolean;
  readonly sms: boolean;
  readonly consentText: string;
  readonly submitLabel: string;
  readonly slotRef: string;
}

export const promoDefaults: PromoForm = {
  kind: "promo_bar",
  enabled: true,
  key: "new-promo",
  message: "Free shipping on orders over $50",
  secondMessage: "",
  completedMessage: "You unlocked free shipping",
  freeShippingThreshold: "50",
  countdown: "none",
  endsAt: "",
  durationHours: "48",
  heading: "Get early access to the next drop",
  trigger: "exit_intent",
  triggerValue: "50",
  leadCapture: false,
  email: true,
  sms: false,
  consentText: "I agree to receive marketing messages. Unsubscribe anytime.",
  submitLabel: "Notify me",
  slotRef: "",
};

/** `datetime-local` value for an ISO instant, in the browser's time zone. */
function localDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return (
    [pad(date.getFullYear(), 4), pad(date.getMonth() + 1), pad(date.getDate())].join("-") +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

/** Minor units per major unit of a placement's currency. */
const minorUnits = (entry: Json | undefined) =>
  10 ** (currencyDigitsOrUndefined(str(entry?.["currencyCode"], "USD")) ?? 2);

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
  if (form.completedMessage.trim()) {
    const text = plain(form.completedMessage, "the completed message", 500);
    if (failed(text)) return text;
    entry["completedMessage"] = text;
  } else delete entry["completedMessage"];
  if (form.freeShippingThreshold.trim()) {
    const cents = Math.round(Number(form.freeShippingThreshold) * minorUnits(existing));
    if (!Number.isSafeInteger(cents) || cents < 0)
      return fail("Enter the free shipping threshold as an amount of 0 or more.");
    entry["freeShippingThresholdCents"] = cents;
  } else delete entry["freeShippingThresholdCents"];
  if (form.countdown === "fixed") {
    const ends = new Date(form.endsAt);
    if (!form.endsAt || Number.isNaN(ends.getTime()))
      return fail("Choose when the countdown ends.");
    const countdown = countdownBase(existing, "fixed");
    // The input has minute precision, so an untouched value keeps the exact saved instant.
    if (localDateTime(str(countdown["endsAtIso"])) !== form.endsAt)
      countdown["endsAtIso"] = ends.toISOString();
    entry["countdown"] = countdown;
  } else if (form.countdown === "evergreen") {
    const seconds = Math.round(Number(form.durationHours) * 3600);
    if (!form.durationHours.trim() || !(seconds >= 1 && seconds <= 604800))
      return fail("Enter an evergreen duration from 1 second up to 168 hours.");
    entry["countdown"] = { ...countdownBase(existing, "evergreen"), durationSeconds: seconds };
  } else delete entry["countdown"];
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
  if (form.leadCapture) {
    const saved = existing?.["leadCapture"];
    const capture = leadCapture(form, isObject(saved) ? saved : undefined);
    if (failed(capture)) return capture;
    entry["leadCapture"] = capture;
  } else delete entry["leadCapture"];
  return entry;
}

const promoKind = (kind: unknown) => (kind === "promo_bar" ? "promo bar" : "promo overlay");

export function buildPromo(profile: Json, form: PromoForm): Built {
  const existing = findEntry(profile, "promoPlacements", form.key);
  if (existing && existing["kind"] !== form.kind)
    return fail(
      `Key ${form.key} already exists as a ${promoKind(existing["kind"])}. Pick a new key or edit the existing placement.`,
    );
  const entry = form.kind === "promo_bar" ? promoBar(form, existing) : promoOverlay(form, existing);
  if (failed(entry)) return entry;
  if (typeof form.enabled === "boolean") entry["enabled"] = form.enabled;
  return { ok: true, profile: upsert(profile, "promoPlacements", entry) };
}

/** The saved values of a placement. Fields it does not set are blank, never the create defaults. */
export function promoFormFromEntry(entry: Json): PromoForm {
  const shared = { ...promoDefaults, key: str(entry["key"]), enabled: entry["enabled"] !== false };
  if (entry["kind"] !== "promo_overlay") {
    const messages = list(entry["messages"]);
    const cents = entry["freeShippingThresholdCents"];
    const countdown = isObject(entry["countdown"]) ? entry["countdown"] : {};
    const mode = countdown["mode"];
    const seconds = countdown["durationSeconds"];
    return {
      ...shared,
      kind: "promo_bar",
      message: str(messages[0]),
      secondMessage: str(messages[1]),
      completedMessage: str(entry["completedMessage"]),
      freeShippingThreshold: typeof cents === "number" ? String(cents / minorUnits(entry)) : "",
      countdown: mode === "fixed" || mode === "evergreen" ? mode : "none",
      endsAt: localDateTime(str(countdown["endsAtIso"])),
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
    trigger:
      type === "scroll_percent" || type === "dwell_seconds" || type === "cart_value"
        ? type
        : "exit_intent",
    triggerValue: numeric(
      trigger["minPercent"] ?? trigger["minSeconds"],
      promoDefaults.triggerValue,
    ),
    leadCapture: capture !== null,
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

export const questionTypes = [
  ["single_choice", "Single choice"],
  ["multi_response", "Multiple choice"],
  ["nps", "Net Promoter Score"],
  ["open_ended", "Open ended"],
  ["date", "Date"],
] as const;

type OptionRow = { readonly key?: string; readonly label: string };

export interface SurveyForm {
  readonly key: string;
  readonly enabled?: boolean;
  readonly prompt: string;
  readonly questionType: (typeof questionTypes)[number][0];
  readonly options: string;
  /** Takes precedence over `options`. A row's `key` is permanent, so its label can change freely. */
  readonly optionRows?: readonly OptionRow[];
  readonly couponCode: string;
}

export const surveyDefaults: SurveyForm = {
  key: "new-survey",
  prompt: "What brought you to the store today?",
  questionType: "single_choice",
  options: "Search, Social media, Friend or family",
  couponCode: "",
};

const isChoice = (type: unknown) => type === "single_choice" || type === "multi_response";

/** Pairs comma-separated labels with saved options so recorded answers keep their keys. */
function matchOptions(labels: readonly string[], saved: readonly Json[]): OptionRow[] {
  const free = new Map(saved.map((option) => [str(option["key"]), str(option["label"])]));
  const matched = labels.map((label): OptionRow => {
    const hit = [...free].find(([, name]) => name.toLowerCase() === label.toLowerCase());
    if (!hit) return { label };
    free.delete(hit[0]);
    return { key: hit[0], label };
  });
  return matched.map((row) => {
    if (row.key !== undefined) return row;
    const id = slug(row.label);
    const keys = [...free.keys()].filter(Boolean);
    const key =
      id &&
      (keys.find((k) => k === id) ??
        keys
          .filter((k) => id.startsWith(k + "-") || k.startsWith(id + "-"))
          .toSorted((a, b) => b.length - a.length)[0]);
    if (!key) return row;
    free.delete(key);
    return { key, label: row.label };
  });
}

function surveyOptions(form: SurveyForm, existing: Json | undefined): Json[] | Failure {
  const rows =
    form.optionRows ?? matchOptions(splitList(form.options), objects(existing?.["options"]));
  if (rows.length < 2 || rows.length > 20)
    return fail(
      form.optionRows ? "Add 2 to 20 options." : "List 2 to 20 options separated by commas.",
    );
  const options: Json[] = [];
  for (const row of rows) {
    const label = plain(row.label, "each option", 80);
    if (failed(label)) return label;
    options.push({ key: row.key || slug(label), label });
  }
  const keys = options.map((option) => str(option["key"]));
  if (keys.some((key) => !KEY_RE.test(key)) || new Set(keys).size !== keys.length)
    return fail("Give each option distinct letters or numbers.");
  return options;
}

/** A follow-up whose parent answer is no longer offered. Dropping it silently would lose data. */
function orphanedFollowUp(entry: Json): Failure | null {
  const choice = isChoice(entry["questionType"]);
  const parents = new Set(objects(entry["options"]).map((option) => option["key"]));
  if (choice && entry["allowOther"] !== false) parents.add("other");
  const orphan = objects(entry["followUpQuestions"]).find(
    (followUp) => !parents.has(followUp["parentOptionKey"]),
  );
  return orphan
    ? fail(
        `A follow-up question depends on option ${str(orphan["parentOptionKey"])}. Keep that option or remove the follow-up in Source JSON first.`,
      )
    : null;
}

export function buildSurvey(profile: Json, form: SurveyForm): Built {
  if (!KEY_RE.test(form.key))
    return fail("Use a key of lowercase letters, numbers, hyphens or underscores.");
  const prompt = plain(form.prompt, "a prompt", 200);
  if (failed(prompt)) return prompt;
  const existing = findEntry(profile, "surveys", form.key);
  const entry: Json = { ...existing, key: form.key, prompt, questionType: form.questionType };
  if (typeof form.enabled === "boolean") entry["enabled"] = form.enabled;
  if (isChoice(form.questionType)) {
    const options = surveyOptions(form, existing);
    if (failed(options)) return options;
    entry["options"] = options;
  } else if (form.questionType !== existing?.["questionType"]) delete entry["options"];
  // The schema only accepts maxSelections on multiple choice questions.
  if (form.questionType !== "multi_response") delete entry["maxSelections"];
  const orphan = orphanedFollowUp(entry);
  if (orphan) return orphan;
  if (form.couponCode.trim()) {
    const couponCode = plain(form.couponCode, "the coupon code", 64);
    if (failed(couponCode)) return couponCode;
    const incentive = existing?.["incentive"];
    entry["incentive"] = { ...(isObject(incentive) ? incentive : {}), couponCode };
  } else delete entry["incentive"];
  return { ok: true, profile: upsert(profile, "surveys", entry) };
}

export function surveyFormFromEntry(entry: Json): SurveyForm {
  const optionRows = objects(entry["options"]).map((option) => ({
    key: str(option["key"]),
    label: str(option["label"]),
  }));
  const incentive = entry["incentive"];
  return {
    key: str(entry["key"]),
    enabled: entry["enabled"] !== false,
    prompt: str(entry["prompt"]),
    questionType:
      questionTypes.find(([type]) => type === entry["questionType"])?.[0] ?? "single_choice",
    options: optionRows.map(({ label }) => label).join(", "),
    optionRows,
    couponCode: isObject(incentive) ? str(incentive["couponCode"]) : "",
  };
}

export interface OfferForm {
  readonly blockKey: string;
  readonly mode: "bundle" | "breaks";
  readonly parentVariantId: string;
  readonly title: string;
  readonly components: string;
  readonly discountPercent: string;
  readonly tiers: string;
}

export const offerDefaults: OfferForm = {
  blockKey: "",
  mode: "breaks",
  parentVariantId: "",
  title: "",
  components: "",
  discountPercent: "10",
  tiers: "2:10, 4:15",
};

export function offerBlockKeys(profile: Json | null): string[] {
  if (!profile) return [];
  return entries(profile, "blocks").flatMap((block) =>
    isObject(block) &&
    typeof block["key"] === "string" &&
    typeof block["blockType"] === "string" &&
    OFFER_BLOCK_TYPES.has(block["blockType"])
      ? [block["key"]]
      : [],
  );
}

function bundleId(value: string, label: string): string | Failure {
  const id = value.trim();
  if (!id || id.length > 256) return fail(`Enter ${label}.`);
  return id;
}

function breakTiers(value: string): Json[] | Failure {
  const tiers: Json[] = [];
  for (const part of splitList(value)) {
    const [min = "", percent = ""] = part.split(":").map((s) => s.trim());
    const minQuantity = wholeNumber(min, "each minimum quantity", 2, 2000);
    if (failed(minQuantity)) return minQuantity;
    const percentOff = wholeNumber(percent, "each percent off", 1, 100);
    if (failed(percentOff)) return percentOff;
    const previous = tiers.at(-1)?.["minQuantity"];
    if (typeof previous === "number" && previous >= minQuantity)
      return fail("List tiers in ascending order of minimum quantity.");
    tiers.push({ minQuantity, percentOff });
  }
  return tiers.length ? tiers : fail("Add at least one tier, such as 2:10.");
}

/** True when the form can express every price and component of a saved bundle. */
const isSimpleBundle = (bundle: Json) =>
  bundle["type"] === "lines_merge" &&
  bundle["fixedBundlePriceCents"] === undefined &&
  bundle["mixAndMatch"] === undefined &&
  list(bundle["components"]).every(
    (part) =>
      isObject(part) &&
      part["quantity"] === 1 &&
      Object.keys(part).every((field) => field === "variantId" || field === "quantity"),
  );

export function buildOffer(profile: Json, form: OfferForm): Built {
  const blocks = entries(profile, "blocks");
  const index = offerBlockKeys(profile).includes(form.blockKey)
    ? blocks.findIndex((block) => isObject(block) && block["key"] === form.blockKey)
    : -1;
  const block = blocks[index];
  if (!isObject(block)) return fail("Choose an upsell, cross-sell or add-on block.");
  let next: Json;
  if (form.mode === "breaks") {
    const tiers = breakTiers(form.tiers);
    if (failed(tiers)) return tiers;
    next = { ...block, quantityBreakTiers: tiers };
  } else {
    const parentVariantId = bundleId(form.parentVariantId, "a parent variant ID");
    if (failed(parentVariantId)) return parentVariantId;
    const title = bundleId(form.title, "a bundle title");
    if (failed(title)) return title;
    const ids = splitList(form.components);
    if (!ids.length || ids.some((id) => id.length > 256))
      return fail("List component variant IDs separated by commas.");
    const existing = objects(block["cartTransformBundles"]).find(
      (bundle) => bundle["parentVariantId"] === parentVariantId,
    );
    if (existing && !isSimpleBundle(existing))
      return fail(
        `Bundle ${parentVariantId} uses advanced pricing or quantities. Edit it in Source JSON to avoid losing those settings.`,
      );
    const { discountPercent: _discount, ...saved } = existing ?? {};
    const bundle: Json = {
      ...saved,
      type: "lines_merge",
      parentVariantId,
      title,
      components: ids.map((variantId) => ({ variantId, quantity: 1 })),
    };
    if (form.discountPercent.trim()) {
      const discountPercent = wholeNumber(form.discountPercent, "the bundle discount", 0, 100);
      if (failed(discountPercent)) return discountPercent;
      bundle["discountPercent"] = discountPercent;
    }
    next = upsert(block, "cartTransformBundles", bundle, "parentVariantId");
  }
  return { ok: true, profile: { ...profile, blocks: blocks.with(index, next) } };
}

export const surfaces = [
  ["checkout", "Checkout"],
  ["thank_you", "Thank you"],
  ["order_status", "Order status"],
  ["cart", "Cart"],
  ["post_purchase", "Post-purchase"],
  ["landing_page", "Landing page"],
] as const;

const experimentStatuses = [
  ["draft", "Draft"],
  ["running", "Running"],
  ["paused", "Paused"],
  ["concluded", "Concluded"],
  ["archived", "Archived"],
] as const;

export interface ExperimentForm {
  readonly key: string;
  readonly name: string;
  readonly surface: (typeof surfaces)[number][0];
  readonly slot: string;
  readonly status: (typeof experimentStatuses)[number][0];
  readonly treatmentWeight: string;
  /** Blank clears the treatment's block. Leave it out to keep an existing one. */
  readonly blockKey?: string;
}

export const experimentDefaults: ExperimentForm = {
  key: "new-experiment",
  name: "New experiment",
  surface: "checkout",
  slot: "after_items",
  status: "draft",
  treatmentWeight: "50",
  blockKey: "",
};

function checkoutBindableBlocks(profile: Json, surface: string, slot: string): readonly string[] {
  if (surface !== "checkout") return [];
  return entries(profile, "blocks").flatMap((block) =>
    isObject(block) &&
    block["surface"] === surface &&
    block["slot"] === slot &&
    block["enabled"] !== false &&
    block["blockType"] === "upsell_offer" &&
    typeof block["key"] === "string"
      ? [block["key"]]
      : [],
  );
}

/** The arms of a holdout and treatment test, or null for a custom layout the form cannot express. */
function standardArms(entry: Json | undefined): { holdout: Json; treatment: Json } | null {
  const variants = objects(entry?.["variants"]);
  const holdout = variants.find((variant) => variant["isHoldout"] === true);
  const treatment = variants.find((variant) => variant["isHoldout"] !== true);
  return variants.length === 2 && holdout && treatment ? { holdout, treatment } : null;
}

export function buildExperiment(profile: Json, form: ExperimentForm): Built {
  if (!KEY_RE.test(form.key))
    return fail("Use a key of lowercase letters, numbers, hyphens or underscores.");
  const name = plain(form.name, "a name", 120);
  if (failed(name)) return name;
  const slot = plain(form.slot, "a slot", 128);
  if (failed(slot)) return slot;
  const existing = findEntry(profile, "experiments", form.key);
  const arms = standardArms(existing);
  const custom = existing !== undefined && !arms;
  const savedWeight = arms?.treatment["weight"];
  // Custom layouts keep their weights, and a saved 0 or 100 stays valid until it is changed.
  const weight =
    custom || (typeof savedWeight === "number" && String(savedWeight) === form.treatmentWeight)
      ? Number(savedWeight)
      : wholeNumber(form.treatmentWeight, "the treatment weight", 1, 99);
  if (failed(weight)) return weight;

  const targetBlockKey = form.blockKey?.trim() || "";
  const keepsBlock =
    targetBlockKey !== "" &&
    targetBlockKey === arms?.treatment["blockKey"] &&
    existing?.["surface"] === form.surface &&
    existing["slot"] === slot;
  const blocks = entries(profile, "blocks");
  let nextBlocks = blocks;
  let hasBoundCheckoutBlock =
    form.surface !== "checkout" ||
    blocks.some(
      (b) =>
        isObject(b) &&
        b["surface"] === "checkout" &&
        b["slot"] === slot &&
        b["enabled"] !== false &&
        b["experimentKey"] === form.key,
    );

  if (targetBlockKey) {
    const idx = blocks.findIndex(
      (b) =>
        isObject(b) &&
        b["key"] === targetBlockKey &&
        b["surface"] === form.surface &&
        b["slot"] === slot &&
        b["enabled"] !== false &&
        b["blockType"] === "upsell_offer",
    );
    const targetBlock = blocks[idx];
    const owner = isObject(targetBlock) ? str(targetBlock["experimentKey"]) : "";
    if (owner && owner !== form.key) {
      // An unchanged binding can stay on a shared block, but only the owner may run on it.
      if (!keepsBlock || form.status === "running")
        return fail(
          `Block ${targetBlockKey} is already bound to experiment ${owner}. Choose another block or unbind it first.`,
        );
    } else if (isObject(targetBlock)) {
      nextBlocks = blocks.with(idx, { ...targetBlock, experimentKey: form.key });
      hasBoundCheckoutBlock = true;
    } else if (!keepsBlock) {
      return fail(`Select an enabled upsell block on ${form.surface}/${slot}.`);
    }
  }

  if (form.surface === "checkout" && form.status === "running" && !hasBoundCheckoutBlock) {
    return fail(
      "Running checkout experiments must bind an enabled checkout upsell block at this slot, or save as Draft first.",
    );
  }

  const { blockKey: savedBlockKey, ...treatment } = arms?.treatment ?? { variantKey: "treatment" };
  const blockKey = form.blockKey === undefined ? savedBlockKey : targetBlockKey;
  const variants = arms
    ? objects(existing?.["variants"]).map((variant) =>
        variant === arms.holdout
          ? { ...variant, weight: 100 - weight }
          : { ...treatment, weight, ...(blockKey ? { blockKey } : {}) },
      )
    : [
        { variantKey: "control_holdout", weight: 100 - weight, isHoldout: true },
        { ...treatment, weight, ...(blockKey ? { blockKey } : {}) },
      ];
  const nextProfile = nextBlocks === blocks ? profile : { ...profile, blocks: nextBlocks };
  return {
    ok: true,
    profile: upsert(nextProfile, "experiments", {
      ...existing,
      key: form.key,
      name,
      surface: form.surface,
      slot,
      status: form.status,
      variants: custom ? existing["variants"] : variants,
    }),
  };
}

export function experimentFormFromEntry(entry: Json): ExperimentForm {
  const treatment = standardArms(entry)?.treatment;
  return {
    key: str(entry["key"]),
    name: str(entry["name"]),
    surface: surfaces.find(([surface]) => surface === entry["surface"])?.[0] ?? "checkout",
    slot: str(entry["slot"]),
    status: experimentStatuses.find(([status]) => status === entry["status"])?.[0] ?? "draft",
    treatmentWeight: numeric(treatment?.["weight"], experimentDefaults.treatmentWeight),
    blockKey: str(treatment?.["blockKey"]),
  };
}

function useForm<T extends object>(initial: T) {
  const [form, setForm] = useState(initial);
  const set =
    <K extends keyof T>(key: K) =>
    (value: T[K]) =>
      setForm((current) => ({ ...current, [key]: value }));
  return [form, set, setForm] as const;
}

type Mode = "create" | "edit";

/** Create and edit state for one keyed collection. Edit always starts from the saved entry. */
function useEntryForm<T extends { readonly key: string }>(
  profile: Json | null,
  collection: string,
  defaults: T,
  fromEntry: (entry: Json) => T,
) {
  const [form, set, setForm] = useForm(defaults);
  const [mode, setMode] = useState<Mode>("create");
  const [loaded, setLoaded] = useState("");
  const keys = profile
    ? [
        ...new Set(entries(profile, collection).flatMap((e) => (isObject(e) ? str(e["key"]) : []))),
      ].filter(Boolean)
    : [];
  const entry = findEntry(profile, collection, form.key);
  // Reload when the entry changes underneath the form, so a save never writes back stale values.
  const snapshot = mode === "edit" && entry ? JSON.stringify(entry) : loaded;
  if (snapshot !== loaded) {
    setLoaded(snapshot);
    if (entry) setForm(fromEntry(entry));
  }
  const edit = (key: string, from: Json | null) => {
    const next = findEntry(from, collection, key);
    setMode("edit");
    setLoaded(next ? JSON.stringify(next) : "");
    if (next) setForm(fromEntry(next));
  };
  const problem =
    mode === "create"
      ? entry && `Key ${form.key} already exists. Choose Edit existing to change it.`
      : profile && !entry && "Choose an entry to edit.";
  return {
    form,
    set,
    mode,
    keys,
    entry: mode === "edit" ? entry : undefined,
    edit: (key: string) => edit(key, profile),
    saved: (next: Json) => edit(form.key, next),
    chooseMode: (next: Mode) => {
      if (next === mode) return;
      if (next === "edit") return edit(keys[0] ?? "", profile);
      setMode("create");
      setLoaded("");
      setForm(defaults);
    },
    guard: (build: (profile: Json) => Built): Built | null =>
      profile && (problem ? fail(problem) : build(profile)),
  };
}

function Text({
  label,
  value,
  onChange,
  type = "text",
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: "text" | "number" | "datetime-local";
  placeholder?: string;
}) {
  return (
    <label>
      {label}
      <input
        type={type}
        spellCheck={false}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly (readonly [T, string])[];
  onChange: (value: T) => void;
}) {
  return (
    <label>
      {label}
      <select
        value={value}
        onChange={(event) => {
          const match = options.find(([option]) => option === event.target.value);
          if (match) onChange(match[0]);
        }}
      >
        {options.map(([option, text]) => (
          <option key={option} value={option}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
}

function Toggle({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      {label}
    </label>
  );
}

function ModePicker({
  mode,
  keys,
  selected,
  entryLabel,
  onMode,
  onSelect,
}: {
  mode: Mode;
  keys: readonly string[];
  selected: string;
  entryLabel: string;
  onMode: (mode: Mode) => void;
  onSelect: (key: string) => void;
}) {
  return (
    <>
      <div className="row" role="group" aria-label="Mode" style={{ marginTop: 16 }}>
        {(
          [
            ["create", "Create new"],
            ["edit", "Edit existing"],
          ] as const
        ).map(([value, label]) => (
          <Button
            key={value}
            variant="secondary"
            aria-pressed={mode === value}
            disabled={value === "edit" && !keys.length}
            style={mode === value ? { borderColor: "var(--color-accent)" } : undefined}
            onClick={() => onMode(value)}
          >
            {label}
          </Button>
        ))}
      </div>
      {mode === "edit" && (
        <>
          <div className="row" style={{ marginTop: 16 }}>
            <Choice
              label={entryLabel}
              value={keys.includes(selected) ? selected : ""}
              options={[
                ...(keys.includes(selected) ? [] : [["", "Choose an entry"] as const]),
                ...keys.map((key) => [key, key] as const),
              ]}
              onChange={onSelect}
            />
          </div>
          <p className="muted">
            Saving updates only the fields shown here. Advanced settings such as experiment keys,
            targeting, follow-ups and guardrails stay as they are.
          </p>
        </>
      )}
    </>
  );
}

function OptionRows({
  rows,
  onChange,
}: {
  rows: readonly OptionRow[];
  onChange: (rows: readonly OptionRow[]) => void;
}) {
  return (
    <fieldset className="option-rows">
      <legend>Options</legend>
      <p className="muted">
        Keys stay fixed so recorded answers keep matching. Labels can change at any time.
      </p>
      {rows.map((row, index) => (
        <div className="row" key={row.key ?? `new-${index}`}>
          <Text
            label={`Option ${index + 1}`}
            value={row.label}
            onChange={(label) => onChange(rows.with(index, { ...row, label }))}
          />
          {row.key ? <Badge>{row.key}</Badge> : <span className="muted">New option</span>}
          <Button
            variant="secondary"
            aria-label={`Remove option ${row.label || index + 1}`}
            onClick={() => onChange(rows.toSpliced(index, 1))}
          >
            Remove
          </Button>
        </div>
      ))}
      <Button
        variant="secondary"
        disabled={rows.length >= 20}
        onClick={() => onChange([...rows, { label: "" }])}
      >
        + Add option
      </Button>
    </fieldset>
  );
}

function Submit({
  built,
  disabled,
  label,
  onCommit,
}: {
  built: Built | null;
  disabled: boolean;
  label: string;
  onCommit: (profile: Json) => void;
}) {
  return (
    <>
      {built && !built.ok && <p className="warning">{built.message}</p>}
      <div className="actions" style={{ marginTop: 20 }}>
        <Button
          variant="secondary"
          disabled={disabled || !built?.ok}
          onClick={() => built?.ok && onCommit(built.profile)}
        >
          {label}
        </Button>
      </div>
    </>
  );
}

interface BuilderProps {
  readonly profile: Json | null;
  readonly disabled: boolean;
  readonly onCommit: (profile: Json, summary: string) => void;
}

function PromoBuilder({ profile, disabled, onCommit }: BuilderProps) {
  const editor = useEntryForm(profile, "promoPlacements", promoDefaults, promoFormFromEntry);
  const { form, set, mode } = editor;
  const built = editor.guard((current) => buildPromo(current, form));
  const bar = form.kind === "promo_bar";
  const hasCartTrigger = objects(editor.entry?.["triggers"])[0]?.["type"] === "cart_value";
  return (
    <>
      <ModePicker
        mode={mode}
        keys={editor.keys}
        selected={form.key}
        entryLabel="Existing placement"
        onMode={editor.chooseMode}
        onSelect={editor.edit}
      />
      <div className="row">
        {mode === "create" && (
          <>
            <Choice
              label="Placement"
              value={form.kind}
              options={[
                ["promo_bar", "Promo bar"],
                ["promo_overlay", "Overlay"],
              ]}
              onChange={set("kind")}
            />
            <Text label="Placement key" value={form.key} onChange={set("key")} />
          </>
        )}
        <Toggle label="Enabled" checked={form.enabled ?? true} onChange={set("enabled")} />
      </div>
      {bar ? (
        <>
          <div className="row">
            <Text label="Message" value={form.message} onChange={set("message")} />
            <Text
              label="Second message (optional)"
              value={form.secondMessage}
              onChange={set("secondMessage")}
            />
            <Text
              label="Completed message (optional)"
              value={form.completedMessage}
              onChange={set("completedMessage")}
            />
            <Text
              label="Free shipping threshold (optional)"
              type="number"
              value={form.freeShippingThreshold}
              onChange={set("freeShippingThreshold")}
            />
          </div>
          <div className="row">
            <Choice
              label="Countdown"
              value={form.countdown}
              options={[
                ["none", "None"],
                ["fixed", "Fixed end time"],
                ["evergreen", "Evergreen"],
              ]}
              onChange={set("countdown")}
            />
            {form.countdown === "fixed" && (
              <Text
                label="Ends at"
                type="datetime-local"
                value={form.endsAt}
                onChange={set("endsAt")}
              />
            )}
            {form.countdown === "evergreen" && (
              <Text
                label="Duration (hours)"
                type="number"
                value={form.durationHours}
                onChange={set("durationHours")}
              />
            )}
          </div>
        </>
      ) : (
        <>
          <div className="row">
            <Text label="Heading" value={form.heading} onChange={set("heading")} />
            <Choice
              label="Trigger"
              value={form.trigger}
              options={[
                ["exit_intent", "Exit intent"],
                ["scroll_percent", "Scroll depth"],
                ["dwell_seconds", "Time on page"],
                ...(hasCartTrigger ? [["cart_value", "Cart value (saved)"] as const] : []),
              ]}
              onChange={set("trigger")}
            />
            {(form.trigger === "scroll_percent" || form.trigger === "dwell_seconds") && (
              <Text
                label={form.trigger === "scroll_percent" ? "Scroll depth (%)" : "Seconds on page"}
                type="number"
                value={form.triggerValue}
                onChange={set("triggerValue")}
              />
            )}
          </div>
          <Toggle
            label="Capture leads with consent"
            checked={form.leadCapture}
            onChange={set("leadCapture")}
          />
          {form.leadCapture && (
            <div className="row">
              <Toggle label="Email" checked={form.email} onChange={set("email")} />
              <Toggle label="SMS" checked={form.sms} onChange={set("sms")} />
              <Text label="Consent text" value={form.consentText} onChange={set("consentText")} />
              <Text label="Submit label" value={form.submitLabel} onChange={set("submitLabel")} />
              <Text
                label="Webhook secret slot (optional)"
                placeholder="doppler:convert/campaigns-webhook"
                value={form.slotRef}
                onChange={set("slotRef")}
              />
            </div>
          )}
        </>
      )}
      <Submit
        built={built}
        disabled={disabled}
        label={mode === "edit" ? "Update placement" : "Add placement"}
        onCommit={(next) => {
          editor.saved(next);
          onCommit(next, `Placement ${form.key} saved`);
        }}
      />
    </>
  );
}

function SurveyBuilder({ profile, disabled, onCommit }: BuilderProps) {
  const editor = useEntryForm(profile, "surveys", surveyDefaults, surveyFormFromEntry);
  const { form, set, mode } = editor;
  const built = editor.guard((current) => buildSurvey(current, form));
  const choice = isChoice(form.questionType);
  return (
    <>
      <ModePicker
        mode={mode}
        keys={editor.keys}
        selected={form.key}
        entryLabel="Existing survey"
        onMode={editor.chooseMode}
        onSelect={editor.edit}
      />
      <div className="row">
        {mode === "create" && <Text label="Survey key" value={form.key} onChange={set("key")} />}
        <Text label="Prompt" value={form.prompt} onChange={set("prompt")} />
        <Choice
          label="Question type"
          value={form.questionType}
          options={questionTypes}
          onChange={set("questionType")}
        />
        {choice && !form.optionRows && (
          <Text label="Options (comma separated)" value={form.options} onChange={set("options")} />
        )}
        <Text
          label="Incentive coupon code (optional)"
          value={form.couponCode}
          onChange={set("couponCode")}
        />
        <Toggle label="Enabled" checked={form.enabled ?? true} onChange={set("enabled")} />
      </div>
      {choice && form.optionRows && (
        <OptionRows rows={form.optionRows} onChange={set("optionRows")} />
      )}
      <Submit
        built={built}
        disabled={disabled}
        label={mode === "edit" ? "Update survey" : "Add survey"}
        onCommit={(next) => {
          editor.saved(next);
          onCommit(next, `Survey ${form.key} saved`);
        }}
      />
    </>
  );
}

function OfferBuilder({ profile, disabled, onCommit }: BuilderProps) {
  const [form, set] = useForm(offerDefaults);
  const keys = offerBlockKeys(profile);
  const blockKey = keys.includes(form.blockKey) ? form.blockKey : (keys[0] ?? "");
  const built = profile && buildOffer(profile, { ...form, blockKey });
  return (
    <>
      <div className="row">
        {keys.length ? (
          <Choice
            label="Offer block"
            value={blockKey}
            options={keys.map((key) => [key, key] as const)}
            onChange={set("blockKey")}
          />
        ) : (
          <p className="muted">Add an upsell, cross-sell or add-on block to attach offers.</p>
        )}
        <Choice
          label="Offer type"
          value={form.mode}
          options={[
            ["breaks", "Quantity breaks"],
            ["bundle", "Bundle"],
          ]}
          onChange={set("mode")}
        />
      </div>
      {form.mode === "breaks" ? (
        <div className="row">
          <Text
            label="Tiers (minimum:percent off)"
            placeholder="2:10, 4:15"
            value={form.tiers}
            onChange={set("tiers")}
          />
        </div>
      ) : (
        <div className="row">
          <Text
            label="Parent variant ID"
            value={form.parentVariantId}
            onChange={set("parentVariantId")}
          />
          <Text label="Bundle title" value={form.title} onChange={set("title")} />
          <Text
            label="Component variant IDs (comma separated)"
            value={form.components}
            onChange={set("components")}
          />
          <Text
            label="Bundle discount % (optional)"
            type="number"
            value={form.discountPercent}
            onChange={set("discountPercent")}
          />
        </div>
      )}
      <Submit
        built={built}
        disabled={disabled}
        label={form.mode === "breaks" ? "Set quantity breaks" : "Save bundle"}
        onCommit={(next) => onCommit(next, `Offer on block ${blockKey} saved`)}
      />
    </>
  );
}

function ExperimentBuilder({ profile, disabled, onCommit }: BuilderProps) {
  const editor = useEntryForm(profile, "experiments", experimentDefaults, experimentFormFromEntry);
  const { form, set, mode, entry } = editor;
  const bindable = profile ? checkoutBindableBlocks(profile, form.surface, form.slot.trim()) : [];
  const saved = entry && experimentFormFromEntry(entry);
  // A saved binding stays selectable while the experiment stays where it is.
  const savedBlockKey =
    saved?.surface === form.surface && saved.slot === form.slot.trim() ? saved.blockKey : "";
  const blockKeys = [...new Set([...bindable, ...(savedBlockKey ? [savedBlockKey] : [])])];
  const effectiveBlockKey = form.blockKey && blockKeys.includes(form.blockKey) ? form.blockKey : "";
  const built = editor.guard((current) =>
    buildExperiment(current, { ...form, blockKey: effectiveBlockKey }),
  );
  const customArms = entry !== undefined && !standardArms(entry);
  const weight = Number(form.treatmentWeight);
  const holdout = Number.isInteger(weight) && weight >= 1 && weight <= 99 ? 100 - weight : null;
  return (
    <>
      <ModePicker
        mode={mode}
        keys={editor.keys}
        selected={form.key}
        entryLabel="Existing experiment"
        onMode={editor.chooseMode}
        onSelect={editor.edit}
      />
      <div className="row">
        {mode === "create" && (
          <Text label="Experiment key" value={form.key} onChange={set("key")} />
        )}
        <Text label="Name" value={form.name} onChange={set("name")} />
        <Choice label="Surface" value={form.surface} options={surfaces} onChange={set("surface")} />
        <Text label="Slot" value={form.slot} onChange={set("slot")} />
        {form.surface === "checkout" && !customArms && (
          <Choice
            label="Target checkout block"
            value={effectiveBlockKey}
            options={[["", "None (draft only)"], ...blockKeys.map((k) => [k, k] as const)]}
            onChange={set("blockKey")}
          />
        )}
        <Choice
          label="Status"
          value={form.status}
          options={experimentStatuses.filter(
            ([status]) => status === "draft" || status === "running" || status === saved?.status,
          )}
          onChange={set("status")}
        />
        {!customArms && (
          <Text
            label="Treatment weight (%)"
            type="number"
            value={form.treatmentWeight}
            onChange={set("treatmentWeight")}
          />
        )}
      </div>
      <p className="muted">
        {customArms
          ? "This experiment has custom variants. Edit variants and weights in Source JSON."
          : `Control holdout weight ${holdout === null ? "not set" : `${holdout}%`}. Weights add up to 100%.`}
      </p>
      <Submit
        built={built}
        disabled={disabled}
        label={mode === "edit" ? "Update experiment" : "Add experiment"}
        onCommit={(next) => {
          editor.saved(next);
          onCommit(next, `Experiment ${form.key} saved`);
        }}
      />
    </>
  );
}

const builders = [
  ["promo", "Promo placement", PromoBuilder],
  ["survey", "Survey", SurveyBuilder],
  ["offer", "Bundle or quantity break", OfferBuilder],
  ["experiment", "Experiment", ExperimentBuilder],
] as const;

export function GuidedBuilders({
  profileText,
  locked,
  onUpdateProfile,
}: {
  profileText: string;
  locked: boolean;
  onUpdateProfile: (text: string) => void;
}) {
  const id = useId();
  const [active, setActive] = useState<(typeof builders)[number][0]>("promo");
  const [notice, setNotice] = useState("");
  const profile = readDraft(profileText);
  const commit = (next: Json, summary: string) => {
    onUpdateProfile(JSON.stringify(next, null, 2));
    setNotice(`${summary}. Review the change plan before applying.`);
  };
  return (
    <section className="panel">
      <h2>Guided builders</h2>
      <p className="muted">
        Create a new entry or edit an existing one. Editing updates only the fields shown and keeps
        advanced settings such as experiment keys, targeting, follow-ups and guardrails.
      </p>
      <div className="row" role="tablist" aria-label="Guided builders">
        {builders.map(([key, label]) => (
          <Button
            key={key}
            id={id + key}
            role="tab"
            variant="secondary"
            aria-selected={active === key}
            aria-controls={id + key + "-panel"}
            style={active === key ? { borderColor: "var(--color-accent)" } : undefined}
            onClick={() => setActive(key)}
          >
            {label}
          </Button>
        ))}
      </div>
      {!profile && <p className="warning">{MALFORMED_MESSAGE}</p>}
      {builders.map(([key, , Builder]) => (
        <div
          key={key}
          role="tabpanel"
          id={id + key + "-panel"}
          aria-labelledby={id + key}
          hidden={active !== key}
        >
          <Builder profile={profile} disabled={locked || !profile} onCommit={commit} />
        </div>
      ))}
      <div aria-live="polite">{notice && <p>{notice}</p>}</div>
    </section>
  );
}
