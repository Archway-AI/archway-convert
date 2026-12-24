import {
  scanForSecretsOrPii,
  type ProfileBlock,
  type ProfileExperiment,
  type ProfileSurvey,
} from "@archwayai/convert-config";
import {
  isPgError,
  readTenantRevision,
  withTenantTransaction,
  type DbClient,
  type TenantRevisionRow,
} from "@archwayai/convert-db";
import type { CopurchaseEdge, EvaluationResult, Ruleset } from "@archwayai/convert-rules-engine";
import type pg from "pg";
import type { ConvertTelemetry } from "./telemetry.ts";

export interface TenantSnapshotCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  /** Approximate cap on the JSON size of all resolved snapshots; least recently used entries go first. */
  maxBytes?: number;
  nowMs?: () => number;
}

export const DEFAULT_SNAPSHOT_CACHE_MAX_BYTES = 32 * 1024 * 1024;

export interface TenantSnapshotCache<T> {
  /**
   * Single-flight per (tenant, revision key): concurrent callers for one key share one load. Resolving a key
   * evicts that tenant's other (superseded) keys. A number is accepted for a config version alone.
   */
  getOrLoad(
    tenantId: string,
    revisionKey: string | number,
    loader: () => Promise<T>,
    options?: { readonly revisionTuple?: readonly [bigint, bigint]; readonly epoch?: number },
  ): Promise<{ readonly value: T; readonly hit: boolean }>;
  /** Changes whenever `invalidateTenant(tenantId)` or `clear()` runs. */
  epoch(tenantId: string): number;
  invalidateTenant(tenantId: string): number;
  clear(): void;
  /** Called after `invalidateTenant(tenantId)` or, with `null`, after `clear()`. Returns an unsubscribe. */
  onInvalidate(listener: (tenantId: string | null) => void): () => void;
  stats(): {
    readonly size: number;
    readonly bytes: number;
    readonly hits: number;
    readonly misses: number;
    readonly evictions: number;
  };
}

/** Approximate size of a JSON-shaped snapshot: its UTF-8 serialized byte length plus a fixed entry overhead. */
function estimateBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8") + 64;
  } catch {
    return 1024;
  }
}

const compareRevision = (a: readonly [bigint, bigint], b: readonly [bigint, bigint]) =>
  a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] === b[1] ? 0 : a[1] < b[1] ? -1 : 1;

