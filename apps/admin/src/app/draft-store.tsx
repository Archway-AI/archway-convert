"use client";
import {
  BlockSchema,
  ExperimentSchema,
  LandingPageSchema,
  PromoPlacementSchema,
  RulesetSchema,
  SurveySchema,
} from "@archwayai/convert-config/schema";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { bundleCurrencyMissing, hasBlockList } from "./config/block-builder";
import {
  checkoutBindingProblem,
  CONCLUDED_MESSAGE,
  hasExperimentList,
  leftBehindProblem,
} from "./config/experiment-builder";
import { hasLandingPageList } from "./config/landing-page-builder";
import {
  entries,
  findEntry,
  hasPromoList,
  isObject,
  KEY_RE,
  objects,
  str,
  type Json,
} from "./config/promo-builder";
import { hasRulesetList } from "./config/ruleset-builder";
import {
  hasReservedOption,
  hasSurveyList,
  questionTypeOf,
  selectableCount,
} from "./config/survey-builder";
import { draftScope } from "./draft-scope";

/* Draft model: pure functions over field-level patches of profile entries. */

/** The parts of the profile that have a focused editor. */
export type DraftDomain =
  "promos" | "surveys" | "blocks" | "landingPages" | "rulesets" | "experiments";

type IdField = "key" | "id";

interface DomainRules {
  /** The profile list that holds the entries. */
  readonly collection:
    "promoPlacements" | "surveys" | "blocks" | "landingPages" | "rulesets" | "experiments";
  /** The field that names an entry. */
  readonly idField: IdField;
  readonly hasList: (profile: Json) => boolean;
  /** What decides which fields an entry has. Edits made for one type never merge into another. */
  readonly typeOf: (entry: Json) => unknown;
  readonly isValid: (entry: unknown) => boolean;
  /** Whether a stored entry says if it is on. The schema fills that in, but entries are used as is. */
  readonly isStoredEntry: (entry: Json) => boolean;
  /** Whether a field-level merge produced a usable entry, given the two entries it came from. */
  readonly canMerge: (merged: Json, live: Json, draft: Json) => boolean;
}

/** Problems `SurveySchema` accepts: a limit nobody can reach, and an option Commerce would drop. */
const surveyProblems: readonly ((survey: Json) => boolean)[] = [
  (survey) => Number(survey["maxSelections"] ?? 0) > selectableCount(survey),
  hasReservedOption,
];

const hasEnabled = (entry: Json) => typeof entry["enabled"] === "boolean";

const domainRules: Readonly<Record<DraftDomain, DomainRules>> = {
  promos: {
    collection: "promoPlacements",
    idField: "key",
    hasList: hasPromoList,
    typeOf: (entry) => entry["kind"],
    isValid: (entry) => PromoPlacementSchema.safeParse(entry).success,
    isStoredEntry: hasEnabled,
    canMerge: () => true,
  },
  surveys: {
    collection: "surveys",
    idField: "key",
    hasList: hasSurveyList,
    typeOf: questionTypeOf,
    isValid: (entry) => SurveySchema.safeParse(entry).success,
    isStoredEntry: hasEnabled,
    canMerge: (merged, live, draft) =>
      SurveySchema.safeParse(merged).success &&
      surveyProblems.every((has) => !has(merged) || has(live) || has(draft)),
  },
  blocks: {
    collection: "blocks",
    idField: "key",
    hasList: hasBlockList,
    typeOf: (entry) => entry["blockType"],
    isValid: (entry) => BlockSchema.safeParse(entry).success,
    isStoredEntry: hasEnabled,
    canMerge: (merged, live, draft) =>
      BlockSchema.safeParse(merged).success &&
      (!bundleCurrencyMissing(merged) ||
        bundleCurrencyMissing(live) ||
        bundleCurrencyMissing(draft)),
  },
  landingPages: {
    collection: "landingPages",
    idField: "key",
    hasList: hasLandingPageList,
    typeOf: () => "landing_page",
    isValid: (entry) => LandingPageSchema.safeParse(entry).success,
    isStoredEntry: hasEnabled,
    canMerge: (merged) => LandingPageSchema.safeParse(merged).success,
  },
  rulesets: {
    collection: "rulesets",
    idField: "id",
    hasList: hasRulesetList,
    typeOf: () => "ruleset",
    isValid: (entry) => RulesetSchema.safeParse(entry).success,
    isStoredEntry: hasEnabled,
    canMerge: (merged) => RulesetSchema.safeParse(merged).success,
  },
  experiments: {
    collection: "experiments",
    idField: "key",
    hasList: hasExperimentList,
    typeOf: () => "experiment",
    isValid: (entry) => ExperimentSchema.safeParse(entry).success,
    isStoredEntry: (entry) => typeof entry["status"] === "string",
    canMerge: (merged) => ExperimentSchema.safeParse(merged).success,
  },
};
const DOMAINS = [
  "promos",
  "surveys",
  "blocks",
  "landingPages",
  "rulesets",
  "experiments",
] as const satisfies readonly DraftDomain[];

/** A block that saving an experiment bound to it, and what taking that back restores. */
export interface AutoBinding {
  readonly blockKey: string;
  /** The experiment the block belonged to right before, or null when it had none. */
  readonly previousExperimentKey: string | null;
}

export interface StagedEdit {
  readonly mode: "create" | "edit";
  readonly key: string;
  /** The full edited entry, including every setting the form does not show. */
  readonly entry: Json;
  /** The entry when editing started, or null for a new one. */
  readonly baseEntry: Json | null;
  readonly changedFields: Json;
  readonly removedFields: readonly string[];
  /** Only on experiments. Blocks bound by hand are never listed here, so they are never released. */
  readonly autoBound?: AutoBinding;
}
export type StagedPromoEdit = StagedEdit;

type StagedEdits = Readonly<Record<string, StagedEdit>>;

export interface WorkspaceDraft {
  readonly baseVersion: number;
  readonly baseDigest: string;
  readonly promos: StagedEdits;
  readonly surveys: StagedEdits;
  readonly blocks: StagedEdits;
  readonly landingPages: StagedEdits;
  readonly rulesets: StagedEdits;
  readonly experiments: StagedEdits;
}
export type PromoDraft = WorkspaceDraft;

export interface Baseline {
  readonly version: number;
  readonly digest: string;
  readonly profile: Json;
}

/** The conflict field for an entry that was added, removed or replaced as a whole. */
export const WHOLE_ENTRY = "*";
export const WHOLE_PROMO = WHOLE_ENTRY;

export interface FieldConflict {
  readonly domain: DraftDomain;
  readonly key: string;
  readonly field: string;
  readonly baseValue: unknown;
  readonly liveValue: unknown;
  readonly draftValue: unknown;
  /** The other landing page that has the drafted path. The draft value cannot be kept then. */
  readonly collidingKey?: string;
  /** Why the draft value cannot be kept. It can only be dropped, or edited until it fits. */
  readonly blocked?: string;
}

export type ConflictChoice = "draft" | "live";
/** Names the domain, because entries of different kinds can share a key. */
export const conflictId = ({
  domain,
  key,
  field,
}: Pick<FieldConflict, "domain" | "key" | "field">) => `${domain}:${key}:${field}`;

const conflictPage = ({ domain, key }: FieldConflict) => `${domain}:${key}`;

