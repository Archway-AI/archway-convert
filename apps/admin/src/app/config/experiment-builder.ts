import { ExperimentSchema } from "@archwayai/convert-config/schema";
import { defaultSlots, placementSlot } from "./block-builder";
import {
  fail,
  failed,
  findEntry,
  isObject,
  KEY_RE,
  numeric,
  objects,
  plain,
  str,
  uniqueKey,
  upsert,
  wholeNumber,
  type Built,
  type Failure,
  type Json,
} from "./promo-builder";

export const surfaces = [
  ["checkout", "Checkout"],
  ["thank_you", "Thank-you page"],
  ["order_status", "Order status page"],
  ["cart", "Smart Cart"],
  ["post_purchase", "Post-purchase"],
  ["landing_page", "Landing page"],
] as const;
export type ExperimentSurface = (typeof surfaces)[number][0];

export const experimentStatuses = [
  ["draft", "Draft"],
  ["running", "Running"],
  ["paused", "Paused"],
  ["concluded", "Concluded"],
  ["archived", "Archived"],
] as const;
export type ExperimentStatus = (typeof experimentStatuses)[number][0];

/** The statuses an editor offers. Only promoting a winner concludes an experiment. */
export const editableStatuses = experimentStatuses.filter(([status]) => status !== "concluded");

export const CONCLUDED_MESSAGE = "This experiment has concluded. Duplicate it to start a new test.";

