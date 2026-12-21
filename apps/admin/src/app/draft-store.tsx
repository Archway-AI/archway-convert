"use client";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { entries, hasPromoList, isObject, str, type Json } from "./config/promo-builder";
import { draftScope } from "./draft-scope";

/* Draft model: pure functions over field-level promo patches. */

export interface StagedPromoEdit {
  readonly mode: "create" | "edit";
  readonly key: string;
  /** The full edited placement, including every setting the form does not show. */
  readonly entry: Json;
  /** The placement when editing started, or null for a new one. */
  readonly baseEntry: Json | null;
  readonly changedFields: Json;
  readonly removedFields: readonly string[];
}

export interface PromoDraft {
  readonly baseVersion: number;
  readonly baseDigest: string;
  readonly promos: Readonly<Record<string, StagedPromoEdit>>;
}

export interface Baseline {
  readonly version: number;
  readonly digest: string;
  readonly profile: Json;
}

/** The conflict field for a promo that was added, removed or replaced as a whole. */
export const WHOLE_PROMO = "*";

export interface FieldConflict {
  readonly key: string;
  readonly field: string;
  readonly baseValue: unknown;
  readonly liveValue: unknown;
  readonly draftValue: unknown;
}

export type ConflictChoice = "draft" | "live";
export const conflictId = ({ key, field }: Pick<FieldConflict, "key" | "field">) =>
  `${key}:${field}`;

export type Reconciliation =
  | { readonly status: "reapplicable"; readonly draft: PromoDraft }
  | { readonly status: "conflict"; readonly conflicts: readonly FieldConflict[] };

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

/** Own properties only: promo keys such as `constructor` are valid. */
const own = (record: Json, key: string): unknown =>
  Object.hasOwn(record, key) ? record[key] : undefined;

export const promosOf = (profile: Json): readonly Json[] =>
  entries(profile, "promoPlacements").filter(isObject);
export const findPromo = (profile: Json, key: string): Json | undefined =>
  promosOf(profile).find((promo) => promo["key"] === key);

export const stagedEdits = (draft: PromoDraft | null): readonly StagedPromoEdit[] =>
  draft ? Object.values(draft.promos) : [];
export const stagedEdit = (draft: PromoDraft | null, key: string): StagedPromoEdit | undefined =>
  stagedEdits(draft).find((edit) => edit.key === key);

export function createEdit(entry: Json, baseEntry: Json | null): StagedPromoEdit {
  const base = baseEntry ?? {};
  const changed = Object.entries(entry).filter(
    ([field, value]) => value !== undefined && !sameJson(value, own(base, field)),
  );
  return {
    mode: baseEntry ? "edit" : "create",
    key: str(entry["key"]),
    entry,
    baseEntry,
    changedFields: Object.fromEntries(changed),
    removedFields: Object.keys(base).filter(
      (field) => base[field] !== undefined && own(entry, field) === undefined,
    ),
  };
}

const isNoop = (edit: StagedPromoEdit) =>
  edit.baseEntry !== null && !Object.keys(edit.changedFields).length && !edit.removedFields.length;

const withEdits = (
  { version, digest }: Pick<Baseline, "version" | "digest">,
  edits: readonly StagedPromoEdit[],
): PromoDraft => ({
  baseVersion: version,
  baseDigest: digest,
  promos: Object.fromEntries(edits.map((edit) => [edit.key, edit])),
});

/**
 * Adds an edit made against `base`, or drops the promo when nothing differs. A draft keeps its
 * oldest base, so publishing always checks each edit against changes made since.
 */
export function stageEdit(
  draft: PromoDraft | null,
  base: Pick<Baseline, "version" | "digest">,
  edit: StagedPromoEdit,
): PromoDraft | null {
  const others = stagedEdits(draft).filter(({ key }) => key !== edit.key);
  const edits = isNoop(edit) ? others : [...others, edit];
  if (!edits.length) return null;
  const from =
    draft && draft.baseVersion <= base.version
      ? { version: draft.baseVersion, digest: draft.baseDigest }
      : base;
  return withEdits(from, edits);
}

export function unstageEdit(draft: PromoDraft | null, key: string): PromoDraft | null {
  const edits = stagedEdits(draft).filter((edit) => edit.key !== key);
  return draft && edits.length
    ? withEdits({ version: draft.baseVersion, digest: draft.baseDigest }, edits)
    : null;
}

/** One edit on top of the current promo. Only touched fields change on a promo that still exists. */
function patch(edit: StagedPromoEdit, current: Json | undefined): Json {
  if (!current || !edit.baseEntry || current["kind"] !== edit.baseEntry["kind"]) return edit.entry;
  return Object.fromEntries(
    Object.entries({ ...current, ...edit.changedFields }).filter(
      ([field]) => !edit.removedFields.includes(field),
    ),
  );
}