export type Reconciliation =
  | { readonly status: "reapplicable"; readonly draft: WorkspaceDraft }
  | {
      readonly status: "conflict";
      readonly conflicts: readonly FieldConflict[];
      /** The draft with every settled choice applied. Open conflicts keep their draft values. */
      readonly draft: WorkspaceDraft;
    };

const PREFIX = "archway-convert:draft:v1:";

export const draftStorageKey = (scope: string) => PREFIX + scope;

/** Deep equality for JSON values. Object key order does not matter and `undefined` means absent. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, i) => sameJson(item, b[i]));
  if (!isObject(a) || !isObject(b)) return false;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) =>
    sameJson(own(a, key), own(b, key)),
  );
}

/** Own properties only: entry keys such as `constructor` are valid. */
const own = (record: Json, key: string): unknown =>
  Object.hasOwn(record, key) ? record[key] : undefined;

const entriesOf = (profile: Json, domain: DraftDomain): readonly Json[] =>
  entries(profile, domainRules[domain].collection).filter(isObject);
/** The key of an entry, or its ID when it is a ruleset. */
export const entryIdOf = (domain: DraftDomain, entry: Json) =>
  str(entry[domainRules[domain].idField]);
export const findDomainEntry = (profile: Json, domain: DraftDomain, key: string) =>
  findEntry(profile, domainRules[domain].collection, key, domainRules[domain].idField);

export const promosOf = (profile: Json) => entriesOf(profile, "promos");
export const findPromo = (profile: Json, key: string) => findDomainEntry(profile, "promos", key);
export const surveysOf = (profile: Json) => entriesOf(profile, "surveys");
export const findSurvey = (profile: Json, key: string) => findDomainEntry(profile, "surveys", key);
export const blocksOf = (profile: Json) => entriesOf(profile, "blocks");
export const findBlock = (profile: Json, key: string) => findDomainEntry(profile, "blocks", key);
export const landingPagesOf = (profile: Json) => entriesOf(profile, "landingPages");
export const findLandingPage = (profile: Json, key: string) =>
  findDomainEntry(profile, "landingPages", key);
export const rulesetsOf = (profile: Json) => entriesOf(profile, "rulesets");
export const findRuleset = (profile: Json, id: string) => findDomainEntry(profile, "rulesets", id);

export const experimentsOf = (profile: Json) => entriesOf(profile, "experiments");
export const findExperiment = (profile: Json, key: string) =>
  findDomainEntry(profile, "experiments", key);

export const stagedDomainEdits = (
  draft: WorkspaceDraft | null,
  domain: DraftDomain,
): readonly StagedEdit[] => (draft ? Object.values(draft[domain]) : []);
export const stagedDomainEdit = (draft: WorkspaceDraft | null, domain: DraftDomain, key: string) =>
  stagedDomainEdits(draft, domain).find((edit) => edit.key === key);
export const allStagedEdits = (draft: WorkspaceDraft | null): readonly StagedEdit[] =>
  DOMAINS.flatMap((domain) => stagedDomainEdits(draft, domain));
/** The domains a draft changes. */
export const stagedDomains = (draft: WorkspaceDraft | null): readonly DraftDomain[] =>
  DOMAINS.filter((domain) => stagedDomainEdits(draft, domain).length > 0);
/** The profile lists the draft would change that hold something other than a list. */
export const malformedLists = (profile: Json, draft: WorkspaceDraft): readonly string[] =>
  stagedDomains(draft)
    .map((domain) => domainRules[domain])
    .filter(({ hasList }) => !hasList(profile))
    .map(({ collection }) => collection);

export const stagedEdits = (draft: WorkspaceDraft | null) => stagedDomainEdits(draft, "promos");
export const stagedEdit = (draft: WorkspaceDraft | null, key: string) =>
  stagedDomainEdit(draft, "promos", key);

export function createEdit(
  entry: Json,
  baseEntry: Json | null,
  idField: IdField = "key",
): StagedEdit {
  const base = baseEntry ?? {};
  const changed = Object.entries(entry).filter(
    ([field, value]) => value !== undefined && !sameJson(value, own(base, field)),
  );
  return {
    mode: baseEntry ? "edit" : "create",
    key: str(entry[idField]),
    entry,
    baseEntry,
    changedFields: Object.fromEntries(changed),
    removedFields: Object.keys(base).filter(
      (field) => base[field] !== undefined && own(entry, field) === undefined,
    ),
  };
}

export const createDomainEdit = (domain: DraftDomain, entry: Json, baseEntry: Json | null) =>
  createEdit(entry, baseEntry, domainRules[domain].idField);

const isNoop = (edit: StagedEdit) =>
  edit.baseEntry !== null && !Object.keys(edit.changedFields).length && !edit.removedFields.length;

const byKey = (edits: readonly StagedEdit[]): StagedEdits =>
  Object.fromEntries(edits.map((edit) => [edit.key, edit]));

/** The draft with the edits of one domain replaced, or null once nothing is staged at all. */
function withDomainEdits(
  draft: WorkspaceDraft | null,
  { version, digest }: Pick<Baseline, "version" | "digest">,
  domain: DraftDomain,
  edits: readonly StagedEdit[],
): WorkspaceDraft | null {
  const next: WorkspaceDraft = {
    promos: {},
    surveys: {},
    blocks: {},
    landingPages: {},
    rulesets: {},
    experiments: {},
    ...draft,
    baseVersion: version,
    baseDigest: digest,
    [domain]: byKey(edits),
  };
  return allStagedEdits(next).length ? next : null;
}

/** What an edit was made against. The profile is only needed to undo what an experiment bound. */
type EditBase = Pick<Baseline, "version" | "digest"> & Partial<Pick<Baseline, "profile">>;

/**
 * Adds an edit made against `base`, or drops the entry when nothing differs. A draft keeps its
 * oldest base, so publishing always checks each edit against changes made since.
 */
export function stageDomainEdit(
  draft: WorkspaceDraft | null,
  domain: DraftDomain,
  base: EditBase,
  edit: StagedEdit,
): WorkspaceDraft | null {
  // Choosing a block's experiment by hand settles it, so removing an experiment leaves it alone.
  const before = (stagedDomainEdit(draft, domain, edit.key)?.entry ?? edit.baseEntry)?.[OWNER];
  const rebound = draft && domain === "blocks" && edit.entry[OWNER] !== before;
  const next = putEdit(rebound ? forgetBinding(draft, edit.key) : draft, domain, base, edit);
  // Any block edit can contradict a binding a rebase left in place, so it is checked again here.
  return next && domain === "blocks" ? pruneStaleBindings(next) : next;
}

/** Stages an edit without settling anything an experiment bound. */
function putEdit(
  draft: WorkspaceDraft | null,
  domain: DraftDomain,
  base: EditBase,
  edit: StagedEdit,
): WorkspaceDraft | null {
  const from =
    draft && draft.baseVersion <= base.version
      ? { version: draft.baseVersion, digest: draft.baseDigest }
      : base;
  const others = (current: WorkspaceDraft | null) =>
    stagedDomainEdits(current, domain).filter(({ key }) => key !== edit.key);
  if (isNoop(edit)) {
    const rest =
      draft && domain === "experiments" ? withoutExperiment(draft, edit.key, base.profile) : draft;
    return withDomainEdits(rest, from, domain, others(rest));
  }
  // Saving an experiment again does not change which block its first save bound.
  const autoBound = edit.autoBound ?? stagedDomainEdit(draft, domain, edit.key)?.autoBound;
  return withDomainEdits(draft, from, domain, [
    ...others(draft),
    autoBound ? { ...edit, autoBound } : edit,
  ]);
}

