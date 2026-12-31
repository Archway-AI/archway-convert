import { createHash } from "node:crypto";
import type pg from "pg";

export type DbClient = pg.PoolClient;

export const CONVERT_APP_ROLE = "convert_app" as const;
/** The only role that may map a shop domain to a tenant id across tenants. */
export const CONVERT_SHOP_LOOKUP_ROLE = "convert_shop_lookup" as const;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

export function assertValidTenantId(tenantId: string): string {
  if (!isValidUuid(tenantId)) {
    throw new Error(`Invalid tenant id: expected canonical UUID`);
  }
  return tenantId.toLowerCase();
}

export interface TenantTransactionOptions {
  /**
   * When true (default), switches the transaction to `convert_app` (`NOSUPERUSER NOBYPASSRLS`)
   * so PostgreSQL FORCE ROW LEVEL SECURITY is enforced even when the pool connects as a superuser
   * in local or CI test environments. When false, verifies the active DB user lacks SUPERUSER
   * and BYPASSRLS before executing any query.
   */
  readonly switchRole?: boolean | undefined;
  readonly isolationLevel?: "read committed" | "repeatable read" | undefined;
  readonly readOnly?: boolean | undefined;
  /** Optional transaction-local PostgreSQL `statement_timeout` (ms), applied with tenant config in one round-trip. */
  readonly statementTimeoutMs?: number | undefined;
  /** Optional transaction-local PostgreSQL `lock_timeout` (ms): how long a statement waits for a row or advisory lock. */
  readonly lockTimeoutMs?: number | undefined;
  readonly beforeCommit?: (() => void | Promise<void>) | undefined;
}

function positiveIntegerMs(name: string, value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > 2_147_483_647
  ) {
    throw new RangeError(`${name} must be an integer from 1 to 2147483647`);
  }
  return value;
}

const verifiedNonSuperuserClients = new WeakSet<pg.PoolClient>();

/** For `switchRole: false`: refuses a SUPERUSER or BYPASSRLS session, which RLS would not bind. Cached per client. */
async function assertUnprivilegedClient(client: pg.PoolClient): Promise<void> {
  if (verifiedNonSuperuserClients.has(client)) return;
  const roleCheck = await client.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
    "select rolsuper, rolbypassrls from pg_roles where rolname = current_user",
  );
  const role = roleCheck.rows[0];
  if (!role || role.rolsuper || role.rolbypassrls) {
    throw new Error("Refusing switchRole=false on a SUPERUSER or BYPASSRLS database connection");
  }
  verifiedNonSuperuserClients.add(client);
}

/**
 * Executes `fn` inside a single transaction scoped to `tenantId` using transaction-local
 * `SET LOCAL` settings so tenant state can never leak across pooled connections.
 */
export async function withTenantTransaction<T>(
  pool: pg.Pool,
  tenantId: string,
  fn: (client: DbClient) => Promise<T>,
  options: TenantTransactionOptions = {},
): Promise<T> {
  const normalizedTenantId = assertValidTenantId(tenantId);
  const switchRole = options.switchRole ?? true;
  const isolation =
    options.isolationLevel === "repeatable read" ? "isolation level repeatable read" : "";
  const accessMode = options.readOnly ? "read only" : "";
  const beginSql = ["begin", isolation, accessMode].filter(Boolean).join(" ");
  const statementTimeoutMs = positiveIntegerMs("statementTimeoutMs", options.statementTimeoutMs);
  const lockTimeoutMs = positiveIntegerMs("lockTimeoutMs", options.lockTimeoutMs);
  // Only a canonical UUID (hex and hyphens) and validated integers are ever interpolated into the preamble.
  // Dual-write both legacy `app.current_tenant_id` and canonical `app.workspace_id` identically
  // with `is_local = true` for zero-downtime rolling upgrades.
  const settings = [
    `set_config('app.current_tenant_id', '${normalizedTenantId}', true)`,
    `set_config('app.workspace_id', '${normalizedTenantId}', true)`,
  ];
  if (statementTimeoutMs !== undefined) {
    settings.push(`set_config('statement_timeout', '${statementTimeoutMs}', true)`);
  }
  if (lockTimeoutMs !== undefined) {
    settings.push(`set_config('lock_timeout', '${lockTimeoutMs}', true)`);
  }
  const settingsSql = `select ${settings.join(", ")}`;

  const client = await pool.connect();
  let destroyClient = false;
  try {
    if (switchRole) {
      // BEGIN, role switch, and tenant/timeout settings in one Simple Query round-trip.
      await client.query(`${beginSql}; set local role ${CONVERT_APP_ROLE}; ${settingsSql}`);
    } else {
      await client.query(beginSql);
      await assertUnprivilegedClient(client);
      await client.query(settingsSql);
    }
    const result = await fn(client);
    await options.beforeCommit?.();
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => {
      destroyClient = true;
    });
    throw error;
  } finally {
    client.release(destroyClient);
  }
}