export interface ExperimentForm {
  readonly key: string;
  readonly name: string;
  readonly surface: ExperimentSurface;
  readonly slot: string;
  readonly status: ExperimentStatus;
  readonly treatmentWeight: string;
  /** Blank clears the treatment's block. Leave it out to keep an existing one. */
  readonly blockKey?: string;
  /** Promotion checks. Blank clears one, and leaving it out keeps the saved one. */
  readonly minExposuresPerArm?: string;
  readonly minConversionsPerArm?: string;
  /** Percent, such as "95.5". */
  readonly minWinProbabilityPct?: string;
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

/** The slot a new experiment starts with in each location. */
export const defaultExperimentSlot = (surface: ExperimentSurface) =>
  surface === "landing_page" ? "featured" : defaultSlots[surface];

/** Whether experiments can be merged in: a missing list is fine, any other value is not. */
export const hasExperimentList = (profile: Json) =>
  profile["experiments"] === undefined || Array.isArray(profile["experiments"]);

const isEnabledUpsell = (block: Json, surface: unknown, slot: unknown) =>
  block["surface"] === surface &&
  block["slot"] === slot &&
  block["enabled"] !== false &&
  block["blockType"] === "upsell_offer";

export const checkoutBindableBlocks = (
  profile: Json,
  surface: string,
  slot: string,
): readonly string[] =>
  surface === "checkout"
    ? objects(profile["blocks"]).flatMap((block) =>
        isEnabledUpsell(block, surface, slot) && typeof block["key"] === "string"
          ? [block["key"]]
          : [],
      )
    : [];

/** Whether a checkout experiment has an enabled upsell block at its slot. Others need none. */
const hasRequiredBlock = (profile: Json, { key, surface, slot }: Json) =>
  surface !== "checkout" ||
  objects(profile["blocks"]).some(
    (block) => isEnabledUpsell(block, surface, slot) && block["experimentKey"] === key,
  );

/**
 * What keeps a running checkout experiment from showing its treatments, if anything. Checkout looks
 * up the exact block a variant names, so another block at the same slot does not make up for it.
 */
export function checkoutBindingProblem(profile: Json, experiment: Json): string | undefined {
  const { key, surface, slot, status } = experiment;
  if (surface !== "checkout" || status !== "running") return undefined;
  const named = objects(experiment["variants"]).flatMap(({ isHoldout, blockKey }) =>
    isHoldout !== true && blockKey !== undefined ? [str(blockKey)] : [],
  );
  const needs = `Running experiment ${str(key)} needs`;
  if (!named.length)
    return hasRequiredBlock(profile, experiment)
      ? undefined
      : `${needs} an enabled checkout upsell block at its slot.`;
  for (const blockKey of named) {
    const block = findEntry(profile, "blocks", blockKey);
    const owner = str(block?.["experimentKey"]);
    const problem = !block
      ? "it is no longer available"
      : block["enabled"] === false
        ? "it is turned off"
        : !isEnabledUpsell(block, surface, slot)
          ? "it is not an upsell block at the checkout slot of this experiment"
          : owner !== key
            ? owner
              ? `it belongs to experiment ${owner}`
              : "it is not assigned to this experiment"
            : undefined;
    if (problem) return `${needs} block ${blockKey}, but ${problem}.`;
  }
  return undefined;
}

/**
 * Why an experiment cannot be at its location yet, if blocks elsewhere still belong to it. The old
 * location would keep assigning shoppers. A control holdout always belongs to an experiment, so it
 * has to be moved, removed or given to another one.
 */
export function leftBehindProblem(profile: Json, { key, surface, slot }: Json): string | undefined {
  const left = objects(profile["blocks"]).filter(
    (block) =>
      block["experimentKey"] === key && (block["surface"] !== surface || block["slot"] !== slot),
  );
  const [first] = left;
  if (!first) return undefined;
  const there = left.filter(
    (block) => block["surface"] === first["surface"] && block["slot"] === first["slot"],
  );
  const keys = there.map((block) => str(block["key"])).join(", ");
  const place = str(first["surface"]);
  const location = surfaces.find(([value]) => value === place)?.[1] ?? place;
  return `Block ${keys} still belongs to this experiment at ${location} (${str(first["slot"])}). Detach or remove that block before moving this experiment.`;
}

/** The arms of a holdout and treatment test, or null for a custom layout the form cannot express. */
export function standardArms(entry: Json | undefined): { holdout: Json; treatment: Json } | null {
  const variants = objects(entry?.["variants"]);
  const holdout = variants.find((variant) => variant["isHoldout"] === true);
  const treatment = variants.find((variant) => variant["isHoldout"] !== true);
  return variants.length === 2 && holdout && treatment ? { holdout, treatment } : null;
}

/**
 * The checkout blocks a form can choose from and the one it has chosen. A saved block stays
 * selectable while the experiment stays where it is, and is let go once it moves.
 */
export function blockChoices(
  profile: Json,
  form: ExperimentForm,
  saved: Json | undefined,
): { readonly keys: readonly string[]; readonly selected: string } {
  const slot = form.slot.trim();
  const savedKey =
    saved?.["surface"] === form.surface && saved["slot"] === slot
      ? str(standardArms(saved)?.treatment["blockKey"])
      : "";
  const keys = [
    ...new Set([
      ...checkoutBindableBlocks(profile, form.surface, slot),
      ...(savedKey ? [savedKey] : []),
    ]),
  ];
  const { blockKey = "" } = form;
  return { keys, selected: keys.includes(blockKey) ? blockKey : "" };
}

/* Promotion checks */

export const MAX_COUNT = 10_000_000;
const PERCENT_RE = /^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/;

/** "95.5" -> 0.955. Dividing whole hundredths of a percent gives the exact decimal. */
function probability(value: string): number | Failure {
  const text = value.trim();
  const hundredths = Math.round(Number(text) * 100);
  return PERCENT_RE.test(text) && hundredths <= 10_000
    ? hundredths / 10_000
    : fail(
        "Enter the minimum chance to beat control as a number from 0 to 100 with up to 2 decimals.",
      );
}

/** 0.57 -> "57", without the noise of multiplying decimals. */
export const percentText = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value)
    ? String(Number((value * 100).toFixed(10)))
    : "";

const promotionChecks = [
  {
    field: "minExposuresPerArm",
    input: "minExposuresPerArm",
    show: numeric,
    read: (value: string) => wholeNumber(value, "the minimum visitors per arm", 0, MAX_COUNT),
  },
  {
    field: "minConversionsPerArm",
    input: "minConversionsPerArm",
    show: numeric,
    read: (value: string) => wholeNumber(value, "the minimum orders per arm", 0, MAX_COUNT),
  },
  {
    field: "minWinProbability",
    input: "minWinProbabilityPct",
    show: percentText,
    read: probability,
  },
] as const;