export function createTenantSnapshotCache<T>({
  maxEntries = 500,
  ttlMs = 30_000,
  maxBytes = DEFAULT_SNAPSHOT_CACHE_MAX_BYTES,
  nowMs = Date.now,
}: TenantSnapshotCacheOptions = {}): TenantSnapshotCache<T> {
  if (
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 1 ||
    !Number.isFinite(ttlMs) ||
    ttlMs < 0 ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 1
  )
    throw new RangeError("Invalid snapshot cache limits");
  type Resolved = {
    tenantId: string;
    expires: number;
    value: T;
    bytes: number;
  };
  type Pending = { tenantId: string; seq: number; pending: Promise<T> };
  /** Only admitted, resolved snapshots live here; a starting load never evicts from it. */
  const entries = new Map<string, Resolved>();
  /** Coalesces concurrent loads, bounded separately from `entries`. */
  const inFlight = new Map<string, Pending>();
  const maxInFlight = Math.max(maxEntries, 64);
  const invalidationListeners = new Set<(tenantId: string | null) => void>();
  /** Monotonic load/invalidation counter; a load whose seq is below its tenant's latest is superseded. */
  let seqCounter = 0;
  let clearedAtSeq = 0;
  const tenantLatestSeq = new Map<string, number>();
  /** Bumped by `invalidateTenant` and `clear` so a lookup that began earlier can tell it raced one. */
  let epochCounter = 0;
  let clearedEpoch = 0;
  const tenantEpochs = new Map<string, number>();
  const latestRevision = new Map<string, readonly [bigint, bigint]>();
  const currentEpoch = (tenantId: string) =>
    Math.max(tenantEpochs.get(tenantId) ?? 0, clearedEpoch);
  let hits = 0,
    misses = 0,
    evictions = 0,
    totalBytes = 0;
  const removeEntry = (key: string): boolean => {
    const entry = entries.get(key);
    if (!entry) return false;
    entries.delete(key);
    totalBytes -= entry.bytes;
    return true;
  };
  /** Drops expired entries, then the least recently used ones until the byte and entry caps hold. */
  const sweep = (keep: string) => {
    const now = nowMs();
    for (const [key, entry] of entries) if (entry.expires <= now && removeEntry(key)) evictions++;
    for (const key of entries.keys()) {
      if (totalBytes <= maxBytes && entries.size <= maxEntries) break;
      if (key !== keep && removeEntry(key)) evictions++;
    }
  };
  return {
    async getOrLoad(tenantId, revisionKey, loader, options) {
      const key = `${tenantId}:${revisionKey}`;
      const existing = entries.get(key);
      if (existing) {
        if (existing.expires > nowMs()) {
          hits++;
          // Re-insert to mark most recently used.
          entries.delete(key);
          entries.set(key, existing);
          return { value: existing.value, hit: true };
        }
        removeEntry(key);
        evictions++;
      }
      const shared = inFlight.get(key);
      if (shared) {
        // Counted only once the shared load succeeds: a joined failure (a paused tenant, a timeout) is no hit.
        const value = await shared.pending;
        hits++;
        return { value, hit: true };
      }
      misses++;
      const seq = ++seqCounter;
      tenantLatestSeq.set(tenantId, seq);
      const entry: Pending = {
        tenantId,
        seq,
        pending: Promise.resolve()
          .then(loader)
          .then((value) => Object.freeze(value)),
      };
      const registered = inFlight.size < maxInFlight;
      if (registered) inFlight.set(key, entry);
      try {
        const value = await entry.pending;
        // A newer revision started loading, or the tenant was invalidated, after this load began.
        if (seq < (tenantLatestSeq.get(tenantId) ?? 0) || seq <= clearedAtSeq)
          return { value, hit: false };
        if (options?.epoch !== undefined && options.epoch !== currentEpoch(tenantId))
          return { value, hit: false };
        const newest = latestRevision.get(tenantId);
        const tuple = options?.revisionTuple;
        if (tuple && newest && compareRevision(tuple, newest) < 0) return { value, hit: false };
        const bytes = estimateBytes(value);
        // A snapshot over the cap (or with no TTL) is returned but never retained, and evicts nobody.
        if (bytes > maxBytes || ttlMs === 0) return { value, hit: false };
        removeEntry(key);
        entries.set(key, { tenantId, value, bytes, expires: nowMs() + ttlMs });
        totalBytes += bytes;
        if (tuple) latestRevision.set(tenantId, tuple);
        // Older revisions of this tenant can never be asked for again by a newer request.
        for (const [other, otherEntry] of entries)
          if (other !== key && otherEntry.tenantId === tenantId && removeEntry(other)) evictions++;
        sweep(key);
        return { value, hit: false };
      } finally {
        if (registered && inFlight.get(key) === entry) inFlight.delete(key);
      }
    },
    epoch: currentEpoch,
    invalidateTenant(tenantId) {
      let removed = 0;
      for (const [key, entry] of entries)
        if (entry.tenantId === tenantId && removeEntry(key)) removed++;
      for (const [key, entry] of inFlight) if (entry.tenantId === tenantId) inFlight.delete(key);
      latestRevision.delete(tenantId);
      tenantEpochs.set(tenantId, ++epochCounter);
      // Loads already in flight began before this invalidation and must not repopulate the cache.
      tenantLatestSeq.set(tenantId, ++seqCounter);
      for (const listener of invalidationListeners) listener(tenantId);
      return removed;
    },
    clear() {
      entries.clear();
      inFlight.clear();
      totalBytes = 0;
      tenantLatestSeq.clear();
      latestRevision.clear();
      tenantEpochs.clear();
      clearedEpoch = ++epochCounter;
      clearedAtSeq = ++seqCounter;
      for (const listener of invalidationListeners) listener(null);
    },
    onInvalidate(listener) {
      invalidationListeners.add(listener);
      return () => void invalidationListeners.delete(listener);
    },
    stats: () => ({ size: entries.size, bytes: totalBytes, hits, misses, evictions }),
  };
}

export interface ActiveTenantCache {
  /** True only when this tenant was confirmed active within the TTL. */
  isKnownActive(tenantId: string): boolean;
  /** Token to pass to `markActive`; it changes whenever the tenant (or everything) is invalidated. */
  generation(tenantId: string): string;
  /** Records an active confirmation unless `generation` is stale: an invalidation ran while the status read was in flight. */
  markActive(tenantId: string, generation?: string): void;
  invalidate(tenantId: string): void;
  clear(): void;
}

/**
 * Remembers recently confirmed active tenants so high-volume checkout events skip the status read. Only an active
 * result is cached, so a tenant that deactivates is refused after at most `ttlMs` (or at once after `invalidate`,
 * which also fires when the linked snapshot cache invalidates that tenant).
 */
