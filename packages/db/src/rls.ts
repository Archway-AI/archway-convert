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
  const settings = [`set_config('app.current_tenant_id', '${normalizedTenantId}', true)`];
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
            `select ${TENANT_REVISION_COLUMNS} from convert.tenants where tenant_id = $1`,
            [normalizedTenantId],
          )
        ).rows[0] ?? null,
      { switchRole: false, readOnly: true, statementTimeoutMs },
    );
  }
  // Only a canonical UUID (hex and hyphens) and a validated integer are ever interpolated, exactly as in the preamble.
  const settings = [`set_config('app.current_tenant_id', '${normalizedTenantId}', true)`];
  if (statementTimeoutMs !== undefined) {
    settings.push(`set_config('statement_timeout', '${statementTimeoutMs}', true)`);
  }
  const client = await pool.connect();
  let destroyClient = false;
  try {
    const results = (await client.query(
      `begin read only; set local role ${CONVERT_APP_ROLE}; select ${settings.join(", ")}; ` +
        `select ${TENANT_REVISION_COLUMNS} from convert.tenants where tenant_id = '${normalizedTenantId}'; commit`,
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
          (tenant_id, tenant_key, host, deployment, shop_id, client_id, display_name)
         values ($1, $2, $3, $4, $5, $6, $7)
         returning
          tenant_id::text,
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

export function isPgError(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code: unknown }).code === code
  );
}
