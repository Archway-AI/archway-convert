import {
  scanForSecretsOrPii,
  type ProfileBlock,
  type ProfileExperiment,
  type ProfileSurvey,
} from "@archwayai/convert-config";
import type { DbClient } from "@archwayai/convert-db";
import type { CopurchaseEdge, Ruleset } from "@archwayai/convert-rules-engine";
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
        hits++;
        return { value: await shared.pending, hit: true };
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
}

export interface WorkspaceSnapshot extends Pick<
  WorkspaceRows,
  "experiments" | "surveys" | "promos"
> {
  readonly revision: string;
  readonly blocksBySlot: Readonly<Partial<Record<string, readonly ProfileBlock[]>>>;
  readonly rulesetsByKey: Readonly<Partial<Record<string, Ruleset>>>;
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
        where tenant_id=$1 and enabled) p), '[]') as promos`,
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
  for (const rule of row.rulesets)
    if (safeDefinition(rule)) rulesetsByKey[rule.key] = rule.definition_json;
  return freezeJson({
    revision,
    blocksBySlot,
    rulesetsByKey,
    knownBlockKeys,
    experiments: row.experiments.filter(safeDefinition),
    surveys: row.surveys.filter(safeDefinition),
    promos: row.promos.filter(safeDefinition),
  });
}

/** Call inside the same repeatable-read transaction as all request-specific reads. */
export async function activeWorkspace(
  client: DbClient,
  tenantId: string,
  cache: SnapshotDeps["snapshotCache"],
  telemetry?: SnapshotDeps["telemetry"],
) {
  const startEpoch = cache ? cache.epoch(tenantId) : undefined;
  const {
    rows: [tenant],
  } = await client.query<{ status: string; config_version: number; snapshot_revision: string }>(
    "select status, config_version, snapshot_revision from convert.tenants where tenant_id = $1",
    [tenantId],
  );
  if (tenant?.status !== "active") return null;
  const load = () => loadWorkspace(client, tenantId, tenant.snapshot_revision);
  if (!cache) return load();
  const { value, hit } = await cache.getOrLoad(
    tenantId,
    `${tenant.config_version}:${tenant.snapshot_revision}`,
    load,
    {
      revisionTuple: [BigInt(tenant.config_version), BigInt(tenant.snapshot_revision)],
      epoch: startEpoch!,
    },
  );
  if (value.revision === tenant.snapshot_revision) {
    telemetry?.recordCacheEvent({ cache: "workspace_snapshot", hit });
    return value;
  }
  telemetry?.recordCacheEvent({ cache: "workspace_snapshot", hit: false });
  cache.invalidateTenant(tenantId);
  return load();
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
  const { rows } = await client.query<CopurchaseEdge>(
    `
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
      e.source_product_id asc limit 200`,
    [tenantId, productIds],
  );
  return rows;
}
