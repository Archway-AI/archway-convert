"use client";

import { Button } from "@archwayai/ui/ui";
import { useId, useState } from "react";

// Lightweight client checks only. The server validates the full schema on every plan.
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

/** Parses the editor text, or returns null when it is not a JSON object. */
export function readDraft(text: string): Json | null {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/** Replaces the entry with the same key, or appends it. */
function upsert(profile: Json, collection: string, entry: Json, field = "key"): Json {
  const current = entries(profile, collection);
  const index = current.findIndex((item) => isObject(item) && item[field] === entry[field]);
  return {
    ...profile,
    [collection]: index === -1 ? [...current, entry] : current.with(index, entry),
  };
}

const hasKey = (profile: Json | null, collection: string, key: string) =>
  !!profile && entries(profile, collection).some((item) => isObject(item) && item["key"] === key);

/** Trimmed plain text within the schema's length limit, or a failure naming the field. */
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

// ---------------------------------------------------------------- Promo placement

export interface PromoForm {
  readonly kind: "promo_bar" | "promo_overlay";
  readonly key: string;
  readonly message: string;
  readonly secondMessage: string;
  readonly completedMessage: string;
  readonly freeShippingThreshold: string;
  readonly countdown: "none" | "fixed" | "evergreen";
  readonly endsAt: string;
  readonly durationHours: string;
  readonly heading: string;
  readonly trigger: "exit_intent" | "scroll_percent" | "dwell_seconds";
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

function promoBar(form: PromoForm): Json | Failure {
  if (!KEY_RE.test(form.key))
    return fail("Use a key of lowercase letters, numbers, hyphens or underscores.");
  const messages: string[] = [];
  for (const [value, label] of [
    [form.message, "a message"],
    [form.secondMessage, "the second message"],
  ] as const) {
    if (!value.trim() && messages.length) continue;
    const text = plain(value, label, 500);
    if (failed(text)) return text;
    messages.push(text);
  }
  const entry: Json = { kind: "promo_bar", key: form.key, messages };
  if (form.completedMessage.trim()) {
    const text = plain(form.completedMessage, "the completed message", 500);
    if (failed(text)) return text;
    entry["completedMessage"] = text;
  }
  if (form.freeShippingThreshold.trim()) {
    const cents = Math.round(Number(form.freeShippingThreshold) * 100);
    if (!Number.isSafeInteger(cents) || cents < 0)
      return fail("Enter the free shipping threshold as an amount of 0 or more.");
    entry["freeShippingThresholdCents"] = cents;
  }
  if (form.countdown === "fixed") {
    const ends = new Date(form.endsAt);
    if (!form.endsAt || Number.isNaN(ends.getTime()))
      return fail("Choose when the countdown ends.");
    entry["countdown"] = { mode: "fixed", endsAtIso: ends.toISOString() };
  } else if (form.countdown === "evergreen") {
    const seconds = Math.round(Number(form.durationHours) * 3600);
    if (!form.durationHours.trim() || !(seconds >= 1 && seconds <= 604800))
      return fail("Enter an evergreen duration from 1 second up to 168 hours.");
    entry["countdown"] = { mode: "evergreen", durationSeconds: seconds };
  }
  return entry;
}

function promoOverlay(form: PromoForm): Json | Failure {
  if (!OVERLAY_KEY_RE.test(form.key))
    return fail("Use an overlay key that starts with a lowercase letter or underscore.");
  const heading = plain(form.heading, "a heading", 200);
  if (failed(heading)) return heading;
  let trigger: Json = { type: "exit_intent" };
  if (form.trigger === "scroll_percent") {
    const minPercent = wholeNumber(form.triggerValue, "the scroll depth", 1, 100);
    if (failed(minPercent)) return minPercent;
    trigger = { type: "scroll_percent", minPercent };
  } else if (form.trigger === "dwell_seconds") {
    const minSeconds = wholeNumber(form.triggerValue, "the dwell time", 0, 3600);
    if (failed(minSeconds)) return minSeconds;
    trigger = { type: "dwell_seconds", minSeconds };
  }
  const entry: Json = { kind: "promo_overlay", key: form.key, heading, triggers: [trigger] };
  if (form.leadCapture) {
    const channels = [form.email && "email", form.sms && "sms"].filter(Boolean);
    if (!channels.length) return fail("Choose email, SMS or both for lead capture.");
    const consentText = plain(form.consentText, "consent text", 2000);
    if (failed(consentText)) return consentText;
    const submitLabel = plain(form.submitLabel, "a submit label", 200);
    if (failed(submitLabel)) return submitLabel;
    const capture: Json = { channels, consentRequired: true, consentText, submitLabel };
    const ref = form.slotRef.trim();
    if (ref) {
      if (!SLOT_REF_RE.test(ref) || ref.length > 256)
        return fail(
          "Use a secret slot reference such as doppler:convert/campaigns-webhook, never a URL or raw secret.",
        );
      capture["campaignsWebhookSlotRef"] = ref;
    }
    entry["leadCapture"] = capture;
  }
  return entry;
}

export function buildPromo(profile: Json, form: PromoForm): Built {
  const entry = form.kind === "promo_bar" ? promoBar(form) : promoOverlay(form);
  return failed(entry) ? entry : { ok: true, profile: upsert(profile, "promoPlacements", entry) };
}

// ---------------------------------------------------------------- Survey

export const questionTypes = [
  ["single_choice", "Single choice"],
  ["multi_response", "Multiple choice"],
  ["nps", "Net Promoter Score"],
  ["open_ended", "Open ended"],
  ["date", "Date"],
] as const;

export interface SurveyForm {
  readonly key: string;
  readonly prompt: string;
  readonly questionType: (typeof questionTypes)[number][0];
  readonly options: string;
  readonly couponCode: string;
}

export const surveyDefaults: SurveyForm = {
  key: "new-survey",
  prompt: "What brought you to the store today?",
  questionType: "single_choice",
  options: "Search, Social media, Friend or family",
  couponCode: "",
};

export function buildSurvey(profile: Json, form: SurveyForm): Built {
  if (!KEY_RE.test(form.key))
    return fail("Use a key of lowercase letters, numbers, hyphens or underscores.");
  const prompt = plain(form.prompt, "a prompt", 200);
  if (failed(prompt)) return prompt;
  const entry: Json = { key: form.key, prompt, questionType: form.questionType };
  if (form.questionType === "single_choice" || form.questionType === "multi_response") {
    const labels = splitList(form.options);
    if (labels.length < 2 || labels.length > 20)
      return fail("List 2 to 20 options separated by commas.");
    const options = [];
    for (const label of labels) {
      const text = plain(label, "each option", 80);
      if (failed(text)) return text;
      options.push({ key: slug(text), label: text });
    }
    const keys = options.map((option) => option.key);
    if (keys.some((key) => !KEY_RE.test(key)) || new Set(keys).size !== keys.length)
      return fail("Give each option distinct letters or numbers.");
    entry["options"] = options;
  }
  if (form.couponCode.trim()) {
    const couponCode = plain(form.couponCode, "the coupon code", 64);
    if (failed(couponCode)) return couponCode;
    entry["incentive"] = { couponCode };
  }
  return { ok: true, profile: upsert(profile, "surveys", entry) };
}

// ---------------------------------------------------------------- Bundle / quantity break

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

/** Keys of blocks that accept quantity breaks and cart transform bundles. */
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
    const bundle: Json = {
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

// ---------------------------------------------------------------- Experiment

export const surfaces = [
  ["checkout", "Checkout"],
  ["thank_you", "Thank you"],
  ["order_status", "Order status"],
  ["cart", "Cart"],
  ["post_purchase", "Post-purchase"],
  ["landing_page", "Landing page"],
] as const;

export interface ExperimentForm {
  readonly key: string;
  readonly name: string;
  readonly surface: (typeof surfaces)[number][0];
  readonly slot: string;
  readonly status: "draft" | "running";
  readonly treatmentWeight: string;
  /** Optional enabled upsell block key at this surface/slot to bind the experiment to. */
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

export function buildExperiment(profile: Json, form: ExperimentForm): Built {
  if (!KEY_RE.test(form.key))
    return fail("Use a key of lowercase letters, numbers, hyphens or underscores.");
  const name = plain(form.name, "a name", 120);
  if (failed(name)) return name;
  const slot = plain(form.slot, "a slot", 128);
  if (failed(slot)) return slot;
  const weight = wholeNumber(form.treatmentWeight, "the treatment weight", 1, 99);
  if (failed(weight)) return weight;

  const targetBlockKey = form.blockKey?.trim() || "";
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
    if (idx === -1 || !isObject(targetBlock)) {
      return fail(`Select an enabled upsell block on ${form.surface}/${slot}.`);
    }
    nextBlocks = blocks.with(idx, { ...targetBlock, experimentKey: form.key });
    hasBoundCheckoutBlock = true;
  }

  if (form.surface === "checkout" && form.status === "running" && !hasBoundCheckoutBlock) {
    return fail(
      "Running checkout experiments must bind an enabled checkout upsell block at this slot, or save as Draft first.",
    );
  }

  const nextProfile = nextBlocks === blocks ? profile : { ...profile, blocks: nextBlocks };
  return {
    ok: true,
    profile: upsert(nextProfile, "experiments", {
      key: form.key,
      name,
      surface: form.surface,
      slot,
      status: form.status,
      variants: [
        { variantKey: "control_holdout", weight: 100 - weight, isHoldout: true },
        {
          variantKey: "treatment",
          weight,
          ...(targetBlockKey ? { blockKey: targetBlockKey } : {}),
        },
      ],
    }),
  };
}

// ---------------------------------------------------------------- UI

function useForm<T extends object>(initial: T) {
  const [form, setForm] = useState(initial);
  const set =
    <K extends keyof T>(key: K) =>
    (value: T[K]) =>
      setForm((current) => ({ ...current, [key]: value }));
  return [form, set] as const;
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
  const [form, set] = useForm(promoDefaults);
  const built = profile && buildPromo(profile, form);
  const bar = form.kind === "promo_bar";
  return (
    <>
      <div className="row">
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
              ]}
              onChange={set("trigger")}
            />
            {form.trigger !== "exit_intent" && (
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
        label={hasKey(profile, "promoPlacements", form.key) ? "Replace placement" : "Add placement"}
        onCommit={(next) => onCommit(next, `Placement ${form.key} saved`)}
      />
    </>
  );
}

function SurveyBuilder({ profile, disabled, onCommit }: BuilderProps) {
  const [form, set] = useForm(surveyDefaults);
  const built = profile && buildSurvey(profile, form);
  const choice = form.questionType === "single_choice" || form.questionType === "multi_response";
  return (
    <>
      <div className="row">
        <Text label="Survey key" value={form.key} onChange={set("key")} />
        <Text label="Prompt" value={form.prompt} onChange={set("prompt")} />
        <Choice
          label="Question type"
          value={form.questionType}
          options={questionTypes}
          onChange={set("questionType")}
        />
        {choice && (
          <Text label="Options (comma separated)" value={form.options} onChange={set("options")} />
        )}
        <Text
          label="Incentive coupon code (optional)"
          value={form.couponCode}
          onChange={set("couponCode")}
        />
      </div>
      <Submit
        built={built}
        disabled={disabled}
        label={hasKey(profile, "surveys", form.key) ? "Replace survey" : "Add survey"}
        onCommit={(next) => onCommit(next, `Survey ${form.key} saved`)}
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
  const [form, set] = useForm(experimentDefaults);
  const bindable = profile ? checkoutBindableBlocks(profile, form.surface, form.slot.trim()) : [];
  const effectiveBlockKey = form.blockKey && bindable.includes(form.blockKey) ? form.blockKey : "";
  const effectiveForm =
    effectiveBlockKey === (form.blockKey ?? "") ? form : { ...form, blockKey: effectiveBlockKey };
  const built = profile && buildExperiment(profile, effectiveForm);
  const weight = Number(form.treatmentWeight);
  const holdout = Number.isInteger(weight) && weight >= 1 && weight <= 99 ? 100 - weight : null;
  return (
    <>
      <div className="row">
        <Text label="Experiment key" value={form.key} onChange={set("key")} />
        <Text label="Name" value={form.name} onChange={set("name")} />
        <Choice label="Surface" value={form.surface} options={surfaces} onChange={set("surface")} />
        <Text label="Slot" value={form.slot} onChange={set("slot")} />
        {form.surface === "checkout" && (
          <Choice
            label="Target checkout block"
            value={effectiveBlockKey}
            options={[["", "None (draft only)"], ...bindable.map((k) => [k, k] as const)]}
            onChange={set("blockKey")}
          />
        )}
        <Choice
          label="Status"
          value={form.status}
          options={[
            ["draft", "Draft"],
            ["running", "Running"],
          ]}
          onChange={set("status")}
        />
        <Text
          label="Treatment weight (%)"
          type="number"
          value={form.treatmentWeight}
          onChange={set("treatmentWeight")}
        />
      </div>
      <p className="muted">
        Control holdout weight {holdout === null ? "—" : `${holdout}%`}. Weights add up to 100%.
      </p>
      <Submit
        built={built}
        disabled={disabled}
        label={hasKey(profile, "experiments", form.key) ? "Replace experiment" : "Add experiment"}
        onCommit={(next) => onCommit(next, `Experiment ${form.key} saved`)}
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
        Fill in a form to add an entry to the profile above. Saving over an existing key replaces
        that entry.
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
      {/* Keep every builder mounted so switching tabs keeps unsaved input. */}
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