export interface TenantRevisionRow {
  readonly status: string;
  readonly config_version: number;
  readonly snapshot_revision: string;
}

const TENANT_REVISION_COLUMNS = "status, config_version, snapshot_revision";

/**
 * Reads a tenant's status and revision tuple under FORCE RLS in ONE round-trip: BEGIN READ ONLY, the role switch,
 * the tenant (and optional timeout) settings, the read, and COMMIT travel as a single Simple Query. Returns null
 * for a tenant this scope cannot see.
 */
export async function readTenantRevision(
  pool: pg.Pool,
  tenantId: string,
  options: {
    readonly switchRole?: boolean | undefined;
    readonly statementTimeoutMs?: number | undefined;
  } = {},
): Promise<TenantRevisionRow | null> {
  const normalizedTenantId = assertValidTenantId(tenantId);
  const statementTimeoutMs = positiveIntegerMs("statementTimeoutMs", options.statementTimeoutMs);
  if (!(options.switchRole ?? true)) {
    return withTenantTransaction(
      pool,
      normalizedTenantId,
      async (client) =>
        (
          await client.query<TenantRevisionRow>(
            `select ${TENANT_REVISION_COLUMNS} from convert.tenants where workspace_id = $1`,
            [normalizedTenantId],
          )
        ).rows[0] ?? null,
      { switchRole: false, readOnly: true, statementTimeoutMs },
    );
  }
  // Only a canonical UUID (hex and hyphens) and a validated integer are ever interpolated, exactly as in the preamble.
  // Dual-write both legacy `app.current_tenant_id` and canonical `app.workspace_id` identically.
  const settings = [
    `set_config('app.current_tenant_id', '${normalizedTenantId}', true)`,
    `set_config('app.workspace_id', '${normalizedTenantId}', true)`,
  ];
  if (statementTimeoutMs !== undefined) {
    settings.push(`set_config('statement_timeout', '${statementTimeoutMs}', true)`);
  }
  const client = await pool.connect();
  let destroyClient = false;
  try {
    const results = (await client.query(
      `begin read only; set local role ${CONVERT_APP_ROLE}; select ${settings.join(", ")}; ` +
        `select ${TENANT_REVISION_COLUMNS} from convert.tenants where workspace_id = '${normalizedTenantId}'; commit`,
    )) as unknown as pg.QueryResult<TenantRevisionRow>[] | pg.QueryResult<TenantRevisionRow>;
    if (!Array.isArray(results)) throw new Error("Expected a multi-statement result");
    return results[3]?.rows[0] ?? null;
  } catch (error) {
    await client.query("rollback").catch(() => {
      destroyClient = true;
    });
    throw error;
  } finally {
    client.release(destroyClient);
  }
}

/**
 * The one active Shopify tenant whose active Shopify connection is `shopDomain` (case-insensitive), as a lowercase
 * UUID, or null for an empty domain, no match, or a shop claimed by two or more active tenants. Runs as
 * `convert_shop_lookup` in a read-only transaction with no tenant scope, so the narrow
 * `convert.resolve_active_shopify_tenant` SECURITY DEFINER function is the only thing that can see across tenants.
 * Callers must already have verified the shop.
 */
