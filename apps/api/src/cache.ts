import {
  scanForSecretsOrPii,
  type ProfileBlock,
  type ProfileExperiment,
  type ProfileSurvey,
} from "@archwayai/convert-config";
import type { DbClient } from "@archwayai/convert-db";
import type { CopurchaseEdge, Ruleset } from "@archwayai/convert-rules-engine";

export interface TenantSnapshotCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  nowMs?: () => number;
}

export interface TenantSnapshotCache<T> {
  getOrLoad(
    tenantId: string,
    configVersion: number,
    loader: () => Promise<T>,
  ): Promise<{ readonly value: T; readonly hit: boolean }>;
  invalidateTenant(tenantId: string): number;
  clear(): void;
  stats(): {
    readonly size: number;
    readonly hits: number;
    readonly misses: number;
    readonly evictions: number;
  };
}

export function createTenantSnapshotCache<T>({
  maxEntries = 500,
  ttlMs = 30_000,
  nowMs = Date.now,
}: TenantSnapshotCacheOptions = {}): TenantSnapshotCache<T> {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || !Number.isFinite(ttlMs) || ttlMs < 0)
    throw new RangeError("Invalid snapshot cache limits");
  type Entry = { tenantId: string } & ({ pending: Promise<T> } | { expires: number; value: T });
  const entries = new Map<string, Entry>();
  let hits = 0,
    misses = 0,
    evictions = 0;
  return {
    async getOrLoad(tenantId, configVersion, loader) {
      const key = `${tenantId}:${configVersion}`;
      const existing = entries.get(key);
      if (existing) {
        entries.delete(key);
        if ("pending" in existing || existing.expires > nowMs()) {
          hits++;
          entries.set(key, existing);
          return {
            value: "pending" in existing ? await existing.pending : existing.value,
            hit: true,
          };
        }
        evictions++;
      }
      misses++;
      // Reserve a slot before invoking the loader. Invalidating a pending entry
      // detaches its waiters without letting completion put it back in the LRU.
      const entry = {
        tenantId,
        pending: Promise.resolve()
          .then(loader)
          .then((value) => Object.freeze(value)),
      };
      if (entries.size === maxEntries) {
        entries.delete(entries.keys().next().value!);
        evictions++;
      }
      entries.set(key, entry);
      try {
        const value = await entry.pending;
        // Retain only the frozen value, never a promise carrying request context.
        if (entries.get(key) === entry)
          entries.set(key, { tenantId, value, expires: nowMs() + ttlMs });
        return { value, hit: false };
      } catch (error) {
        if (entries.get(key) === entry) entries.delete(key);
        throw error;
      }
    },
    invalidateTenant(tenantId) {
      let removed = 0;
      for (const [key, entry] of entries)
        if (entry.tenantId === tenantId) {
          entries.delete(key);
          removed++;
        }
      return removed;
    },
    clear() {
      entries.clear();
    },
    stats: () => ({ size: entries.size, hits, misses, evictions }),
  };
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
}

export interface SnapshotDeps {
  readonly snapshotCache?: TenantSnapshotCache<WorkspaceSnapshot> | false;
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

// Only database JSON enters this tree. Freeze nested arrays and definitions too.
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

// All routes share one shape. Never restrict the loader by the first caller's
// slot, cart, order, subject, country, or placement kind.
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
  // Null prototypes keep arbitrary merchant keys separate from built-in properties.
  const blocksBySlot: Record<string, ProfileBlock[]> = Object.create(null);
  for (const block of row.blocks) {
    if (safeDefinition(block)) (blocksBySlot[block.slot] ??= []).push(block);
  }
  const rulesetsByKey: Record<string, Ruleset> = Object.create(null);
  for (const rule of row.rulesets)
    if (safeDefinition(rule)) rulesetsByKey[rule.key] = rule.definition_json;
  return freezeJson({
    revision,
    blocksBySlot,
    rulesetsByKey,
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
) {
  const {
    rows: [tenant],
  } = await client.query<{ status: string; config_version: number; snapshot_revision: string }>(
    "select status, config_version, snapshot_revision from convert.tenants where tenant_id = $1",
    [tenantId],
  );
  if (tenant?.status !== "active") return null;
  const load = () => loadWorkspace(client, tenantId, tenant.snapshot_revision);
  if (!cache) return load();
  const { value } = await cache.getOrLoad(tenantId, tenant.config_version, load);
  if (value.revision === tenant.snapshot_revision) return value;
  // A direct SQL edit can bypass profile versioning. Reload from this
  // transaction's own snapshot, even if a newer writer races this request.
  cache.invalidateTenant(tenantId);
  return load();
}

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
    select source_product_id as "sourceProductId", target_product_id as "targetProductId",
      target_variant_id as "targetVariantId", cooccurrence_count as "cooccurrenceCount", support,confidence,lift
    from convert.copurchase_edges where tenant_id=$1 and source_product_id=any($2::text[])
    order by confidence desc,cooccurrence_count desc,target_variant_id asc limit 200`,
    [tenantId, productIds],
  );
  return rows;
}