export function unstageDomainEdit(
  draft: WorkspaceDraft | null,
  domain: DraftDomain,
  key: string,
): WorkspaceDraft | null {
  if (!draft) return null;
  const rest = domain === "blocks" ? forgetBinding(draft, key) : draft;
  return withDomainEdits(
    rest,
    { version: draft.baseVersion, digest: draft.baseDigest },
    domain,
    stagedDomainEdits(draft, domain).filter((edit) => edit.key !== key),
  );
}

/** The parts of a draft whose entries can name an experiment. */
const EXPERIMENT_USERS = ["promos", "blocks", "landingPages"] as const;
const OWNER = "experimentKey";

/** The edit with one field taken back, or null when nothing usable is left of it. */
function withoutField(domain: DraftDomain, edit: StagedEdit, field: string): StagedEdit | null {
  const { [field]: _dropped, ...rest } = edit.entry;
  const before = edit.baseEntry?.[field];
  const entry = before === undefined ? rest : { ...rest, [field]: before };
  const next = createDomainEdit(domain, entry, edit.baseEntry);
  return isNoop(next) || !domainRules[domain].isValid(entry) ? null : next;
}

const replaceEdit = (
  draft: WorkspaceDraft,
  domain: DraftDomain,
  key: string,
  edit: StagedEdit | null,
): WorkspaceDraft => ({
  ...draft,
  [domain]: byKey([
    ...stagedDomainEdits(draft, domain).filter((other) => other.key !== key),
    ...(edit ? [edit] : []),
  ]),
});
const blocksIn = (experiment: Json | null) =>
  objects(experiment?.["variants"]).map((variant) => variant["blockKey"]);
const orNull = (draft: WorkspaceDraft) => (allStagedEdits(draft).length ? draft : null);

const withoutAutoBound = ({ autoBound: _released, ...edit }: StagedEdit): StagedEdit => edit;

/**
 * Forgets what a block had before an experiment bound it. Whoever drops the block's draft has
 * settled that, so removing the experiment later must not bring it back.
 */
const forgetBinding = (draft: WorkspaceDraft, blockKey: string) =>
  stagedDomainEdits(draft, "experiments")
    .filter(({ autoBound }) => autoBound?.blockKey === blockKey)
    .reduce(
      (next, edit) => replaceEdit(next, "experiments", edit.key, withoutAutoBound(edit)),
      draft,
    );

/**
 * Gives the block that saving an experiment bound back to the experiment it had before. Its other
 * edits stay. A block that has since been assigned elsewhere, or that was bound by hand, is left
 * alone. `profile` is the store, for a block with no edit of its own.
 */
function releaseAutoBound(
  draft: WorkspaceDraft,
  experimentKey: string,
  profile: Json | undefined,
): WorkspaceDraft {
  const experiment = stagedDomainEdit(draft, "experiments", experimentKey);
  if (!experiment?.autoBound) return draft;
  const { blockKey, previousExperimentKey } = experiment.autoBound;
  const next = replaceEdit(draft, "experiments", experimentKey, withoutAutoBound(experiment));
  const staged = stagedDomainEdit(draft, "blocks", blockKey);
  // Binding a block again can match the store exactly, which leaves no edit to undo.
  const published = staged ? staged.baseEntry : ((profile && findBlock(profile, blockKey)) ?? null);
  const current = staged?.entry ?? published;
  if (current?.[OWNER] !== experimentKey) return next;
  const { [OWNER]: _owner, ...rest } = current;
  const entry = previousExperimentKey === null ? rest : { ...rest, [OWNER]: previousExperimentKey };
  if (!domainRules.blocks.isValid(entry)) return next;
  const edit = createDomainEdit("blocks", entry, published);
  return replaceEdit(next, "blocks", blockKey, isNoop(edit) ? null : edit);
}

/**
 * The draft without one experiment and the binding that came with it. Anything else that was
 * drafted to use the experiment stays, and Review reports it when the experiment does not exist.
 */
const withoutExperiment = (draft: WorkspaceDraft, key: string, profile: Json | undefined) =>
  replaceEdit(releaseAutoBound(draft, key, profile), "experiments", key, null);
/** Takes an experiment out of the draft. `profile` is the store the draft is made for. */
export const unstageExperimentEdit = (draft: WorkspaceDraft | null, key: string, profile: Json) =>
  draft && orNull(withoutExperiment(draft, key, profile));

/**
 * Binds a block to a drafted experiment, on top of whatever else is drafted for that block, and
 * records what the block had before.
 */
export function stageBlockBinding(
  draft: WorkspaceDraft | null,
  base: Baseline,
  blockKey: string,
  experimentKey: string,
): WorkspaceDraft | null {
  const staged = stagedDomainEdit(draft, "blocks", blockKey);
  const published = staged ? staged.baseEntry : (findBlock(base.profile, blockKey) ?? null);
  const current = staged?.entry ?? published;
  if (!current) return draft;
  const experiment = stagedDomainEdit(draft, "experiments", experimentKey);
  // Only checkout looks a treatment's block up by its owner, so only checkout binds one.
  const surface = (experiment?.entry ?? findExperiment(base.profile, experimentKey))?.["surface"];
  if (surface !== "checkout") return draft;
  const before = findBlock(applyStagedDraft(base.profile, draft), blockKey)?.[OWNER];
  const recorded =
    draft && experiment && before !== experimentKey
      ? replaceEdit(draft, "experiments", experimentKey, {
          ...experiment,
          autoBound: { blockKey, previousExperimentKey: str(before) || null },
        })
      : draft;
  const edit = createDomainEdit("blocks", { ...current, [OWNER]: experimentKey }, published);
  return putEdit(recorded, "blocks", base, edit);
}

/** Undoes the binding an experiment's last save made, unless it still uses that block. */
export function releaseBlockBinding(
  draft: WorkspaceDraft | null,
  profile: Json,
  experimentKey: string,
  usedBlockKey: string,
): WorkspaceDraft | null {
  const bound = stagedDomainEdit(draft, "experiments", experimentKey)?.autoBound;
  return draft && bound && bound.blockKey !== usedBlockKey
    ? releaseAutoBound(draft, experimentKey, profile)
    : draft;
}

/** The drafted blocks that an experiment uses, or used before the draft. */
function blockEditsOf(
  draft: WorkspaceDraft | null,
  profile: Json,
  experimentKey: string,
): readonly StagedEdit[] {
  const experiment = stagedDomainEdit(draft, "experiments", experimentKey);
  const named = new Set(
    [
      findExperiment(profile, experimentKey) ?? null,
      experiment?.baseEntry ?? null,
      experiment?.entry ?? null,
    ].flatMap(blocksIn),
  );
  return stagedDomainEdits(draft, "blocks").filter(
    ({ key, entry, baseEntry }) =>
      named.has(key) ||
      [entry, baseEntry, findBlock(profile, key)].some((block) => block?.[OWNER] === experimentKey),
  );
}