export function createActiveTenantCache({
  ttlMs = 5_000,
  maxEntries = 5_000,
  nowMs = Date.now,
  snapshotCache,
}: {
  ttlMs?: number;
  maxEntries?: number;
  nowMs?: () => number;
  snapshotCache?: Pick<TenantSnapshotCache<unknown>, "onInvalidate"> | false | undefined;
} = {}): ActiveTenantCache {
  const confirmedUntil = new Map<string, number>();
  const tenantGenerations = new Map<string, number>();
  let clearEpoch = 0;
  const cache: ActiveTenantCache = {
    isKnownActive(tenantId) {
      const until = confirmedUntil.get(tenantId);
      if (until === undefined) return false;
      if (until > nowMs()) return true;
      confirmedUntil.delete(tenantId);
      return false;
    },
    generation: (tenantId) => `${clearEpoch}:${tenantGenerations.get(tenantId) ?? 0}`,
    markActive(tenantId, generation) {
      if (generation !== undefined && generation !== cache.generation(tenantId)) return;
      confirmedUntil.delete(tenantId);
      if (confirmedUntil.size >= maxEntries) {
        confirmedUntil.delete(confirmedUntil.keys().next().value!);
      }
      confirmedUntil.set(tenantId, nowMs() + ttlMs);
    },
    invalidate(tenantId) {
      confirmedUntil.delete(tenantId);
      tenantGenerations.set(tenantId, (tenantGenerations.get(tenantId) ?? 0) + 1);
    },
    clear() {
      confirmedUntil.clear();
      tenantGenerations.clear();
      clearEpoch++;
    },
  };
  if (snapshotCache)
    snapshotCache.onInvalidate((tenantId) =>
      tenantId === null ? cache.clear() : cache.invalidate(tenantId),
    );
  return cache;
}

export interface ExperimentRow {
  readonly experiment_id: string;
  readonly key: string;
  readonly surface: string;
  readonly status: ProfileExperiment["status"];
  readonly variants_json: ProfileExperiment["variants"];
  readonly winner_variant_key: string | null;
}

export interface SurveyDefinition {
  readonly key: string;
  readonly prompt: string;
  readonly question_type: ProfileSurvey["questionType"];
  readonly max_selections: number | null;
  readonly options_json: ReadonlyArray<{ key: string; label: string }>;
  readonly randomize_options: boolean;
  readonly allow_other: boolean;
  readonly other_label: string | null;
  readonly skip_returning_customers: boolean;
  readonly exclude_order_tags: string[];
  readonly target_product_ids: readonly string[];
  readonly target_countries: readonly string[];
}

interface PromoRow {
  readonly key: string;
  readonly kind: "promo_bar" | "promo_overlay";
  readonly enabled: boolean;
  readonly config_json: Record<string, unknown>;
}

interface WorkspaceRows {
  readonly blocks: readonly ProfileBlock[];
  readonly all_block_keys: readonly string[];
  readonly rulesets: readonly { readonly key: string; readonly definition_json: Ruleset }[];
  readonly experiments: readonly ExperimentRow[];
  readonly surveys: readonly SurveyDefinition[];
  readonly promos: readonly PromoRow[];
  readonly quizzes?: readonly { readonly key: string; readonly definition_json: unknown }[];
}

/** How a ruleset reads co-purchase edges: never, only through its fallback action, or from a primary rule. */
export type CopurchaseMode = "none" | "fallback_only" | "rules";

export function copurchaseModeOf(ruleset: Ruleset): CopurchaseMode {
  if (ruleset.rules.some((rule) => rule.action.type === "copurchase")) return "rules";
  return ruleset.fallbackAction?.type === "copurchase" ? "fallback_only" : "none";
}

/**
 * Whether a result evaluated with no co-purchase edges must be redone with live edges. No rule condition reads edges,
 * so the edgeless run matches the same rules up to the first co-purchase rule that executes; edges can change the
 * result only if such a rule matched, or if the copurchase fallback ran because nothing else produced a candidate.
 */
export function needsCopurchaseEdges(ruleset: Ruleset, result: EvaluationResult): boolean {
  if (!ruleset.enabled || copurchaseModeOf(ruleset) === "none") return false;
  const matched = new Set(result.matchedRuleIds);
  const actions = ruleset.rules.filter((rule) => matched.has(rule.id)).map((r) => r.action.type);
  if (actions.includes("copurchase")) return true;
  return (
    result.candidates.length === 0 &&
    ruleset.fallbackAction?.type === "copurchase" &&
    !actions.includes("no_products")
  );
}

export interface WorkspaceSnapshot extends Pick<
  WorkspaceRows,
  "experiments" | "surveys" | "promos"
> {
  readonly revision: string;
  readonly blocksBySlot: Readonly<Partial<Record<string, readonly ProfileBlock[]>>>;
  readonly rulesetsByKey: Readonly<Partial<Record<string, Ruleset>>>;
  readonly rulesetCopurchaseMode: Readonly<Partial<Record<string, CopurchaseMode>>>;
  readonly experimentsByKey: Readonly<Partial<Record<string, ExperimentRow>>>;
  readonly quizzesByKey: Readonly<Partial<Record<string, unknown>>>;
  /** Every configured block key on any surface and slot, enabled or not. A Commerce placement naming one stays bound. */
  readonly knownBlockKeys: Readonly<Record<string, true>>;
}