export async function resolveActiveShopifyTenant(
  pool: pg.Pool,
  shopDomain: string,
  options: Pick<TenantTransactionOptions, "switchRole" | "statementTimeoutMs"> = {},
): Promise<string | null> {
  const statementTimeoutMs =
    positiveIntegerMs("statementTimeoutMs", options.statementTimeoutMs) ?? 1000;
  const domain = shopDomain.trim();
  if (domain === "") return null;
  // Only a validated integer is ever interpolated.
  const timeoutSql = `select set_config('statement_timeout', '${statementTimeoutMs}', true)`;
  const beginSql = "begin isolation level repeatable read read only";

  const client = await pool.connect();
  let destroyClient = false;
  try {
    // Validate ASCII characters before lowercasing so non-ASCII case folds (e.g. Kelvin sign) never slip through.
    if (
      (options.switchRole ?? true) &&
      /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.myshopify\.com$/.test(domain)
    ) {
      const canonical = domain.toLowerCase();
      // Canonical *.myshopify.com domains contain only [a-z0-9-.], safe for a single Simple Query round-trip.
      const results = (await client.query(
        `${beginSql}; set local role ${CONVERT_SHOP_LOOKUP_ROLE}; ${timeoutSql}; ` +
          `select convert.resolve_active_shopify_tenant('${canonical}') as tenant_id; commit`,
      )) as unknown as
        | pg.QueryResult<{ tenant_id: string | null }>[]
        | pg.QueryResult<{ tenant_id: string | null }>;
      if (!Array.isArray(results)) throw new Error("Expected a multi-statement result");
      const lookup = results.find((res) => res.fields?.some((field) => field.name === "tenant_id"));
      if (!lookup) throw new Error("Missing tenant_id result in single-RTT shop lookup");
      const tenantId = lookup.rows[0]?.tenant_id;
      return tenantId ? tenantId.toLowerCase() : null;
    }
    if (options.switchRole ?? true) {
      await client.query(`${beginSql}; set local role ${CONVERT_SHOP_LOOKUP_ROLE}; ${timeoutSql}`);
    } else {
      await client.query(beginSql);
      await assertUnprivilegedClient(client);
      await client.query(timeoutSql);
    }
    const res = await client.query<{ tenant_id: string | null }>(
      "select convert.resolve_active_shopify_tenant($1) as tenant_id",
      [domain],
    );
    await client.query("commit");
    const tenantId = res.rows[0]?.tenant_id;
    return tenantId ? tenantId.toLowerCase() : null;
  } catch (error) {
    await client.query("rollback").catch(() => {
      destroyClient = true;
    });
    throw error;
  } finally {
    client.release(destroyClient);
  }
}

export interface ProvisionTenantInput {
  readonly tenantId?: string | undefined;
  readonly tenantKey: string;
  readonly host: "shopify" | "commerce";
  readonly deployment: string;
  readonly shopId?: string | null | undefined;
  readonly clientId?: string | null | undefined;
  readonly displayName?: string | undefined;
  readonly switchRole?: boolean | undefined;
}

export interface TenantRecord {
  readonly tenantId: string;
  readonly tenantKey: string;
  readonly host: "shopify" | "commerce";
  readonly deployment: string;
  readonly shopId: string | null;
  readonly clientId: string | null;
  readonly displayName: string;
  readonly status: "active" | "paused" | "uninstalled";
  readonly configVersion: number;
  readonly configDigest: string | null;
}

/**
 * Provisions a new tenant row under the same PG18 RLS enforcement path used by runtime queries.
 */