/** Whether the draft changes an experiment, or any block that belongs to it. */
export const hasExperimentChanges = (
  draft: WorkspaceDraft | null,
  { profile }: Pick<Baseline, "profile">,
  key: string,
) =>
  stagedDomainEdit(draft, "experiments", key) !== undefined ||
  blockEditsOf(draft, profile, key).length > 0;

export const stageEdit = (
  draft: WorkspaceDraft | null,
  base: Pick<Baseline, "version" | "digest">,
  edit: StagedEdit,
) => stageDomainEdit(draft, "promos", base, edit);
export const unstageEdit = (draft: WorkspaceDraft | null, key: string) =>
  unstageDomainEdit(draft, "promos", key);

/** One edit on top of the current entry. Only touched fields change on an entry that still exists. */
function patch(domain: DraftDomain, edit: StagedEdit, current: Json | undefined): Json {
  const { typeOf } = domainRules[domain];
  if (!current || !edit.baseEntry || typeOf(current) !== typeOf(edit.baseEntry)) return edit.entry;
  return Object.fromEntries(
    Object.entries({ ...current, ...edit.changedFields }).filter(
      ([field]) => !edit.removedFields.includes(field),
    ),
  );
}

function applyDomain(profile: Json, draft: WorkspaceDraft | null, domain: DraftDomain): Json {
  const { collection, hasList } = domainRules[domain];
  const edits = stagedDomainEdits(draft, domain);
  if (!edits.length || !hasList(profile)) return profile;
  const known = new Set(entriesOf(profile, domain).map((entry) => entryIdOf(domain, entry)));
  return {
    ...profile,
    [collection]: [
      ...entries(profile, collection).map((entry) => {
        const edit = isObject(entry) && stagedDomainEdit(draft, domain, entryIdOf(domain, entry));
        return edit ? patch(domain, edit, entry) : entry;
      }),
      ...edits.filter(({ key }) => !known.has(key)).map(({ entry }) => entry),
    ],
  };
}

export const applyStagedPromos = (profile: Json, draft: WorkspaceDraft | null) =>
  applyDomain(profile, draft, "promos");
/** The candidate profile: staged edits on top of any baseline, with everything else untouched. */
export const applyStagedDraft = (profile: Json, draft: WorkspaceDraft | null) =>
  DOMAINS.reduce((next, domain) => applyDomain(next, draft, domain), profile);

/** Fields with amounts in minor units, which only mean something in the entry's `currencyCode`. */
const AMOUNT_FIELDS = ["freeShippingThresholdCents", "tiers", "cartTransformBundles"] as const;
type AmountField = (typeof AMOUNT_FIELDS)[number];
const CURRENCY = "currencyCode";

/** Only the amounts in a field, so a new label or percentage never reads as a new price. */
export function monetaryValuesOf(field: AmountField, value: unknown): unknown {
  switch (field) {
    case "freeShippingThresholdCents":
      return value;
    case "tiers":
      return objects(value).map(({ thresholdCents, discountCents }) => ({
        thresholdCents,
        discountCents,
      }));
    case "cartTransformBundles":
      return objects(value).flatMap(({ parentVariantId, fixedBundlePriceCents, components }) => {
        const parts = objects(components).flatMap(({ merchandiseId, fixedUnitPriceCents }) =>
          fixedUnitPriceCents === undefined ? [] : [{ merchandiseId, fixedUnitPriceCents }],
        );
        return fixedBundlePriceCents === undefined && !parts.length
          ? []
          : [{ parentVariantId, fixedBundlePriceCents, parts }];
      });
  }
}
export const hasMonetaryChange = (field: AmountField, a: unknown, b: unknown) =>
  !sameJson(monetaryValuesOf(field, a), monetaryValuesOf(field, b));

const amountsDiffer = (field: AmountField, a: Json, b: Json) =>
  hasMonetaryChange(field, own(a, field), own(b, field));
const currencyDiffers = (a: Json, b: Json) => !sameJson(own(a, CURRENCY), own(b, CURRENCY));

/** Whether `entry` has amounts in a currency that none of `sources` had those same amounts in. */
const mixesCurrencies = (entry: Json, sources: readonly Json[]) =>
  AMOUNT_FIELDS.some(
    (field) =>
      amountsDiffer(field, entry, {}) &&
      sources.every(
        (source) => currencyDiffers(entry, source) || amountsDiffer(field, entry, source),
      ),
  );

/** One loaded edit taken back out. Settings the edit did not touch keep their current values. */
function unpatch(domain: DraftDomain, edit: StagedEdit, current: Json) {
  const { typeOf } = domainRules[domain];
  const { baseEntry, changedFields, removedFields } = edit;
  if (!baseEntry) return null;
  // The edit itself may have changed the type. Any other type was typed in by hand.
  if (typeOf(current) !== typeOf(baseEntry) && typeOf(current) !== typeOf(edit.entry))
    return baseEntry;
  const touched = new Set([...Object.keys(changedFields), ...removedFields]);
  const reverted = Object.fromEntries([
    ...Object.entries(current).filter(([field]) => !touched.has(field)),
    ...Object.entries(baseEntry).filter(([field]) => touched.has(field)),
  ]);
  return sameJson(reverted, baseEntry) ? baseEntry : reverted;
}

function revertDomain(
  profile: Json,
  draft: WorkspaceDraft,
  before: Json,
  domain: DraftDomain,
): Json {
  const { collection } = domainRules[domain];
  if (!stagedDomainEdits(draft, domain).length) return profile;
  const kept = entries(profile, collection).flatMap((entry) => {
    const edit = isObject(entry)
      ? stagedDomainEdit(draft, domain, entryIdOf(domain, entry))
      : undefined;
    if (!edit) return [entry];
    const reverted = unpatch(domain, edit, entry as Json);
    return reverted ? [reverted] : [];
  });
  if (kept.length || before[collection] !== undefined) return { ...profile, [collection]: kept };
  const { [collection]: _added, ...rest } = profile;
  return rest;
}

/**
 * A staged edit that cannot be taken out: its key does not name exactly one entry, or doing so
 * would put amounts typed by hand in another currency.
 */
export interface UnresolvedEdit {
  readonly domain: DraftDomain;
  readonly key: string;
  readonly matches: number;
  readonly reason?: "currency_dependency";
}

export type Reverted =
  | { readonly ok: true; readonly profile: Json }
  | { readonly ok: false; readonly unresolved: readonly UnresolvedEdit[] };

/** Whether undoing `edit` would misprice or drop amounts that were typed in after loading it. */
function dependsOnCurrency(domain: DraftDomain, edit: StagedEdit, current: Json): boolean {
  const { baseEntry: base, entry: loaded } = edit;
  const reverted = unpatch(domain, edit, current);
  if (!base || !reverted) return false;
  if (mixesCurrencies(reverted, [current, base])) return true;
  // Both parts revert together here, but the new amounts were meant in the drafted currency.
  return (
    currencyDiffers(base, loaded) &&
    currencyDiffers(base, current) &&
    AMOUNT_FIELDS.some(
      (field) =>
        amountsDiffer(field, current, {}) &&
        amountsDiffer(field, current, loaded) &&
        amountsDiffer(field, current, base),
    )
  );
}

/**
 * Undoes `applyStagedDraft(before, draft)` on a profile that was edited since. `draft` must be based
 * on `before`. Everything the draft did not touch is left as it is now. Fails without undoing
 * anything unless every staged key names exactly one entry, because a renamed entry still holds its
 * edit, and unless every amount stays in the currency it was entered in.
 */
