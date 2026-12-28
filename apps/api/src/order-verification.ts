import { withTenantTransaction } from "@archwayai/convert-db";
import type { ConvertHostPort } from "@archwayai/convert-host";
import type pg from "pg";

/** A checkout session may act on an order for this long after it was placed. */
export const SESSION_ORDER_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export type SessionOrderCheck =
  | {
      readonly ok: true;
      /** The order's subtotal as the host or Convert's own receipt reports it; never the caller's. */
      readonly subtotal?: { readonly cents: number; readonly currencyCode: string } | undefined;
    }
  | {
      readonly ok: false;
      readonly status: 403 | 503;
      readonly error: "order_not_verified" | "order_too_old" | "order_verification_unavailable";
    };

export interface SessionOrderDeps {
  readonly pool: pg.Pool;
  readonly hostPort: ConvertHostPort;
  readonly now?: (() => Date) | undefined;
}

/**
 * One customer, however Shopify spelled it: a checkout session `sub` may be the bare numeric id or the Customer GID,
 * while Admin GraphQL always answers with the GID.
 */
export function canonicalCustomerId(raw: string): string {
  const trimmed = raw.trim();
  return /^gid:\/\/shopify\/Customer\/(\d+)$/.exec(trimmed)?.[1] ?? trimmed;
}

const notVerified = { ok: false, status: 403, error: "order_not_verified" } as const;
const unavailable = { ok: false, status: 503, error: "order_verification_unavailable" } as const;

/**
 * Proves a checkout-session caller's `orderId` is one of the tenant's recent orders, placed by the session's customer
 * when the session names one. A guest session (no `sub`) proves only the order. Without `getOrderSummary` the host
 * confirms ownership alone, and the subtotal comes from Convert's own order receipt when one exists.
 */
export async function verifySessionOrder(
  deps: SessionOrderDeps,
  input: {
    readonly tenantId: string;
    readonly orderId: string;
    readonly customerId: string | undefined;
    readonly timeoutMs: number;
  },
): Promise<SessionOrderCheck> {
  const { tenantId, orderId, customerId } = input;
  const signal = AbortSignal.timeout(input.timeoutMs);
  const { hostPort } = deps;
  if (hostPort.getOrderSummary !== undefined) {
    const read = await hostPort
      .getOrderSummary({ tenantId, orderId, signal })
      .catch(() => ({ status: "unavailable" }) as const);
    if (read.status === "not_found") return notVerified;
    if (read.status !== "found") return unavailable;
    const { order } = read;
    if (
      customerId !== undefined &&
      (order.customerId === undefined ||
        canonicalCustomerId(order.customerId) !== canonicalCustomerId(customerId))
    )
      return notVerified;
    const nowMs = (deps.now?.() ?? new Date()).getTime();
    if (nowMs - order.createdAtMs > SESSION_ORDER_MAX_AGE_MS) {
      return { ok: false, status: 403, error: "order_too_old" };
    }
    return order.subtotalCents !== undefined && order.currencyCode !== undefined
      ? { ok: true, subtotal: { cents: order.subtotalCents, currencyCode: order.currencyCode } }
      : { ok: true };
  }
  const ownership = await hostPort
    .confirmOrderOwnership({ tenantId, orderId, signal })
    .catch(() => "unavailable" as const);
  if (ownership === "not_found") return notVerified;
  if (ownership !== "confirmed") return unavailable;
  const receipt = await withTenantTransaction(
    deps.pool,
    tenantId,
    (client) =>
      client.query<{ subtotal_cents: string; currency_code: string }>(
        `select subtotal_cents, currency_code from convert.order_receipts
         where workspace_id = $1 and order_id = $2`,
        [tenantId, orderId],
      ),
    { readOnly: true, statementTimeoutMs: 1000 },
  );
  const row = receipt.rows[0];
  return row === undefined
    ? { ok: true }
    : {
        ok: true,
        subtotal: { cents: Number(row.subtotal_cents), currencyCode: row.currency_code },
      };
}
