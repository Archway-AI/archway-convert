import type pg from "pg";
import type { ProvisionTenantInput } from "../../src/rls.ts";

export async function withLegacyTenantTransaction<T>(
  pool: pg.Pool,
  tenantId: string,
  run: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let destroy = false;
  try {
    await client.query("begin");
    await client.query("set local role convert_app");
    await client.query("select set_config('app.current_tenant_id', $1, true)", [tenantId]);
    const result = await run(client);
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback").catch(() => {
      destroy = true;
    });
    throw err;
  } finally {
    client.release(destroy);
  }
}

/** Provisions with the legacy column and preamble for historical schemas and clients. */
export async function seedLegacyTenant(
  pool: pg.Pool,
  input: Omit<ProvisionTenantInput, "switchRole">,
): Promise<{ tenantId: string }> {
  const tenantId =
    input.tenantId ?? (await pool.query<{ id: string }>("select uuidv7()::text as id")).rows[0]!.id;
  await withLegacyTenantTransaction(pool, tenantId, (client) =>
    client.query(
      `insert into convert.tenants
         (tenant_id, tenant_key, host, deployment, shop_id, client_id, display_name)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [
        tenantId,
        input.tenantKey,
        input.host,
        input.deployment,
        input.shopId ?? null,
        input.clientId ?? null,
        input.displayName ?? "",
      ],
    ),
  );
  return { tenantId };
}
