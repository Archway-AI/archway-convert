import type pg from "pg";

export type DbClient = pg.PoolClient;

export const CONVERT_APP_ROLE = "convert_app" as const;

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
  readonly beforeCommit?: (() => void | Promise<void>) | undefined;
}

const verifiedNonSuperuserClients = new WeakSet<pg.PoolClient>();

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
  let timeoutStr: string | undefined;
  if (options.statementTimeoutMs !== undefined) {
    const ms = Math.ceil(options.statementTimeoutMs);
    if (!Number.isSafeInteger(ms) || ms < 1) {
      throw new RangeError("statementTimeoutMs must be a positive integer");
    }
    timeoutStr = String(ms);
  }

  const client = await pool.connect();
  let destroyClient = false;
  try {
    if (switchRole) {
      // Combine BEGIN + SET LOCAL ROLE in one Simple Query round-trip.
      await client.query(`${beginSql}; set local role ${CONVERT_APP_ROLE}`);
    } else {
      await client.query(beginSql);
      if (!verifiedNonSuperuserClients.has(client)) {
        const roleCheck = await client.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
          "select rolsuper, rolbypassrls from pg_roles where rolname = current_user",
        );
        const role = roleCheck.rows[0];
        if (!role || role.rolsuper || role.rolbypassrls) {
          throw new Error(
            "Refusing switchRole=false on a SUPERUSER or BYPASSRLS database connection",
          );
        }
        verifiedNonSuperuserClients.add(client);
      }
    }
    if (timeoutStr !== undefined) {
      await client.query(
        "select set_config('app.current_tenant_id', $1, true), set_config('statement_timeout', $2, true)",
        [normalizedTenantId, timeoutStr],
      );
    } else {
      await client.query("select set_config('app.current_tenant_id', $1, true)", [
        normalizedTenantId,
      ]);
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