export function revertStagedDraft(profile: Json, draft: WorkspaceDraft, before: Json): Reverted {
  const unresolved = DOMAINS.flatMap((domain) =>
    stagedDomainEdits(draft, domain).flatMap((edit): UnresolvedEdit[] => {
      const { key } = edit;
      const found = entriesOf(profile, domain).filter((entry) => entryIdOf(domain, entry) === key);
      const [current] = found;
      const matches = found.length;
      if (!current || matches !== 1) return [{ domain, key, matches }];
      return dependsOnCurrency(domain, edit, current)
        ? [{ domain, key, matches, reason: "currency_dependency" }]
        : [];
    }),
  );
  if (unresolved.length) return { ok: false, unresolved };
  return {
    ok: true,
    profile: DOMAINS.reduce((next, domain) => revertDomain(next, draft, before, domain), profile),
  };
}

function rebaseEdit(
  domain: DraftDomain,
  edit: StagedEdit,
  fresh: Json | undefined,
  choices: Readonly<Record<string, ConflictChoice>>,
): { readonly conflicts: readonly FieldConflict[]; readonly edit: StagedEdit | null } {
  const { typeOf, canMerge } = domainRules[domain];
  const { key, entry, baseEntry: base } = edit;
  const choiceFor = (field: string) => own(choices, conflictId({ domain, key, field }));

  /** Settles the entry as one piece, for when its fields cannot be merged one by one. */
  const wholeEntry = () => {
    if (fresh && sameJson(fresh, entry)) return { conflicts: [], edit: null };
    const choice = choiceFor(WHOLE_ENTRY);
    if (choice === "live") return { conflicts: [], edit: null };
    const rebased = createDomainEdit(domain, entry, fresh ?? null);
    if (choice === "draft") return { conflicts: [], edit: rebased };
    const conflict = {
      domain,
      key,
      field: WHOLE_ENTRY,
      baseValue: base,
      liveValue: fresh ?? null,
      draftValue: entry,
    };
    return { conflicts: [conflict], edit: rebased };
  };

  // Concluding is final: a winner was promoted, and a drafted status must not restart the test.
  if (domain === "experiments" && fresh?.["status"] === "concluded") {
    const { conflicts, edit: rebased } = wholeEntry();
    if (!rebased) return { conflicts, edit: null };
    const conflict = {
      domain,
      key,
      field: WHOLE_ENTRY,
      baseValue: base,
      liveValue: fresh,
      draftValue: entry,
      blocked: CONCLUDED_MESSAGE,
    };
    return { conflicts: [conflict], edit: rebased };
  }

  const intact = base ? fresh !== undefined && typeOf(fresh) === typeOf(base) : !fresh;
  if (!intact) return wholeEntry();
  if (!base || !fresh) return { conflicts: [], edit };

  const touched = new Set([...Object.keys(edit.changedFields), ...edit.removedFields]);
  /** Whether the merged entry takes its live value for a field that live changed. */
  const takesLiveChange = (field: string) =>
    (!touched.has(field) || choiceFor(field) === "live") &&
    !sameJson(own(base, field), own(fresh, field));
  /** Whether a drafted field reads differently because of what live changed next to it. */
  const repricedByLive = (field: string) =>
    field === CURRENCY
      ? AMOUNT_FIELDS.some(
          (amount) => takesLiveChange(amount) && amountsDiffer(amount, base, fresh),
        )
      : AMOUNT_FIELDS.some(
          (amount) =>
            field === amount && takesLiveChange(CURRENCY) && amountsDiffer(amount, base, entry),
        );
  // Both sides changed the currency and the amounts, so choosing them one by one could mix them.
  const contested = (field: string, differs: (a: Json, b: Json) => boolean) =>
    touched.has(field) && differs(base, fresh) && differs(base, entry) && differs(fresh, entry);
  if (
    contested(CURRENCY, currencyDiffers) &&
    AMOUNT_FIELDS.some((field) => contested(field, (a, b) => amountsDiffer(field, a, b)))
  )
    return wholeEntry();

  const conflicts: FieldConflict[] = [];
  const keepLive = new Set<string>();
  for (const field of touched) {
    const [baseValue, liveValue, draftValue] = [base, fresh, entry].map((from) => own(from, field));
    // Checked both ways: a drafted currency must not silently reprice amounts that live changed.
    const moved = !sameJson(baseValue, liveValue) || repricedByLive(field);
    const agreed = sameJson(liveValue, draftValue) && !sameJson(baseValue, liveValue);
    if (!moved || agreed) continue;
    const choice = choiceFor(field);
    if (choice === "live") keepLive.add(field);
    else if (choice !== "draft")
      conflicts.push({ domain, key, field, baseValue, liveValue, draftValue });
  }
  const kept: StagedEdit = {
    ...edit,
    changedFields: Object.fromEntries(
      Object.entries(edit.changedFields).filter(([field]) => !keepLive.has(field)),
    ),
    removedFields: edit.removedFields.filter((field) => !keepLive.has(field)),
  };
  const merged = patch(domain, kept, fresh);
  // Checked once every field is settled, because a choice can also be what makes the merge work.
  // With a drafted currency, the amounts must come from the side whose currency the entry ends up in.
  const mixed = touched.has(CURRENCY) && mixesCurrencies(merged, [fresh, entry]);
  if (!conflicts.length && (mixed || !canMerge(merged, fresh, entry))) return wholeEntry();
  const rebased = createDomainEdit(domain, merged, fresh);
  return { conflicts, edit: isNoop(rebased) ? null : rebased };
}

/**
 * Settles drafted landing page paths that another page has. Two pages can never share a path, so
 * the drafted one can only be taken back or edited.
 */
function settleSlugs(
  profile: Json,
  draft: WorkspaceDraft,
  choices: Readonly<Record<string, ConflictChoice>>,
): { readonly conflicts: readonly FieldConflict[]; readonly draft: WorkspaceDraft } {
  const domain = "landingPages";
  const candidates = entriesOf(applyDomain(profile, draft, domain), domain);
  const conflicts = stagedDomainEdits(draft, domain).flatMap((edit): FieldConflict[] => {
    const { key, entry, baseEntry } = edit;
    // A page that keeps its live path is never the one to change.
    if (baseEntry && !Object.hasOwn(edit.changedFields, "slug")) return [];
    const { slug } = entry;
    const other = candidates.find((page) => page["slug"] === slug && page["key"] !== key);
    return other
      ? [
          {
            domain,
            key,
            field: "slug",
            baseValue: baseEntry?.["slug"],
            liveValue: baseEntry?.["slug"],
            draftValue: slug,
            collidingKey: str(other["key"]),
          },
        ]
      : [];
  });
  const dropped = conflicts.find((conflict) =>
    [conflict, { ...conflict, field: WHOLE_ENTRY }].some(
      (choice) => choices[conflictId(choice)] === "live",
    ),
  );
  if (!dropped) return { conflicts, draft };
  const { entry, baseEntry } = stagedDomainEdit(draft, domain, dropped.key)!;
  const others = stagedDomainEdits(draft, domain).filter(({ key }) => key !== dropped.key);
  const reverted = baseEntry && createEdit({ ...entry, slug: baseEntry["slug"] }, baseEntry);
  const kept = reverted && !isNoop(reverted) ? [...others, reverted] : others;
  // Taking one path back can free or take another, so every page is checked again.
  return settleSlugs(profile, { ...draft, [domain]: byKey(kept) }, choices);
}