export async function provisionTenant(
  pool: pg.Pool,
  input: ProvisionTenantInput,
): Promise<TenantRecord> {
  let tenantId: string;
  if (input.tenantId !== undefined) {
    tenantId = assertValidTenantId(input.tenantId);
  } else {
    const idRes = await pool.query<{ id: string }>("select uuidv7()::text as id");
    const generated = idRes.rows[0]?.id;
    if (!generated) {
      throw new Error("Failed to generate UUIDv7 tenant identifier");
    }
    tenantId = generated;
  }

  return withTenantTransaction(
    pool,
    tenantId,
    async (client) => {
      const res = await client.query<{
        tenant_id: string;
        tenant_key: string;
        host: "shopify" | "commerce";
        deployment: string;
        shop_id: string | null;
        client_id: string | null;
        display_name: string;
        status: "active" | "paused" | "uninstalled";
        config_version: number;
        config_digest: string | null;
      }>(
        `insert into convert.tenants
          (workspace_id, tenant_key, host, deployment, shop_id, client_id, display_name)
         values ($1, $2, $3, $4, $5, $6, $7)
         returning
          workspace_id::text AS tenant_id,
          tenant_key,
          host,
          deployment,
          shop_id,
          client_id,
          display_name,
          status,
          config_version,
          config_digest`,
        [
          tenantId,
          input.tenantKey,
          input.host,
          input.deployment,
          input.shopId ?? null,
          input.clientId ?? null,
          input.displayName ?? "",
        ],
      );

      const row = res.rows[0];
      if (!row) {
        throw new Error("Failed to insert tenant record");
      }

      return {
        tenantId: row.tenant_id,
        tenantKey: row.tenant_key,
        host: row.host,
        deployment: row.deployment,
        shopId: row.shop_id,
        clientId: row.client_id,
        displayName: row.display_name,
        status: row.status,
        configVersion: row.config_version,
        configDigest: row.config_digest,
      };
    },
    input.switchRole === undefined ? {} : { switchRole: input.switchRole },
  );
}

const MANAGED_SHOPIFY_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
const MANAGED_SHOPIFY_API_VERSION = "2026-10";
/** Every Shopify tenant binds the `shopify` deployment; the config `HostBindingSchema` accepts no other. */
const MANAGED_SHOPIFY_DEPLOYMENT = "shopify";

/**
 * The deterministic tenant id `ensureManagedShopifyTenant` gives a Managed Install's `*.myshopify.com` domain
 * (tenant key `shopify:default:<domain>`, deployment `shopify`). The key keeps its historical `default` segment so
 * ids stay stable and never collide with a shop-id key. Pass the lowercased domain.
 */