/** The saved checks with every edited one replaced. Undefined when none are left. */
function buildChecks(saved: unknown, form: ExperimentForm): Json | undefined | Failure {
  const before = isObject(saved) ? saved : {};
  const next: Json = { ...before };
  let changed = false;
  for (const { field, input, show, read } of promotionChecks) {
    const value = form[input];
    if (value === undefined || value.trim() === show(before[field])) continue;
    changed = true;
    if (!value.trim()) {
      delete next[field];
      continue;
    }
    const result = read(value);
    if (failed(result)) return result;
    next[field] = result;
  }
  if (!changed) return isObject(saved) ? saved : undefined;
  return Object.keys(next).length ? next : undefined;
}

/* Saving */

/** A checkout block that has to change together with the experiment that uses it. */
export interface BlockPatch {
  readonly key: string;
  readonly entry: Json;
  /** The block before the change. */
  readonly base: Json | null;
}
export type BuiltExperiment =
  { readonly ok: true; readonly entry: Json; readonly blockPatch?: BlockPatch } | Failure;

function experimentSlot({ surface, slot }: ExperimentForm, base: Json | null): string | Failure {
  const value = slot.trim();
  // A published slot from before these rules stays valid until someone changes it.
  if (value && base && base["slot"] === value && base["surface"] === surface) return value;
  return surface === "landing_page"
    ? plain(slot, "a slot", 128)
    : placementSlot(slot, surface, "experiments");
}

/** Lets go of blocks that are gone or, once the experiment moves, that are somewhere else. */
function keepBlock(profile: Json, arm: Json, surface: string, slot: string, moved: boolean): Json {
  const { blockKey, ...rest } = arm;
  if (blockKey === undefined) return arm;
  const block = findEntry(profile, "blocks", str(blockKey));
  const fits = block && (!moved || (block["surface"] === surface && block["slot"] === slot));
  return fits ? arm : rest;
}

const missingBlock = (profile: Json) => (arm: Json) =>
  arm["blockKey"] !== undefined && !findEntry(profile, "blocks", str(arm["blockKey"]));

/**
 * The experiment the form describes, patched onto `existing` so settings it does not show survive.
 * `base` is the published experiment, or null when there is none. `profile` is what the experiment
 * is saved into, so everything it points to has to exist there.
 */