/** The candidate profile: staged promos on top of any baseline, with every other domain untouched. */
export function applyStagedPromos(profile: Json, draft: PromoDraft | null): Json {
  const edits = stagedEdits(draft);
  if (!edits.length || !hasPromoList(profile)) return profile;
  const current = entries(profile, "promoPlacements");
  const known = new Set(promosOf(profile).map((promo) => promo["key"]));
  return {
    ...profile,
    promoPlacements: [
      ...current.map((promo) => {
        const edit = isObject(promo) && stagedEdit(draft, str(promo["key"]));
        return edit ? patch(edit, promo) : promo;
      }),
      ...edits.filter(({ key }) => !known.has(key)).map(({ entry }) => entry),
    ],
  };
}

/** One loaded edit taken back out. Settings the edit did not touch keep their current values. */
function unpatch({ baseEntry, changedFields, removedFields }: StagedPromoEdit, current: Json) {
  if (!baseEntry) return null;
  if (current["kind"] !== baseEntry["kind"]) return baseEntry;
  const touched = new Set([...Object.keys(changedFields), ...removedFields]);
  const reverted = Object.fromEntries([
    ...Object.entries(current).filter(([field]) => !touched.has(field)),
    ...Object.entries(baseEntry).filter(([field]) => touched.has(field)),
  ]);
  return sameJson(reverted, baseEntry) ? baseEntry : reverted;
}

/**
 * Undoes `applyStagedPromos(before, draft)` on a profile that was edited since. `draft` must be based
 * on `before`. Every other domain, promo and setting is left as it is now.
 */
export function revertStagedPromos(profile: Json, draft: PromoDraft, before: Json): Json {
  if (!hasPromoList(profile)) return profile;
  const { promoPlacements: _promos, ...rest } = profile;
  const promoPlacements = entries(profile, "promoPlacements").flatMap((promo) => {
    const edit = isObject(promo) ? stagedEdit(draft, str(promo["key"])) : undefined;
    if (!edit) return [promo];
    const reverted = unpatch(edit, promo as Json);
    return reverted ? [reverted] : [];
  });
  return promoPlacements.length || before["promoPlacements"] !== undefined
    ? { ...profile, promoPlacements }
    : rest;
}

/** Fields whose meaning depends on another one: an amount in cents depends on its currency. */
const dependsOn: Readonly<Record<string, string>> = { freeShippingThresholdCents: "currencyCode" };

function rebaseEdit(
  edit: StagedPromoEdit,
  fresh: Json | undefined,
  choices: Readonly<Record<string, ConflictChoice>>,
): { readonly conflicts: readonly FieldConflict[]; readonly edit: StagedPromoEdit | null } {
  const { key, entry, baseEntry: base } = edit;
  const choiceFor = (field: string) => own(choices, conflictId({ key, field }));

  const intact = base ? fresh?.["kind"] === base["kind"] : fresh === undefined;
  if (!intact) {
    if (fresh && sameJson(fresh, entry)) return { conflicts: [], edit: null };
    const choice = choiceFor(WHOLE_PROMO);
    if (choice === "live") return { conflicts: [], edit: null };
    const rebased = createEdit(entry, fresh ?? null);
    if (choice === "draft") return { conflicts: [], edit: rebased };
    const conflict = {
      key,
      field: WHOLE_PROMO,
      baseValue: base,
      liveValue: fresh ?? null,
      draftValue: entry,
    };
    return { conflicts: [conflict], edit: rebased };
  }
  if (!base || !fresh) return { conflicts: [], edit };

  const conflicts: FieldConflict[] = [];
  const keepLive = new Set<string>();
  for (const field of [...Object.keys(edit.changedFields), ...edit.removedFields]) {
    const [baseValue, liveValue, draftValue] = [base, fresh, entry].map((from) => own(from, field));
    const linked = dependsOn[field];
    const moved =
      !sameJson(baseValue, liveValue) ||
      (linked !== undefined &&
        !Object.hasOwn(edit.changedFields, linked) &&
        !sameJson(own(base, linked), own(fresh, linked)));
    const agreed = sameJson(liveValue, draftValue) && !sameJson(baseValue, liveValue);
    if (!moved || agreed) continue;
    const choice = choiceFor(field);
    if (choice === "live") keepLive.add(field);
    else if (choice !== "draft") conflicts.push({ key, field, baseValue, liveValue, draftValue });
  }
  const kept: StagedPromoEdit = {
    ...edit,
    changedFields: Object.fromEntries(
      Object.entries(edit.changedFields).filter(([field]) => !keepLive.has(field)),
    ),
    removedFields: edit.removedFields.filter((field) => !keepLive.has(field)),
  };
  const rebased = createEdit(patch(kept, fresh), fresh);
  return { conflicts, edit: isNoop(rebased) ? null : rebased };
}

/**
 * Moves a draft onto a newer baseline. Untouched fields take their live values; a field changed on
 * both sides is reported until `choices` settles it, so no edit is ever dropped silently.
 */
export function reconcileDraftWithBaseline(
  draft: PromoDraft,
  freshBaseline: Baseline,
  choices: Readonly<Record<string, ConflictChoice>> = {},
): Reconciliation {
  const results = stagedEdits(draft).map((edit) =>
    rebaseEdit(edit, findPromo(freshBaseline.profile, edit.key), choices),
  );
  const conflicts = results.flatMap((result) => result.conflicts);
  if (conflicts.length) return { status: "conflict", conflicts };
  const edits = results.flatMap(({ edit }) => (edit ? [edit] : []));
  return { status: "reapplicable", draft: withEdits(freshBaseline, edits) };
}