/** What stops a drafted experiment from working with the rest of `candidate`, if anything. */
function experimentProblem({ key, changedFields }: StagedEdit, candidate: Json) {
  const entry = findExperiment(candidate, key);
  if (!entry) return undefined;
  const touches = (...fields: string[]) =>
    fields.some((field) => Object.hasOwn(changedFields, field));
  if (touches("variants")) {
    const missing = objects(entry["variants"])
      .map((variant) => variant["blockKey"])
      .find((blockKey) => blockKey !== undefined && !findBlock(candidate, str(blockKey)));
    if (missing !== undefined)
      return `Block ${str(missing)} is no longer available, and this experiment uses it.`;
  }
  const page =
    entry["surface"] === "landing_page"
      ? undefined
      : landingPagesOf(candidate).find((item) => item[OWNER] === key);
  if (page && touches("surface"))
    return `Landing page ${str(page["key"])} uses this experiment, so its location has to stay Landing page.`;
  return touches("surface", "slot") ? leftBehindProblem(candidate, entry) : undefined;
}

/** The block settings that decide whether an experiment can show the block. */
const BINDING_FIELDS = [OWNER, "enabled", "slot", "surface"] as const;

interface BrokenReference {
  readonly domain: DraftDomain;
  readonly edit: StagedEdit;
  readonly field: string;
  readonly blocked: string;
}

/**
 * Running checkout experiments that the draft touches and that could not show their treatments. The
 * block edit that breaks one is reported when taking it back is enough. Otherwise it is the drafted
 * experiment, or every drafted block it uses.
 */
function brokenBindings(profile: Json, draft: WorkspaceDraft, candidate: Json): BrokenReference[] {
  return experimentsOf(candidate).flatMap((experiment): BrokenReference[] => {
    const key = str(experiment["key"]);
    const blocked = checkoutBindingProblem(candidate, experiment);
    if (blocked === undefined) return [];
    const edits = blockEditsOf(draft, profile, key);
    const isFixedWithout = (edit: StagedEdit, field: string) => {
      const left = field === WHOLE_ENTRY ? null : withoutField("blocks", edit, field);
      const next = replaceEdit(draft, "blocks", edit.key, left);
      return checkoutBindingProblem(applyStagedDraft(profile, next), experiment) === undefined;
    };
    const causes = edits.flatMap((edit): BrokenReference[] => {
      const touched = BINDING_FIELDS.filter(
        (field) => edit.baseEntry && !sameJson(edit.entry[field], edit.baseEntry[field]),
      );
      const field = [...touched, WHOLE_ENTRY].find((name) => isFixedWithout(edit, name));
      return field === undefined ? [] : [{ domain: "blocks", edit, field, blocked }];
    });
    if (causes.length) return causes;
    const staged = stagedDomainEdit(draft, "experiments", key);
    return staged
      ? [{ domain: "experiments", edit: staged, field: WHOLE_ENTRY, blocked }]
      : edits.map((edit) => ({ domain: "blocks", edit, field: WHOLE_ENTRY, blocked }));
  });
}

/** Why an entry cannot use the experiment it was drafted with, if it cannot. */
function ownerProblem(domain: DraftDomain, edit: StagedEdit, candidate: Json): string | undefined {
  const owner = edit.changedFields[OWNER];
  if (typeof owner !== "string") return undefined;
  const experiment = findExperiment(candidate, owner);
  if (!experiment) return `Experiment ${owner} is no longer available.`;
  return domain === "landingPages" && experiment["surface"] !== "landing_page"
    ? `Experiment ${owner} does not run on landing pages.`
    : undefined;
}

/**
 * Finds drafted entries that no longer fit together, such as an experiment whose block was removed
 * from the store. These can only be dropped or edited, because publishing would refuse them.
 */
function settleReferences(
  profile: Json,
  draft: WorkspaceDraft,
  choices: Readonly<Record<string, ConflictChoice>>,
): { readonly conflicts: readonly FieldConflict[]; readonly draft: WorkspaceDraft } {
  const candidate = applyStagedDraft(profile, draft);
  const broken = [
    ...EXPERIMENT_USERS.flatMap((domain) =>
      stagedDomainEdits(draft, domain).flatMap((edit): BrokenReference[] => {
        const blocked = ownerProblem(domain, edit, candidate);
        return blocked === undefined ? [] : [{ domain, edit, field: OWNER, blocked }];
      }),
    ),
    ...stagedDomainEdits(draft, "experiments").flatMap((edit): BrokenReference[] => {
      const blocked = experimentProblem(edit, candidate);
      return blocked === undefined
        ? []
        : [{ domain: "experiments", edit, field: WHOLE_ENTRY, blocked }];
    }),
    ...brokenBindings(profile, draft, candidate),
  ];
  // Two problems can have the same way out, which is offered once with the first reason.
  const found = new Map<string, FieldConflict>();
  for (const { domain, edit, field, blocked } of broken) {
    const { key, entry, baseEntry } = edit;
    const whole = field === WHOLE_ENTRY;
    const before = whole ? baseEntry : baseEntry?.[field];
    const draftValue = whole ? entry : entry[field];
    const conflict = { domain, key, field, baseValue: before, liveValue: before, draftValue };
    const id = conflictId(conflict);
    if (!found.has(id)) found.set(id, { ...conflict, blocked });
  }
  const conflicts = [...found.values()];
  const dropped = conflicts.find((conflict) => choices[conflictId(conflict)] === "live");
  if (!dropped) return { conflicts, draft };
  const { domain, key, field } = dropped;
  const edit = stagedDomainEdit(draft, domain, key)!;
  const left = field === WHOLE_ENTRY ? null : withoutField(domain, edit, field);
  // Dropping one entry can fix or break another, so every reference is checked again.
  // Only dropping the block's owner, or the whole edit, settles the binding an experiment made.
  const settled = domain === "blocks" && !left && (field === WHOLE_ENTRY || field === OWNER);
  const from = settled ? forgetBinding(draft, key) : draft;
  return settleReferences(profile, replaceEdit(from, domain, key, left), choices);
}

/**
 * Rebases the drafted experiments first, because giving one up also gives up the block it bound.
 * `draft` comes back with those blocks released, before their own changes are compared.
 */