export function buildExperimentEntry(
  profile: Json,
  existing: Json | undefined,
  form: ExperimentForm,
  base: Json | null = existing ?? null,
): BuiltExperiment {
  if ([existing, base].some((entry) => entry?.["status"] === "concluded"))
    return fail(CONCLUDED_MESSAGE);
  if (form.status === "concluded")
    return fail("Promote a winner on Overview to conclude an experiment.");
  if (!KEY_RE.test(form.key))
    return fail("Use a key of lowercase letters, numbers, hyphens or underscores.");
  const name = plain(form.name, "a name", 120);
  if (failed(name)) return name;
  const slot = experimentSlot(form, base);
  if (failed(slot)) return slot;
  const { surface } = form;
  const page = objects(profile["landingPages"]).find(
    (entry) => entry["experimentKey"] === form.key,
  );
  if (page && surface !== "landing_page")
    return fail(
      `Landing page ${str(page["key"])} uses this experiment. Keep Location as Landing page, or detach it from the landing page first.`,
    );

  const movedFrom = (entry: Json | null | undefined) =>
    entry != null && (entry["surface"] !== surface || entry["slot"] !== slot);
  const moved = movedFrom(existing);
  // Compared with the published place too, so a move that is already drafted is checked again.
  if (moved || movedFrom(base) || !base) {
    const left = leftBehindProblem(profile, { key: form.key, surface, slot });
    if (left) return fail(left);
  }

  const arms = standardArms(existing);
  const custom = existing !== undefined && !arms;
  const savedWeight = arms?.treatment["weight"];
  // Custom layouts keep their weights, and a saved 0 or 100 stays valid until it is changed.
  const weight =
    custom || (typeof savedWeight === "number" && String(savedWeight) === form.treatmentWeight)
      ? Number(savedWeight)
      : wholeNumber(form.treatmentWeight, "the variant weight", 1, 99);
  if (failed(weight)) return weight;

  const savedBlockKey = str(arms?.treatment["blockKey"]);
  const chosen = custom ? "" : (form.blockKey ?? savedBlockKey).trim();
  const kept = chosen !== "" && chosen === savedBlockKey;
  const block = chosen ? findEntry(profile, "blocks", chosen) : undefined;
  // A block left behind by a move is let go. Any other choice has to work where the experiment is.
  const left = kept && moved && (block?.["surface"] !== surface || block["slot"] !== slot);
  const target = left ? "" : chosen;
  let blockPatch: BlockPatch | undefined;
  if (target) {
    if (!block && kept && surface === "checkout")
      return fail(`Block ${target} no longer exists. Choose another checkout upsell block.`);
    if (block && isEnabledUpsell(block, surface, slot)) {
      const owner = str(block["experimentKey"]);
      // Only checkout looks a treatment's block up by its owner, so only checkout binds one.
      if (!owner && surface === "checkout")
        blockPatch = { key: target, entry: { ...block, experimentKey: form.key }, base: block };
      // An unchanged binding can stay on a shared block, but only the owner may run on it.
      else if (owner && owner !== form.key && (!kept || moved || form.status === "running"))
        return fail(
          `Block ${target} is already bound to experiment ${owner}. Choose another block or unbind it first.`,
        );
    } else if (!kept || moved)
      return fail("Select an enabled upsell block at this location and slot.");
  }
  if (
    form.status === "running" &&
    !blockPatch &&
    !hasRequiredBlock(profile, { key: form.key, surface, slot })
  )
    return fail(
      "Running checkout experiments must bind an enabled checkout upsell block at this slot, or save as Draft first.",
    );

  const saved = objects(existing?.["variants"]);
  // The form cannot show custom variants, so a block one of them names is never dropped unseen.
  const lost = custom && !moved ? saved.find(missingBlock(profile)) : undefined;
  if (lost)
    return fail(
      `Block ${str(lost["blockKey"])} used by variant ${str(lost["variantKey"])} no longer exists. Update variants in Source JSON.`,
    );
  const place = (arm: Json) => keepBlock(profile, arm, surface, slot, moved);
  const weighTreatment = (arm: Json) => {
    const { blockKey: _saved, ...rest } = arm;
    return place({ ...rest, weight, ...(target ? { blockKey: target } : {}) });
  };
  const variants = custom
    ? saved.map(place)
    : arms
      ? saved.map((arm) =>
          arm === arms.holdout ? place({ ...arm, weight: 100 - weight }) : weighTreatment(arm),
        )
      : [
          { variantKey: "control_holdout", weight: 100 - weight, isHoldout: true },
          weighTreatment({ variantKey: "treatment" }),
        ];
  const entry: Json = {
    ...existing,
    key: form.key,
    name,
    surface,
    slot,
    status: form.status,
    variants,
  };
  const guardrails = buildChecks(existing?.["guardrails"], form);
  if (failed(guardrails)) return guardrails;
  if (guardrails) entry["guardrails"] = guardrails;
  else delete entry["guardrails"];
  const unbound = checkoutBindingProblem(
    blockPatch ? upsert(profile, "blocks", blockPatch.entry) : profile,
    entry,
  );
  if (unbound) return fail(unbound);

  const checked = ExperimentSchema.safeParse(entry);
  if (!checked.success)
    return fail(checked.error.issues[0]?.message ?? "Check the experiment settings.");
  return { ok: true, entry, ...(blockPatch ? { blockPatch } : {}) };
}

/**
 * What the preview shows. An experiment that only lacks a block to run on is still drawn, so the
 * split and the status stay current while the block is being chosen.
 */