export function managedShopifyTenantId(domain: string): string {
  const bytes = createHash("sha256").update(`archway-convert:managed-shopify:${domain}`).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex", 0, 16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The bound metadata a legacy `default` Managed Install connection carries onto `shopify`. */
interface LegacyConnection {
  readonly scopes: string[];
  readonly secret_slot_ref: string | null;
  readonly webhook_secret_slot_ref: string | null;
  readonly checkout_block_provider_id: string | null;
}

const NO_LEGACY_CONNECTION: LegacyConnection = {
  scopes: [],
  secret_slot_ref: null,
  webhook_secret_slot_ref: null,
  checkout_block_provider_id: null,
};

/**
 * Resolves the active Shopify tenant for an already-verified Shopify Admin session shop domain,
 * idempotently provisioning a `convert.tenants` + `convert.host_connections` pair on first visit
 * for Managed Installs (`use_legacy_install_flow = false`). Runs entirely under `convert_app`
 * PG18 FORCE RLS, never unpauses a paused tenant, and refuses to reactivate a tenant with
 * incomplete order-receipt redaction. Binds deployment `shopify`, moving a row created on the
 * legacy `default` deployment onto it in place.
 */
export async function ensureManagedShopifyTenant(
  pool: pg.Pool,
  shopDomain: string,
  options: Pick<TenantTransactionOptions, "switchRole" | "statementTimeoutMs"> = {},
): Promise<string | null> {
  const domain = shopDomain.trim().toLowerCase();
  if (!MANAGED_SHOPIFY_DOMAIN_RE.test(domain)) return null;

  const active = await resolveActiveShopifyTenant(pool, domain, options);
  if (active !== null) return active;

  const tenantId = managedShopifyTenantId(domain);
  try {
    return await withTenantTransaction(
      pool,
      tenantId,
      async (client) => {
        const existing = await client.query<{ status: string; deployment: string }>(
          "select status, deployment from convert.tenants where workspace_id = $1 for update",
          [tenantId],
        );
        const row = existing.rows[0];
        let legacy: LegacyConnection = NO_LEGACY_CONNECTION;
        if (row !== undefined) {
          if (row.status === "paused") return null;
          if (row.status === "uninstalled") {
            // Checked against the deployment the row is bound to now, before anything moves.
            const pending = await client.query(
              `select 1 from convert.order_receipts
               where workspace_id = $1 and not exists (
                 select 1 from convert.host_connections
                 where workspace_id = $1 and host = 'shopify' and deployment = $2 and status = 'disconnected'
               ) limit 1`,
              [tenantId, row.deployment],
            );
            if (pending.rowCount) return null;
          }
          if (row.deployment !== MANAGED_SHOPIFY_DEPLOYMENT) {
            // A legacy `default` binding moves to `shopify`; its old connection would hold the shop's active index,
            // so it is removed and its bound metadata carried onto the `shopify` connection.
            const moved = await client.query<LegacyConnection>(
              `delete from convert.host_connections
               where workspace_id = $1 and host = 'shopify' and deployment = $2
               returning scopes, secret_slot_ref, webhook_secret_slot_ref, checkout_block_provider_id`,
              [tenantId, row.deployment],
            );
            legacy = moved.rows[0] ?? NO_LEGACY_CONNECTION;
            await client.query(
              "update convert.tenants set status = 'active', deployment = $2, updated_at = now() where workspace_id = $1",
              [tenantId, MANAGED_SHOPIFY_DEPLOYMENT],
            );
          } else if (row.status === "uninstalled") {
            await client.query(
              "update convert.tenants set status = 'active', updated_at = now() where workspace_id = $1",
              [tenantId],
            );
          }
        } else {
          await client.query(
            `insert into convert.tenants
              (workspace_id, tenant_key, host, deployment, display_name, status)
             values ($1, $2, 'shopify', $4, $3, 'active')`,
            [tenantId, `shopify:default:${domain}`, domain, MANAGED_SHOPIFY_DEPLOYMENT],
          );
        }

        // An existing `shopify` connection's bound metadata wins; the legacy connection only fills its gaps.
        await client.query(
          `insert into convert.host_connections
            (workspace_id, host, deployment, shop_domain, api_version, scopes, status, installed_at,
             secret_slot_ref, webhook_secret_slot_ref, checkout_block_provider_id)
           values ($1, 'shopify', $4, $2, $3, $5, 'active', now(), $6, $7, $8)
           on conflict (workspace_id, host, deployment) do update
             set shop_domain = excluded.shop_domain,
                 api_version = excluded.api_version,
                 scopes = case when cardinality(convert.host_connections.scopes) > 0
                               then convert.host_connections.scopes else excluded.scopes end,
                 secret_slot_ref = coalesce(convert.host_connections.secret_slot_ref, excluded.secret_slot_ref),
                 webhook_secret_slot_ref = coalesce(
                   convert.host_connections.webhook_secret_slot_ref, excluded.webhook_secret_slot_ref),
                 checkout_block_provider_id = coalesce(
                   convert.host_connections.checkout_block_provider_id, excluded.checkout_block_provider_id),
                 status = 'active',
                 installed_at = now(),
                 uninstalled_at = null,
                 updated_at = now()`,
          [
            tenantId,
            domain,
            MANAGED_SHOPIFY_API_VERSION,
            MANAGED_SHOPIFY_DEPLOYMENT,
            legacy.scopes,
            legacy.secret_slot_ref,
            legacy.webhook_secret_slot_ref,
            legacy.checkout_block_provider_id,
          ],
        );

        return tenantId;
      },
      options,
    );
  } catch (error) {
    if (isPgError(error, "23505")) {
      return resolveActiveShopifyTenant(pool, domain, options);
    }
    throw error;
  }
}

export function isPgError(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code: unknown }).code === code
  );
}