function rebaseExperiments(
  loaded: WorkspaceDraft,
  profile: Json,
  choices: Readonly<Record<string, ConflictChoice>>,
): {
  readonly conflicts: readonly FieldConflict[];
  readonly experiments: StagedEdits;
  readonly draft: WorkspaceDraft;
} {
  const domain = "experiments";
  const takesLive = (key: string, field: string) =>
    own(choices, conflictId({ domain, key, field })) === "live";
  let draft = loaded;
  const conflicts: FieldConflict[] = [];
  const kept: StagedEdit[] = [];
  for (const staged of stagedDomainEdits(loaded, domain)) {
    const { key, autoBound } = staged;
    if (takesLive(key, WHOLE_ENTRY)) {
      draft = withoutExperiment(draft, key, profile);
      continue;
    }
    const fresh = findExperiment(profile, key);
    const { edit, conflicts: open } = rebaseEdit(domain, staged, fresh, choices);
    conflicts.push(...open);
    if (!autoBound) {
      if (edit) kept.push(edit);
      continue;
    }
    const { blockKey } = autoBound;
    const dismissed =
      !edit &&
      [...Object.keys(staged.changedFields), ...staged.removedFields].some((field) =>
        takesLive(key, field),
      );
    const uses = blocksIn(edit?.entry ?? fresh ?? null).includes(blockKey);
    if (dismissed || !uses) draft = releaseAutoBound(draft, key, profile);
    // A binding that the store has made as well is no longer the draft's to take back.
    const published =
      stagedDomainEdit(draft, "blocks", blockKey)?.changedFields[OWNER] === key &&
      findBlock(profile, blockKey)?.[OWNER] === key;
    if (edit) kept.push(uses && !published ? { ...edit, autoBound } : withoutAutoBound(edit));
  }
  return { conflicts, experiments: byKey(kept), draft };
}

/**
 * Moves a draft onto a newer baseline. Untouched fields take their live values; a field changed on
 * both sides is reported until `choices` settles it, so no edit is ever dropped silently.
 */
export function reconcileDraftWithBaseline(
  draft: WorkspaceDraft,
  freshBaseline: Baseline,
  choices: Readonly<Record<string, ConflictChoice>> = {},
): Reconciliation {
  const { version, digest, profile } = freshBaseline;
  const tests = rebaseExperiments(draft, profile, choices);
  const conflicts: FieldConflict[] = [];
  const rebase = (domain: DraftDomain) =>
    byKey(
      stagedDomainEdits(tests.draft, domain).flatMap((staged) => {
        const result = rebaseEdit(
          domain,
          staged,
          findDomainEntry(profile, domain, staged.key),
          choices,
        );
        conflicts.push(...result.conflicts);
        return result.edit ? [result.edit] : [];
      }),
    );
  const rebased: WorkspaceDraft = {
    baseVersion: version,
    baseDigest: digest,
    promos: rebase("promos"),
    surveys: rebase("surveys"),
    blocks: rebase("blocks"),
    landingPages: rebase("landingPages"),
    rulesets: rebase("rulesets"),
    experiments: tests.experiments,
  };
  conflicts.push(...tests.conflicts);
  const settled = settleSlugs(profile, rebased, choices);
  // A page that is in question as a whole is settled first. A collision replaces a plain path choice.
  const whole = conflicts.filter(({ field }) => field === WHOLE_ENTRY).map(conflictPage);
  const collisions = settled.conflicts.filter(
    (conflict) => !whole.includes(conflictPage(conflict)),
  );
  const replaced = new Set(collisions.map(conflictId));
  const asked = [...conflicts.filter((item) => !replaced.has(conflictId(item))), ...collisions];
  const linked = settleReferences(profile, settled.draft, choices);
  // An entry that is already in question is settled first, which can also fix what points to it.
  const pending = new Set(asked.map(conflictPage));
  const open = [...asked, ...linked.conflicts.filter((item) => !pending.has(conflictPage(item)))];
  const rebasedDraft = pruneStaleBindings(linked.draft, profile);
  return open.length
    ? { status: "conflict", conflicts: open, draft: rebasedDraft }
    : { status: "reapplicable", draft: rebasedDraft };
}

/** The draft left after `profile` was published: edits it already contains are done. */
export function withoutPublished(
  draft: WorkspaceDraft | null,
  profile: Json,
): WorkspaceDraft | null {
  const isDone = (domain: DraftDomain, { key, changedFields, removedFields }: StagedEdit) => {
    const live = findDomainEntry(profile, domain, key);
    return (
      live !== undefined &&
      Object.entries(changedFields).every(([field, value]) => sameJson(value, own(live, field))) &&
      removedFields.every((field) => own(live, field) === undefined)
    );
  };
  const left = DOMAINS.reduce<WorkspaceDraft | null>(
    (rest, domain) =>
      stagedDomainEdits(draft, domain)
        .filter((edit) => isDone(domain, edit))
        .reduce((next, { key }) => unstageDomainEdit(next, domain, key), rest),
    draft,
  );
  return left && pruneStaleBindings(left, profile);
}

/* Storage: one sessionStorage entry per workspace scope. */

/** The published schema decides what an entry is, so a restored one cannot break its pages. */
const isStoredEntry = (domain: DraftDomain, value: unknown, key: string): value is Json =>
  isObject(value) &&
  entryIdOf(domain, value) === key &&
  domainRules[domain].isStoredEntry(value) &&
  domainRules[domain].isValid(value);

/** The stored binding of an experiment, or null when it is not one. */
function parseAutoBound(value: unknown): AutoBinding | null {
  if (!isObject(value) || Object.keys(value).length !== 2) return null;
  const { blockKey, previousExperimentKey: previous } = value;
  if (typeof blockKey !== "string" || !KEY_RE.test(blockKey)) return null;
  if (previous !== null && (typeof previous !== "string" || !KEY_RE.test(previous))) return null;
  return { blockKey, previousExperimentKey: previous };
}

/**
 * Whether a stored binding is one saving the experiment could have made: a checkout treatment uses
 * the block, and a drafted block still belongs to the experiment. A block with no edit can match
 * the store again after binding.
 */
function bindingFits({ key, entry, autoBound }: StagedEdit, blocks: StagedEdits): boolean {
  if (!autoBound) return true;
  const { blockKey, previousExperimentKey } = autoBound;
  const block = blocks[blockKey];
  return (
    entry["surface"] === "checkout" &&
    objects(entry["variants"]).some(
      (variant) => variant["isHoldout"] !== true && variant["blockKey"] === blockKey,
    ) &&
    previousExperimentKey !== key &&
    (!block || block.entry[OWNER] === key)
  );
}

/**
 * The draft without bindings that live changes have made stale, such as a block the store unbound
 * or moved to the holdout, so a draft rebased onto the store or left after publishing still reads
 * back from storage. With `profile`, a bound block with no edit of its own must still belong to
 * the experiment there, so a later edit to that block cannot contradict the binding.
 */
function pruneStaleBindings(draft: WorkspaceDraft, profile?: Json): WorkspaceDraft {
  const ownedInStore = ({ key, autoBound }: StagedEdit) =>
    !profile ||
    !autoBound ||
    draft.blocks[autoBound.blockKey] !== undefined ||
    findBlock(profile, autoBound.blockKey)?.[OWNER] === key;
  const stale = stagedDomainEdits(draft, "experiments").filter(
    (edit) => !bindingFits(edit, draft.blocks) || !ownedInStore(edit),
  );
  return stale.reduce(
    (next, edit) => replaceEdit(next, "experiments", edit.key, withoutAutoBound(edit)),
    draft,
  );
}

/** The stored edits of one domain, or null when any of them is not valid. */
function parseEdits(domain: DraftDomain, value: unknown): StagedEdits | null {
  if (!isObject(value)) return null;
  const edits: StagedEdit[] = [];
  for (const [key, edit] of Object.entries(value)) {
    if (!isObject(edit) || edit["key"] !== key || !isStoredEntry(domain, edit["entry"], key))
      return null;
    const base = edit["baseEntry"];
    if (
      edit["mode"] === "create"
        ? base !== null
        : edit["mode"] !== "edit" || !isStoredEntry(domain, base, key)
    )
      return null;
    // Derived again rather than trusted, so the patch always matches the two entries.
    const parsed = createDomainEdit(domain, edit["entry"], base as Json | null);
    if (edit["autoBound"] === undefined) {
      edits.push(parsed);
      continue;
    }
    const autoBound = domain === "experiments" ? parseAutoBound(edit["autoBound"]) : null;
    if (!autoBound) return null;
    edits.push({ ...parsed, autoBound });
  }
  return byKey(edits);
}