/** The draft left after `profile` was published: edits it already contains are done. */
export function withoutPublished(draft: PromoDraft | null, profile: Json): PromoDraft | null {
  return stagedEdits(draft).reduce<PromoDraft | null>((rest, edit) => {
    const live = findPromo(profile, edit.key);
    const done =
      live !== undefined &&
      Object.entries(edit.changedFields).every(([field, value]) =>
        sameJson(value, own(live, field)),
      ) &&
      edit.removedFields.every((field) => own(live, field) === undefined);
    return done ? unstageEdit(rest, edit.key) : rest;
  }, draft);
}

/* Storage: one sessionStorage entry per workspace scope. */

const TRIGGERS = new Set<unknown>(["exit_intent", "scroll_percent", "dwell_seconds", "cart_value"]);
const isText = (value: unknown) => typeof value === "string" && value !== "";
const isNumber = (value: unknown) => typeof value === "number" && Number.isFinite(value);
const isTextList = (value: unknown) => Array.isArray(value) && value.every(isText);
const optional = (value: unknown, check: (value: unknown) => boolean) =>
  value === undefined || check(value);

const isCountdown = (value: unknown) =>
  isObject(value) &&
  (value["mode"] === "fixed"
    ? typeof value["endsAtIso"] === "string"
    : value["mode"] === "evergreen" &&
      isNumber(value["durationSeconds"]) &&
      (value["durationSeconds"] as number) > 0);

/** The structure the promo pages read without checking. The server still validates every plan. */
const isPromo = (value: unknown, key: string): value is Json => {
  if (!isObject(value) || value["key"] !== key || typeof value["enabled"] !== "boolean")
    return false;
  const { kind, messages, triggers, targeting, leadCapture } = value;
  if (
    !optional(
      targeting,
      (rules) =>
        isObject(rules) && Object.values(rules).every((rule) => isObject(rule) || isTextList(rule)),
    )
  )
    return false;
  if (kind === "promo_bar")
    return (
      isTextList(messages) &&
      (messages as unknown[]).length > 0 &&
      optional(value["countdown"], isCountdown) &&
      optional(value["completedMessage"], isText) &&
      optional(value["freeShippingThresholdCents"], isNumber) &&
      optional(value["currencyCode"], (code) => /^[A-Z]{3}$/.test(String(code)))
    );
  return (
    kind === "promo_overlay" &&
    isText(value["heading"]) &&
    Array.isArray(triggers) &&
    triggers.length > 0 &&
    triggers.every((trigger) => isObject(trigger) && TRIGGERS.has(trigger["type"])) &&
    optional(leadCapture, (capture) => isObject(capture) && isTextList(capture["channels"]))
  );
};

/** Reads a stored draft, or null when its shape is not exactly what this version writes. */
export function parseDraft(text: string | null): PromoDraft | null {
  if (!text) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(value) || !isObject(value["promos"])) return null;
  const { baseVersion, baseDigest, promos } = value;
  if (typeof baseVersion !== "number" || !Number.isSafeInteger(baseVersion) || baseVersion < 0)
    return null;
  if (typeof baseDigest !== "string" || !/^[a-f0-9]{64}$/.test(baseDigest)) return null;
  const edits: StagedPromoEdit[] = [];
  for (const [key, edit] of Object.entries(promos as Json)) {
    if (!isObject(edit) || edit["key"] !== key || !isPromo(edit["entry"], key)) return null;
    const base = edit["baseEntry"];
    if (edit["mode"] === "create" ? base !== null : edit["mode"] !== "edit" || !isPromo(base, key))
      return null;
    // Derived again rather than trusted, so the patch always matches the two entries.
    edits.push(createEdit(edit["entry"], base as Json | null));
  }
  return edits.length ? withEdits({ version: baseVersion, digest: baseDigest }, edits) : null;
}

export function readStoredDraft(scope: string): PromoDraft | null {
  try {
    return parseDraft(sessionStorage.getItem(draftStorageKey(scope)));
  } catch {
    return null; // Storage can be blocked (private mode, sandboxed iframes).
  }
}

function writeStoredDraft(scope: string, draft: PromoDraft | null) {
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
  readonly draft: PromoDraft | null;
}

export interface DraftStore extends DraftState {
  register(workspace: DraftWorkspace): () => void;
  /** Changes the draft of `scope`. Ignored when that workspace is no longer the active one. */
  update(scope: string, change: (draft: PromoDraft | null) => PromoDraft | null): void;
  /** Records a newer baseline, and optionally the draft that now sits on top of it. */
  advance(
    scope: string,
    baseline: Baseline,
    change?: (draft: PromoDraft | null) => PromoDraft | null,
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
  const memory = useRef(new Map<string, PromoDraft | null>());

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
  useEffect(() => {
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