export interface SnapshotDeps {
  readonly snapshotCache?: TenantSnapshotCache<WorkspaceSnapshot> | false;
  readonly telemetry?: Pick<ConvertTelemetry, "recordCacheEvent" | "recordFailOpen"> | undefined;
}

const defaultCachesByPool = new WeakMap<object, TenantSnapshotCache<WorkspaceSnapshot>>();

export function withSnapshotCache<T extends SnapshotDeps & { readonly pool?: object }>(deps: T) {
  if (deps.snapshotCache !== undefined) {
    return { ...deps, snapshotCache: deps.snapshotCache };
  }
  if (deps.pool && typeof deps.pool === "object") {
    let shared = defaultCachesByPool.get(deps.pool);
    if (!shared) {
      shared = createTenantSnapshotCache<WorkspaceSnapshot>();
      defaultCachesByPool.set(deps.pool, shared);
    }
    return { ...deps, snapshotCache: shared };
  }
  return {
    ...deps,
    snapshotCache: createTenantSnapshotCache<WorkspaceSnapshot>(),
  };
}

function freezeJson<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) freezeJson(item);
    Object.freeze(value);
  }
  return value;
}

function safeDefinition(value: unknown) {
  return scanForSecretsOrPii(value).length === 0;
}

async function loadWorkspace(
  client: DbClient,
  tenantId: string,
  revision: string,
): Promise<WorkspaceSnapshot> {
  const { rows } = await client.query<WorkspaceRows>(
    `
    select
      coalesce((select json_agg(config_json || jsonb_build_object('slot',slot) order by display_order,key)
        from convert.blocks where tenant_id=$1 and enabled
        and surface in ('checkout','thank_you','order_status')), '[]') as blocks,
      coalesce((select json_agg(key) from convert.blocks where tenant_id=$1), '[]') as all_block_keys,
      coalesce((select json_agg(r) from (select key,definition_json from convert.rulesets
        where tenant_id=$1 and enabled) r), '[]') as rulesets,
      coalesce((select json_agg(e) from (select experiment_id,key,surface,status,variants_json,winner_variant_key
        from convert.experiments where tenant_id=$1) e), '[]') as experiments,
      coalesce((select json_agg(q) from (select key,prompt,question_type,max_selections,options_json,randomize_options,
        allow_other,other_label,skip_returning_customers,exclude_order_tags,target_product_ids,target_countries
        from convert.survey_questions where tenant_id=$1 and enabled) q), '[]') as surveys,
      coalesce((select json_agg(p order by p.key) from (select key,kind,enabled,config_json from convert.promo_placements
        where tenant_id=$1 and enabled) p), '[]') as promos,
      coalesce((select json_agg(qz) from (select key,definition_json from convert.quizzes
        where tenant_id=$1 and enabled) qz), '[]') as quizzes`,
    [tenantId],
  );
  const row = rows[0]!;
  const blocksBySlot: Record<string, ProfileBlock[]> = Object.create(null);
  for (const block of row.blocks) {
    if (safeDefinition(block)) (blocksBySlot[block.slot] ??= []).push(block);
  }
  const knownBlockKeys: Record<string, true> = Object.create(null);
  for (const key of row.all_block_keys) knownBlockKeys[key] = true;
  const rulesetsByKey: Record<string, Ruleset> = Object.create(null);
  const rulesetCopurchaseMode: Record<string, CopurchaseMode> = Object.create(null);
  for (const rule of row.rulesets) {
    if (!safeDefinition(rule)) continue;
    rulesetsByKey[rule.key] = rule.definition_json;
    rulesetCopurchaseMode[rule.key] = copurchaseModeOf(rule.definition_json);
  }
  const experiments = row.experiments.filter(safeDefinition);
  const experimentsByKey: Record<string, ExperimentRow> = Object.create(null);
  for (const experiment of experiments) experimentsByKey[experiment.key] = experiment;
  const quizzesByKey: Record<string, unknown> = Object.create(null);
  for (const quiz of row.quizzes ?? []) {
    if (!safeDefinition(quiz)) continue;
    quizzesByKey[quiz.key] = quiz.definition_json;
  }
  return freezeJson({
    revision,
    blocksBySlot,
    rulesetsByKey,
    rulesetCopurchaseMode,
    knownBlockKeys,
    experiments,
    experimentsByKey,
    quizzesByKey,
    surveys: row.surveys.filter(safeDefinition),
    promos: row.promos.filter(safeDefinition),
  });
}

/** PostgreSQL's largest `statement_timeout` (int32 milliseconds). */
const MAX_STATEMENT_TIMEOUT_MS = 2_147_483_647;

/** A miss's own repeatable-read transaction found the tenant no longer active. */
class TenantInactiveError extends Error {}