/** Reads a stored draft, or null when it is not one. Older drafts lack the parts added since. */
export function parseDraft(text: string | null): WorkspaceDraft | null {
  if (!text) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(value)) return null;
  const { baseVersion, baseDigest } = value;
  if (typeof baseVersion !== "number" || !Number.isSafeInteger(baseVersion) || baseVersion < 0)
    return null;
  if (typeof baseDigest !== "string" || !/^[a-f0-9]{64}$/.test(baseDigest)) return null;
  const promos = parseEdits("promos", value["promos"]);
  const added = (domain: DraftDomain) =>
    parseEdits(domain, value[domain] === undefined ? {} : value[domain]);
  const [surveys, blocks, landingPages, rulesets, experiments] = [
    added("surveys"),
    added("blocks"),
    added("landingPages"),
    added("rulesets"),
    added("experiments"),
  ];
  if (!promos || !surveys || !blocks || !landingPages || !rulesets || !experiments) return null;
  if (!Object.values(experiments).every((edit) => bindingFits(edit, blocks))) return null;
  const draft = {
    baseVersion,
    baseDigest,
    promos,
    surveys,
    blocks,
    landingPages,
    rulesets,
    experiments,
  };
  return allStagedEdits(draft).length ? draft : null;
}

export function readStoredDraft(scope: string): WorkspaceDraft | null {
  try {
    return parseDraft(sessionStorage.getItem(draftStorageKey(scope)));
  } catch {
    return null; // Storage can be blocked (private mode, sandboxed iframes).
  }
}

function writeStoredDraft(scope: string, draft: WorkspaceDraft | null) {
  try {
    if (draft) sessionStorage.setItem(draftStorageKey(scope), JSON.stringify(draft));
    else sessionStorage.removeItem(draftStorageKey(scope));
  } catch {
    // The provider keeps the draft in memory for as long as this tab stays open.
  }
}

/* React: the page registers its verified workspace, and only that scope's draft is readable. */

export interface DraftWorkspace extends Baseline {
  readonly scope: string;
  readonly applyEnabled: boolean;
  /** Pins API calls to the reviewed store. Absent in preview. */
  readonly tenantId?: string | undefined;
  /** The verified live store. Absent in preview. */
  readonly shopDomain?: string | undefined;
  /** Show the save bar on this page. Configuration publishes through its own change plan. */
  readonly saveBar: boolean;
}

interface DraftState {
  readonly workspace: DraftWorkspace | null;
  readonly draft: WorkspaceDraft | null;
}

export interface DraftStore extends DraftState {
  register(workspace: DraftWorkspace): () => void;
  /** Changes the draft of `scope`. Ignored when that workspace is no longer the active one. */
  update(scope: string, change: (draft: WorkspaceDraft | null) => WorkspaceDraft | null): void;
  /** Records a newer baseline, and optionally the draft that now sits on top of it. */
  advance(
    scope: string,
    baseline: Baseline,
    change?: (draft: WorkspaceDraft | null) => WorkspaceDraft | null,
  ): void;
}

const EMPTY: DraftState = { workspace: null, draft: null };
const DraftContext = createContext<DraftStore>({
  ...EMPTY,
  register: () => () => {},
  update: () => {},
  advance: () => {},
});
export const useDraftStore = () => useContext(DraftContext);

export function DraftProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState(EMPTY);
  // The synchronous copy, so two updates in one event build on each other.
  const latest = useRef(EMPTY);
  const memory = useRef(new Map<string, WorkspaceDraft | null>());

  const set = useCallback((next: DraftState) => {
    latest.current = next;
    setState(next);
  }, []);
  const register = useCallback(
    (workspace: DraftWorkspace) => {
      const { scope } = workspace;
      const saved = memory.current;
      set({ workspace, draft: saved.has(scope) ? saved.get(scope)! : readStoredDraft(scope) });
      return () => {
        if (latest.current.workspace?.scope === scope) set(EMPTY);
      };
    },
    [set],
  );
  const advance = useCallback<DraftStore["advance"]>(
    (scope, baseline, change) => {
      const { workspace, draft } = latest.current;
      if (workspace?.scope !== scope) return;
      const next = change ? change(draft) : draft;
      if (next !== draft) {
        memory.current.set(scope, next);
        writeStoredDraft(scope, next);
      }
      const { version, digest, profile } = baseline;
      set({ workspace: { ...workspace, version, digest, profile }, draft: next });
    },
    [set],
  );
  const update = useCallback<DraftStore["update"]>(
    (scope, change) => {
      const { workspace } = latest.current;
      if (workspace) advance(scope, workspace, change);
    },
    [advance],
  );

  const store = useMemo(
    () => ({ ...state, register, update, advance }),
    [state, register, update, advance],
  );
  return <DraftContext.Provider value={store}>{children}</DraftContext.Provider>;
}

/** The profile a page loaded, as the server passes it to client components. */
export interface LoadedBaseline extends Baseline {
  readonly source: "live" | "sample";
  readonly applyEnabled: boolean;
  readonly tenantId?: string | undefined;
  readonly shopDomain?: string | undefined;
}

/**
 * Registers the page's workspace and returns its draft. `ready` is false until the browser has read
 * this scope's storage, so server markup never claims anything about staged edits.
 */
export function useWorkspaceDraft(loaded: LoadedBaseline, saveBar: boolean) {
  const store = useDraftStore();
  const { register } = store;
  const scope = draftScope(loaded);
  const { version, digest, profile, applyEnabled, tenantId } = loaded;
  const shopDomain = loaded.source === "live" ? loaded.shopDomain : undefined;
  // Before paint, so that the menu never shows the organization of the page before over this one.
  useLayoutEffect(() => {
    if (!scope) return;
    return register({
      scope,
      version,
      digest,
      profile,
      applyEnabled,
      tenantId,
      shopDomain,
      saveBar,
    });
  }, [register, scope, version, digest, profile, applyEnabled, tenantId, shopDomain, saveBar]);

  const active = scope !== null && store.workspace?.scope === scope ? store.workspace : null;
  return {
    ready: active !== null,
    draft: active ? store.draft : null,
    /** The registered baseline, which is newer than the page's own right after publishing. */
    baseline: (active ?? loaded) as Baseline,
    update: (change: Parameters<DraftStore["update"]>[1]) => {
      if (scope) store.update(scope, change);
    },
    advance: (baseline: Baseline, change?: Parameters<DraftStore["update"]>[1]) => {
      if (scope) store.advance(scope, baseline, change);
    },
  };
}

const NOTHING_LOADED = {
  source: "live",
  version: 0,
  digest: "",
  profile: {},
  applyEnabled: false,
} as const;

/** Says which store a view without a draft shows, so that the menu names that store's organization. */
export function ShownStore({ tenantId }: { tenantId: string | undefined }) {
  useWorkspaceDraft({ ...NOTHING_LOADED, tenantId }, false);
  return null;
}
