import { createHmac, randomBytes } from "node:crypto";
import { withTenantTransaction } from "@archwayai/convert-db";
import type { ConvertHostPort, Secret } from "@archwayai/convert-host";
import type pg from "pg";

/** Wire contract shared with `archway-shopify-app` `src/convert-order-lookup.ts`. */
const PATH = "/v1/host/convert/order";
const SIGNATURE_CONTEXT = "shopify-shell-convert-order-v1";
const TIMEOUT_MS = 5_000;

export interface ShellOrderLookupDeps {
  readonly pool: pg.Pool;
  readonly appOrigin: string;
  readonly secret: Secret;
  readonly fetchImpl?: typeof fetch | undefined;
}

/**
 * Asks the Archway Shopify app, which holds the store's access, whether an order is the tenant's. Every answer but a
 * clear yes or no is `unavailable`, so the caller tries again instead of dropping or trusting the order.
 */
export function createShellOrderLookup(
  deps: ShellOrderLookupDeps,
): ConvertHostPort["confirmOrderOwnership"] {
  const fetchImpl = deps.fetchImpl ?? fetch;

  return async ({ tenantId, orderId, signal }) => {
    const numericId = /^(?:gid:\/\/shopify\/Order\/)?([1-9]\d{0,19})$/.exec(orderId)?.[1];
    if (numericId === undefined) return "not_found";
    try {
      const { rows } = await withTenantTransaction(
        deps.pool,
        tenantId,
        (client) =>
          client.query<{ shop_id: string | null }>(
            "select shop_id from convert.tenants where workspace_id = $1 and host = 'shopify' and status = 'active'",
            [tenantId],
          ),
        { readOnly: true, statementTimeoutMs: 1000 },
      );
      const shopId = rows[0]?.shop_id;
      if (!shopId) return "unavailable";

      const rawBody = JSON.stringify({ shopId, orderId: numericId });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const nonce = randomBytes(16).toString("hex");
      const mac = createHmac("sha256", deps.secret.reveal())
        .update([SIGNATURE_CONTEXT, "POST", PATH, timestamp, nonce, rawBody].join("\n"))
        .digest("hex");
      const timeout = AbortSignal.timeout(TIMEOUT_MS);
      const response = await fetchImpl(new URL(PATH, deps.appOrigin), {
        method: "POST",
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: {
          "content-type": "application/json",
          "x-archway-timestamp": timestamp,
          "x-archway-nonce": nonce,
          "x-archway-signature": `v2=${mac}`,
        },
        body: rawBody,
      });
      if (response.status === 200) {
        const { status } = (await response.json()) as { status?: unknown };
        if (status === "confirmed" || status === "not_found") return status;
      } else {
        await response.body?.cancel();
      }
      console.warn(JSON.stringify({ event: "shell_order_lookup_failed", status: response.status }));
    } catch (error) {
      const reason = error instanceof Error ? error.name : "unknown";
      console.warn(JSON.stringify({ event: "shell_order_lookup_failed", reason }));
    }
    return "unavailable";
  };
}