/** Call inside the same repeatable-read transaction as all request-specific reads. */
export async function activeWorkspace(
  client: DbClient,
  tenantId: string,
  cache: SnapshotDeps["snapshotCache"],
  telemetry?: SnapshotDeps["telemetry"],
  options?: {
    /** Epoch ms by which the caller's transaction must finish; bounds a fallback load after a joined load timed out. */
    readonly deadlineAt?: number | undefined;
  },
) {
  const startEpoch = cache ? cache.epoch(tenantId) : undefined;
  const {
    rows: [tenant],
  } = await client.query<{ status: string; config_version: number; snapshot_revision: string }>(
    "select status, config_version, snapshot_revision from convert.tenants where tenant_id = $1",
    [tenantId],
  );
  if (tenant?.status !== "active") return null;
  let ranLoader = false;
  const load = () => {
    ranLoader = true;
    return loadWorkspace(client, tenantId, tenant.snapshot_revision);
  };
  if (!cache) return load();
  let loaded: { readonly value: WorkspaceSnapshot; readonly hit: boolean };
  try {
    loaded = await cache.getOrLoad(
      tenantId,
      `${tenant.config_version}:${tenant.snapshot_revision}`,
      load,
      {
        revisionTuple: [BigInt(tenant.config_version), BigInt(tenant.snapshot_revision)],
        epoch: startEpoch!,
      },
    );
  } catch (error) {
    // A shared load from an earlier transaction saw the tenant paused; this transaction sees it active.
    if (error instanceof TenantInactiveError) return load();
    // A joined load ran out of its own caller's statement budget, not this transaction's: load on this client, but
    // only within what is left of this transaction's own deadline, which PostgreSQL then enforces on the fallback.
    if (!ranLoader && isPgError(error, "57014")) {
      const deadlineAt = options?.deadlineAt;
      if (deadlineAt !== undefined) {
        const remainingMs = Math.ceil(deadlineAt - Date.now());
        if (remainingMs <= 0) throw error;
        await client.query("select set_config('statement_timeout', $1, true)", [
          String(Math.min(remainingMs, MAX_STATEMENT_TIMEOUT_MS)),
        ]);
      }
      return load();
    }
    throw error;
  }
  const { value, hit } = loaded;
  if (value.revision === tenant.snapshot_revision) {
    telemetry?.recordCacheEvent({ cache: "workspace_snapshot", hit });
    return value;
  }
  telemetry?.recordCacheEvent({ cache: "workspace_snapshot", hit: false });
  cache.invalidateTenant(tenantId);
  return load();
}

/**
 * Shares one in-flight load per key without ever serving a result older than the caller. While a load is active, later
 * callers attach to a single queued `next` load that starts only after the active one settles, so every load a caller
 * receives began after that caller arrived. At most two loads per key exist; the key is dropped once both finish.
 *
 * Each caller passes its remaining budget (undefined: unbounded). A queued load starts with the latest deadline among
 * the callers attached to it, so a short-budget caller never shrinks a longer-budget peer's statement timeout; and a
 * caller whose shared load timed out (`isTimeout`) with less budget than it still has retries once on its own budget.
 */
export interface LinearizableCoalescer<K, V> {
  run(key: K, loader: (budgetMs: number | undefined) => Promise<V>, budgetMs?: number): Promise<V>;
  /** Forgets every key; loads already running still settle for the callers attached to them. */
  clear(): void;
}