export function buildExperimentPreview(
  profile: Json,
  existing: Json | undefined,
  form: ExperimentForm,
  base: Json | null,
): BuiltExperiment {
  const built = buildExperimentEntry(profile, existing, form, base);
  if (built.ok) return built;
  const unbound = buildExperimentEntry(
    profile,
    existing,
    { ...form, status: "draft", blockKey: "" },
    base,
  );
  return unbound.ok ? { ok: true, entry: { ...unbound.entry, status: form.status } } : built;
}

export function buildExperiment(profile: Json, form: ExperimentForm): Built {
  const built = buildExperimentEntry(profile, findEntry(profile, "experiments", form.key), form);
  if (!built.ok) return built;
  const { entry, blockPatch } = built;
  return {
    ok: true,
    profile: upsert(
      blockPatch ? upsert(profile, "blocks", blockPatch.entry) : profile,
      "experiments",
      entry,
    ),
  };
}

export function experimentFormFromEntry(entry: Json): ExperimentForm {
  const treatment = standardArms(entry)?.treatment;
  const checks = isObject(entry["guardrails"]) ? entry["guardrails"] : {};
  return {
    key: str(entry["key"]),
    name: str(entry["name"]),
    surface: surfaces.find(([surface]) => surface === entry["surface"])?.[0] ?? "checkout",
    slot: str(entry["slot"]),
    status: experimentStatuses.find(([status]) => status === entry["status"])?.[0] ?? "draft",
    treatmentWeight: numeric(treatment?.["weight"], experimentDefaults.treatmentWeight),
    blockKey: str(treatment?.["blockKey"]),
    minExposuresPerArm: numeric(checks["minExposuresPerArm"]),
    minConversionsPerArm: numeric(checks["minConversionsPerArm"]),
    minWinProbabilityPct: percentText(checks["minWinProbability"]),
  };
}

/* List actions */

export type QuickToggle =
  | { readonly action: "pause"; readonly targetStatus: "paused" }
  | { readonly action: "resume"; readonly targetStatus: "running" };

/** The one-step status change a list can offer. Anything else needs a look at the settings. */
export function canQuickToggleStatus(profile: Json, experiment: Json): QuickToggle | null {
  if (experiment["status"] === "running") return { action: "pause", targetStatus: "paused" };
  return experiment["status"] === "paused" &&
    !checkoutBindingProblem(profile, { ...experiment, status: "running" })
    ? { action: "resume", targetStatus: "running" }
    : null;
}

const COPY_SUFFIX = " (copy)";

/**
 * A draft copy under a free key, without a winner. A checkout copy also leaves the blocks of the
 * original, because a block belongs to one experiment.
 */
export function duplicateExperiment(entry: Json, takenKeys: readonly string[]): Json {
  const { winnerVariantKey: _winner, ...copy } = structuredClone(entry);
  const name = str(entry["name"])
    .slice(0, 120 - COPY_SUFFIX.length)
    // Never keep half of an emoji.
    .replace(/[\uD800-\uDBFF]$/, "");
  const form = experimentFormFromEntry(entry);
  const slot = experimentSlot(form, null);
  return {
    ...copy,
    key: uniqueKey(str(entry["key"]).slice(0, 123) + "-copy", takenKeys),
    name: name + COPY_SUFFIX,
    slot: failed(slot) ? defaultExperimentSlot(form.surface) : slot,
    status: "draft",
    ...(entry["surface"] === "checkout"
      ? { variants: objects(copy["variants"]).map(({ blockKey: _block, ...arm }) => arm) }
      : {}),
  };
}

/** Settings of a saved experiment that the form keeps but does not show. */
export function experimentAdvancedSettings(entry: Json): readonly string[] {
  const arms = standardArms(entry);
  const shown = entry["surface"] === "checkout" ? arms?.treatment : undefined;
  return [
    ...(arms ? [] : ["custom variants"]),
    ...objects(entry["variants"])
      .filter((arm) => arm !== shown && arm["blockKey"] !== undefined)
      .map((arm) => `block ${str(arm["blockKey"])} for ${str(arm["variantKey"])}`),
    ...(entry["winnerVariantKey"] === undefined ? [] : ["winning version"]),
  ];
}