export interface LinearizableCoalescerOptions {
  readonly isTimeout?: ((error: unknown) => boolean) | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export function createLinearizableCoalescer<K, V>({
  isTimeout = (error) => isPgError(error, "57014"),
  nowMs = Date.now,
}: LinearizableCoalescerOptions = {}): LinearizableCoalescer<K, V> {
  interface Queued {
    readonly promise: Promise<V>;
    readonly resolve: (value: V) => void;
    readonly reject: (reason: unknown) => void;
    readonly loader: (budgetMs: number | undefined) => Promise<V>;
    /** The latest deadline of the callers attached so far; Infinity when any of them is unbounded. */
    deadline: number;
    /** The deadline the load actually ran with, once it started. */
    ranUntil: number;
  }
  interface State {
    active: Promise<V> | null;
    next: Queued | null;
  }
  const states = new Map<K, State>();
  const deadlineOf = (budgetMs: number | undefined) =>
    budgetMs === undefined ? Infinity : nowMs() + budgetMs;
  const budgetUntil = (deadline: number) =>
    deadline === Infinity ? undefined : Math.max(1, Math.ceil(deadline - nowMs()));
  const start = (
    key: K,
    state: State,
    loader: Queued["loader"],
    budgetMs: number | undefined,
  ): Promise<V> => {
    const active = Promise.resolve().then(() => loader(budgetMs));
    state.active = active;
    const settle = (): void => {
      const queued = state.next;
      state.next = null;
      if (queued) {
        const budget = budgetUntil(queued.deadline);
        queued.ranUntil = deadlineOf(budget);
        start(key, state, queued.loader, budget).then(queued.resolve, queued.reject);
        return;
      }
      state.active = null;
      if (states.get(key) === state) states.delete(key);
    };
    active.then(settle, settle);
    return active;
  };
  return {
    run(key, loader, budgetMs) {
      let state = states.get(key);
      if (!state) {
        state = { active: null, next: null };
        states.set(key, state);
      }
      if (!state.active) return start(key, state, loader, budgetMs);
      const deadline = deadlineOf(budgetMs);
      if (!state.next) {
        let resolve!: (value: V) => void;
        let reject!: (reason: unknown) => void;
        const promise = new Promise<V>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        state.next = { promise, resolve, reject, loader, deadline, ranUntil: -Infinity };
      } else {
        state.next.deadline = Math.max(state.next.deadline, deadline);
      }
      const queued = state.next;
      return queued.promise.catch((error: unknown) => {
        if (!isTimeout(error) || deadline <= queued.ranUntil) throw error;
        const remaining = budgetUntil(deadline);
        if (remaining !== undefined && deadline - nowMs() <= 0) throw error;
        return loader(remaining);
      });
    },
    clear: () => states.clear(),
  };
}

/** Below this remaining budget a read runs alone: a short-deadline caller never shares, or waits behind, a load. */
export const COALESCE_MIN_BUDGET_MS = 50;

const canCoalesce = (statementTimeoutMs: number | undefined) =>
  statementTimeoutMs === undefined || statementTimeoutMs >= COALESCE_MIN_BUDGET_MS;

/** Per-cache coalescers, so `invalidateTenant`/`clear` reset exactly the readers of that cache. */
function perCache<V>(
  registry: WeakMap<TenantSnapshotCache<WorkspaceSnapshot>, LinearizableCoalescer<string, V>>,
  cache: TenantSnapshotCache<WorkspaceSnapshot>,
): LinearizableCoalescer<string, V> {
  let coalescer = registry.get(cache);
  if (!coalescer) {
    const created = createLinearizableCoalescer<string, V>();
    cache.onInvalidate(() => created.clear());
    registry.set(cache, created);
    coalescer = created;
  }
  return coalescer;
}

const revisionProbes = new WeakMap<
  TenantSnapshotCache<WorkspaceSnapshot>,
  LinearizableCoalescer<string, TenantRevisionRow | null>
>();
const edgeReads = new WeakMap<
  TenantSnapshotCache<WorkspaceSnapshot>,
  LinearizableCoalescer<string, LiveEdgesRead>
>();

/**
 * The cached workspace of an active tenant, or null. Checks the tenant's status and revision with one single
 * round-trip probe (coalesced linearizably across concurrent requests) and, on a hit, opens no transaction at all. A
 * miss loads inside one repeatable-read transaction that re-reads the tenant, so a tenant paused between the probe and
 * the load is never cached or served. A paused tenant never touches the cache, so it never counts a hit.
 */
export async function loadActiveWorkspace(
  pool: pg.Pool,
  tenantId: string,
  cache: SnapshotDeps["snapshotCache"],
  telemetry?: SnapshotDeps["telemetry"],
  options: { readonly statementTimeoutMs?: number | undefined } = {},
): Promise<WorkspaceSnapshot | null> {
  const deadlineAt =
    options.statementTimeoutMs === undefined ? undefined : Date.now() + options.statementTimeoutMs;
  return loadActiveWorkspaceOnce(pool, tenantId, cache, telemetry, options, deadlineAt, false);
}

async function loadActiveWorkspaceOnce(
  pool: pg.Pool,
  tenantId: string,
  cache: SnapshotDeps["snapshotCache"],
  telemetry: SnapshotDeps["telemetry"],
  options: { readonly statementTimeoutMs?: number | undefined },
  deadlineAt: number | undefined,
  retried: boolean,
): Promise<WorkspaceSnapshot | null> {
  const { statementTimeoutMs } = options;
  const transactionOptions = {
    readOnly: true,
    isolationLevel: "repeatable read",
    statementTimeoutMs,
  } as const;
  const uncached = () =>
    withTenantTransaction(
      pool,
      tenantId,
      (client) => activeWorkspace(client, tenantId, false, telemetry),
      transactionOptions,
    );
  if (!cache) return uncached();
  const startEpoch = cache.epoch(tenantId);
  const probe = (budgetMs: number | undefined) =>
    readTenantRevision(pool, tenantId, { statementTimeoutMs: budgetMs });
  const tenant = canCoalesce(statementTimeoutMs)
    ? await perCache(revisionProbes, cache).run(tenantId, probe, statementTimeoutMs)
    : await probe(statementTimeoutMs);
  if (tenant?.status !== "active") return null;
  let ranLoader = false;
  const loadFromDb = () => {
    ranLoader = true;
    return withTenantTransaction(
      pool,
      tenantId,
      async (client) => {
        const {
          rows: [current],
        } = await client.query<TenantRevisionRow>(
          "select status, config_version, snapshot_revision from convert.tenants where tenant_id = $1",
          [tenantId],
        );
        if (current?.status !== "active") throw new TenantInactiveError();
        return loadWorkspace(client, tenantId, current.snapshot_revision);
      },
      transactionOptions,
    );
  };
  let loaded: { readonly value: WorkspaceSnapshot; readonly hit: boolean };
  try {
    loaded = await cache.getOrLoad(
      tenantId,
      `${tenant.config_version}:${tenant.snapshot_revision}`,
      loadFromDb,
      {
        revisionTuple: [BigInt(tenant.config_version), BigInt(tenant.snapshot_revision)],
        epoch: startEpoch,
      },
    );
  } catch (error) {
    // Only this call's own transaction speaks for it. A joined load began before this call's probe saw the tenant
    // active (it may have resumed since), and ran on its first caller's statement budget, which may be shorter than
    // this call's: its inactive verdict is stale and its timeout is not this call's.
    const remainingMs = deadlineAt === undefined ? undefined : Math.ceil(deadlineAt - Date.now());
    const retryTimeoutMs = remainingMs === undefined ? undefined : Math.max(1, remainingMs);
    if (error instanceof TenantInactiveError) {
      // Re-probe and load afresh, once.
      if (ranLoader || retried) return null;
      return loadActiveWorkspaceOnce(
        pool,
        tenantId,
        cache,
        telemetry,
        { statementTimeoutMs: retryTimeoutMs },
        deadlineAt,
        true,
      );
    }
    if (ranLoader || !isPgError(error, "57014") || (remainingMs ?? 1) <= 0) throw error;
    // Load on this call's own remaining budget, bypassing the cache: going back through it could attach this call to
    // another short-budget caller's load and inherit that caller's timeout again.
    const workspace = await withTenantTransaction(
      pool,
      tenantId,
      (client) => activeWorkspace(client, tenantId, false, telemetry),
      { readOnly: true, isolationLevel: "repeatable read", statementTimeoutMs: retryTimeoutMs },
    );
    if (workspace) telemetry?.recordCacheEvent({ cache: "workspace_snapshot", hit: false });
    return workspace;
  }
  if (loaded.value.revision === tenant.snapshot_revision) {
    telemetry?.recordCacheEvent({ cache: "workspace_snapshot", hit: loaded.hit });
    return loaded.value;
  }
  telemetry?.recordCacheEvent({ cache: "workspace_snapshot", hit: false });
  cache.invalidateTenant(tenantId);
  return uncached();
}

/** Co-purchase edges and the tenant row read by the same statement, so both come from one snapshot. */
export interface LiveEdgesRead {
  readonly edges: readonly CopurchaseEdge[];
  /** Null when the tenant is gone (or not visible). */
  readonly tenant: TenantRevisionRow | null;
}

/**
 * Whether request data read alongside `tenant` may be combined with `workspace`: the tenant is still active and its
 * configuration is the revision the workspace was built from. False means the caller must fail closed (inactive) or
 * re-read everything in one snapshot with `readConsistently` (a configuration change landed in between).
 */
export function sameRevision(
  workspace: Pick<WorkspaceSnapshot, "revision">,
  tenant: TenantRevisionRow,
): boolean {
  return String(tenant.snapshot_revision) === workspace.revision;
}

/**
 * `liveEdges` in its own read-only transaction, shared linearizably by concurrent requests for the same tenant and
 * cart products. Each caller receives edges read after it arrived, so a newly committed edge is never missed. The
 * tenant's status and revision ride in the same statement (no extra round-trip), so the caller can tell whether the
 * edges belong with the workspace it already evaluated.
 */
export async function readLiveEdgesCoalesced(
  pool: pg.Pool,
  tenantId: string,
  productIds: readonly string[],
  cache: SnapshotDeps["snapshotCache"],
  statementTimeoutMs: number,
): Promise<LiveEdgesRead> {
  const products = [...new Set(productIds)].toSorted();
  const read = async (budgetMs: number | undefined): Promise<LiveEdgesRead> =>
    Object.freeze(
      await withTenantTransaction(
        pool,
        tenantId,
        (client) => queryLiveEdgesWithTenant(client, tenantId, products),
        { readOnly: true, statementTimeoutMs: budgetMs },
      ),
    );
  if (!cache || !canCoalesce(statementTimeoutMs)) return read(statementTimeoutMs);
  return perCache(edgeReads, cache).run(
    `${tenantId}\0${products.join("\0")}`,
    read,
    statementTimeoutMs,
  );
}

/**
 * The workspace and the request's own reads in one repeatable-read snapshot: the fallback when a cheaper read showed
 * that the configuration changed after the workspace was loaded. Null when the tenant is not active.
 */
export async function readConsistently<T>(
  pool: pg.Pool,
  tenantId: string,
  cache: SnapshotDeps["snapshotCache"],
  telemetry: SnapshotDeps["telemetry"],
  statementTimeoutMs: number | undefined,
  read: (client: DbClient, workspace: WorkspaceSnapshot) => Promise<T>,
): Promise<{ readonly workspace: WorkspaceSnapshot; readonly data: T } | null> {
  const deadlineAt = statementTimeoutMs === undefined ? undefined : Date.now() + statementTimeoutMs;
  return withTenantTransaction(
    pool,
    tenantId,
    async (client) => {
      const workspace = await activeWorkspace(client, tenantId, cache, telemetry, { deadlineAt });
      return workspace ? { workspace, data: await read(client, workspace) } : null;
    },
    { readOnly: true, isolationLevel: "repeatable read", statementTimeoutMs },
  );
}

/** Per cart product, so one popular product's edges cannot crowd the others out of the 200-edge result. */
export const MAX_EDGES_PER_SOURCE_PRODUCT = 25;

export async function liveEdges(
  client: DbClient,
  tenantId: string,
  productIds: string[],
  rulesets: readonly Ruleset[],
): Promise<CopurchaseEdge[]> {
  if (
    !productIds.length ||
    !rulesets.some(
      (rs) =>
        rs.fallbackAction?.type === "copurchase" ||
        rs.rules.some((rule) => rule.action.type === "copurchase"),
    )
  )
    return [];
  return queryLiveEdges(client, tenantId, productIds);
}

const EDGE_COLUMNS = `e."sourceProductId", e."targetProductId", e."targetVariantId", e."cooccurrenceCount",
      e.support, e.confidence, e.lift`;
const EDGE_ORDER = `e.confidence desc, e."cooccurrenceCount" desc, e."targetVariantId" asc,
      e."sourceProductId" asc`;

/** The top edges of the given source products ($2), for tenant $1. */
const EDGES_SQL = `
    select e.source_product_id as "sourceProductId", e.target_product_id as "targetProductId",
      e.target_variant_id as "targetVariantId", e.cooccurrence_count as "cooccurrenceCount",
      case when coalesce(tc.order_count, 0) > 0
           then least(1::float8, e.cooccurrence_count::float8 / tc.order_count::float8)
           else e.support end as support,
      e.confidence, e.lift
    from (
      select e.*, row_number() over (
        partition by e.source_product_id
        order by e.confidence desc, e.cooccurrence_count desc, e.target_variant_id asc) as rn
      from convert.copurchase_edges e
      where e.tenant_id = $1 and e.source_product_id = any($2::text[])
    ) e
    left join convert.tenant_order_counters tc on tc.tenant_id = e.tenant_id
    where e.rn <= ${MAX_EDGES_PER_SOURCE_PRODUCT}
    order by e.confidence desc, e.cooccurrence_count desc, e.target_variant_id asc,
      e.source_product_id asc limit 200`;

async function queryLiveEdges(
  client: DbClient,
  tenantId: string,
  productIds: readonly string[],
): Promise<CopurchaseEdge[]> {
  const { rows } = await client.query<CopurchaseEdge>(EDGES_SQL, [tenantId, [...productIds]]);
  return rows;
}

/** One statement: the tenant row, left-joined to its edges, so both share one snapshot at no extra round-trip. */
async function queryLiveEdgesWithTenant(
  client: DbClient,
  tenantId: string,
  productIds: readonly string[],
): Promise<LiveEdgesRead> {
  const { rows } = await client.query<
    TenantRevisionRow & { [K in keyof CopurchaseEdge]: CopurchaseEdge[K] | null }
  >(
    `select t.status, t.config_version, t.snapshot_revision, ${EDGE_COLUMNS}
     from convert.tenants t
     left join lateral (${EDGES_SQL}) e on true
     where t.tenant_id = $1
     order by ${EDGE_ORDER}`,
    [tenantId, [...productIds]],
  );
  const first = rows[0];
  const tenant: TenantRevisionRow | null = first
    ? Object.freeze({
        status: first.status,
        config_version: first.config_version,
        snapshot_revision: first.snapshot_revision,
      })
    : null;
  const edges = rows.flatMap((row): CopurchaseEdge[] =>
    row.sourceProductId === null
      ? []
      : [
          Object.freeze({
            sourceProductId: row.sourceProductId,
            targetProductId: row.targetProductId!,
            targetVariantId: row.targetVariantId!,
            cooccurrenceCount: row.cooccurrenceCount!,
            support: row.support!,
            confidence: row.confidence!,
            lift: row.lift!,
          }),
        ],
  );
  return { edges: Object.freeze(edges), tenant };
}
