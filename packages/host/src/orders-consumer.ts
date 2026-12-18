import { DECIMAL_MONEY_RE, parseDecimalMoneyToMinorUnits } from "@archwayai/convert-config";
import { withTenantTransaction, type DbClient } from "@archwayai/convert-db";
import {
  tenantKeyToString,
  type Secret,
  type TenantKey,
  type TopicHandler,
} from "@archwayai/host-kit";
import type pg from "pg";
import { z } from "zod";
import {
  applyOrderToCopurchase,
  distinctOrderItems,
  lockTenantCopurchase,
  refreshCopurchaseMetricsForOrder,
  runDeferredCopurchaseRefresh,
} from "./copurchase.ts";
import { createConvertEvent, type ArchwayEventV1 } from "./events.ts";
import { hashCartToken } from "./hashing.ts";
import type { ConvertHostPort } from "./host-port.ts";
import { EXPERIMENT_ROLLUP_BLOCK_KEY, refreshExperimentLift } from "./lift.ts";
import { normalizeOrderId, type GidNamespace } from "./order-id.ts";

export interface OrderLine {
  readonly productId: string;
  readonly variantId: string;
  readonly quantity: number;
}

/** The fields Convert reads from an orders/create delivery. The cart token is hashed in memory and never stored. */
export interface OrderCreated {
  readonly orderId: string;
  readonly cartToken: string | undefined;
  readonly subtotalCents: number;
  readonly currencyCode: string;
  readonly orderedAt: Date;
  readonly lines: readonly OrderLine[];
  /** Client-reported `experimentKey -> variantKey`; trusted only where a server exposure agrees. */
  readonly checkoutExperiments: Readonly<Record<string, string>>;
}

export class OrderPayloadError extends Error {
  constructor(detail: string) {
    super(`Invalid orders/create payload: ${detail}`);
    this.name = "OrderPayloadError";
  }
}

export const CHECKOUT_EXPERIMENTS_ATTRIBUTE = "checkout_experiments";

const numericId = z.union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)]);

const LINE_GID_RE =
  /^gid:\/\/(shopify|archway)\/(Product|ProductVariant)\/([0-9A-Za-z][0-9A-Za-z_-]{0,63})$/;
const lineId = z.union([numericId, z.string().regex(LINE_GID_RE)]);

const POSITIVE_NUMERIC_RE = /^[1-9]\d{0,19}$/;
const OPAQUE_ID_RE = /^[0-9A-Za-z][0-9A-Za-z_-]{0,63}$/;

function isValidLineGidSuffix(namespace: string, suffix: string): boolean {
  if (/^\d+$/.test(suffix)) return POSITIVE_NUMERIC_RE.test(suffix);
  return namespace === "archway" && OPAQUE_ID_RE.test(suffix);
}

/** Shopify caps a cart at 250 lines; anything larger is refused before it reaches co-purchase expansion. */
export const MAX_ORDER_LINE_ITEMS = 250;

const OrderWebhookSchema = z.object({
  // An unsafe JSON integer id is ignored; admin_graphql_api_id is preferred anyway.
  id: numericId.optional().catch(undefined),
  admin_graphql_api_id: z.string().optional(),
  cart_token: z.string().min(1).max(256).nullish(),
  subtotal_price: z.string().regex(DECIMAL_MONEY_RE),
  currency: z.string().regex(/^[A-Za-z]{3}$/),
  created_at: z.iso.datetime({ offset: true }),
  line_items: z
    .array(
      z.object({
        product_id: lineId.nullish(),
        variant_id: lineId.nullish(),
        // Removed and fully refunded lines arrive with quantity 0; they are dropped, not refused.
        quantity: z.number().int().nonnegative(),
      }),
    )
    .max(MAX_ORDER_LINE_ITEMS),
  // Merchants and apps write arbitrary values here; only `checkout_experiments` is read, and only as a string.
  note_attributes: z.array(z.object({ name: z.string(), value: z.unknown().optional() })).nullish(),
});

// Experiment and variant keys follow convert-profile key slugs.
const ProfileKeySchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/);
const CheckoutExperimentsSchema = z.record(ProfileKeySchema, ProfileKeySchema);

/** Integer minor units from a decimal at the currency's ISO-4217 exponent, rounding extra places half up. */
function toMinorUnits(decimal: string, currencyCode: string): number {
  const minor = parseDecimalMoneyToMinorUnits(decimal, currencyCode, { roundHalfUp: true });
  if (minor === undefined) throw new OrderPayloadError("subtotal_price");
  return minor;
}

function parseCheckoutExperiments(value: unknown): Record<string, string> {
  if (typeof value !== "string" || value.length === 0) {
    return {};
  }
  try {
    const parsed = CheckoutExperimentsSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** Parses the Shopify-format order body both hosts send. Customer fields are never read. */
export function parseOrderWebhook(
  rawBody: string,
  options?: { readonly defaultNamespace?: GidNamespace },
): OrderCreated {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    throw new OrderPayloadError("body is not JSON");
  }
  const parsed = OrderWebhookSchema.safeParse(json);
  if (!parsed.success) {
    throw new OrderPayloadError(parsed.error.issues.map((i) => i.path.join(".")).join(", "));
  }
  const body = parsed.data;
  const rawOrderId =
    body.admin_graphql_api_id ?? (body.id !== undefined ? String(body.id) : undefined);
  const orderId =
    rawOrderId === undefined ? undefined : normalizeOrderId(rawOrderId, options?.defaultNamespace);
  if (!orderId) {
    throw new OrderPayloadError("missing order id");
  }
  const lineNamespace: GidNamespace = orderId.startsWith("gid://archway/") ? "archway" : "shopify";
  const toLineGid = (kind: "Product" | "ProductVariant", id: string | number): string => {
    const text = String(id);
    const match = LINE_GID_RE.exec(text);
    if (!match) {
      return `gid://${lineNamespace}/${kind}/${text}`;
    }
    if (match[2] !== kind || !isValidLineGidSuffix(match[1]!, match[3]!)) {
      throw new OrderPayloadError(`line_items.${kind}`);
    }
    return text;
  };
  const lines = body.line_items.flatMap((line) => {
    const productId =
      line.product_id === null || line.product_id === undefined
        ? undefined
        : toLineGid("Product", line.product_id);
    const variantId =
      line.variant_id === null || line.variant_id === undefined
        ? undefined
        : toLineGid("ProductVariant", line.variant_id);
    return productId === undefined || variantId === undefined || line.quantity === 0
      ? []
      : [{ productId, variantId, quantity: line.quantity }];
  });
  const experiments = body.note_attributes?.find((a) => a.name === CHECKOUT_EXPERIMENTS_ATTRIBUTE);
  const currencyCode = body.currency.toUpperCase();
  return {
    orderId,
    cartToken: body.cart_token ?? undefined,
    subtotalCents: toMinorUnits(body.subtotal_price, currencyCode),
    currencyCode,
    orderedAt: new Date(body.created_at),
    lines,
    checkoutExperiments: parseCheckoutExperiments(experiments?.value),
  };
}

type ActiveInstall =
  | TenantKey
  | {
      readonly tenantKey: string;
      readonly host: TenantKey["host"];
      readonly deployment: string;
    };

export interface OrdersConsumerDeps {
  readonly pool: pg.Pool;
  readonly hostPort: ConvertHostPort;
  /** Keys `hashCartToken`; the same key the render API uses when it records exposures. */
  readonly subjectHashKey: Secret;
  readonly activeInstall?: ActiveInstall | undefined;
  /**
   * Runs a full co-purchase metric refresh outside the order transaction. When provided, a due refresh is deferred
   * to it and invoked after the order commits (never awaited, never able to fail the delivery). When omitted, the
   * refresh runs inline under the tenant co-purchase lock.
   */
  readonly scheduleCopurchaseRefresh?:
    ((tenantId: string, orderCount: number) => Promise<void> | void) | undefined;
}

/** A scheduler that runs the deferred refresh on the pool in the background, swallowing its failures. */
export function backgroundCopurchaseRefresh(
  pool: pg.Pool,
): NonNullable<OrdersConsumerDeps["scheduleCopurchaseRefresh"]> {
  return (tenantId) => {
    void runDeferredCopurchaseRefresh(pool, tenantId).catch(() => {});
  };
}

export type OrderConsumeResult =
  | {
      readonly status: "processed";
      readonly edgesUpdated: number;
      readonly attributed: number;
      readonly rejectedClaims: number;
    }
  | { readonly status: "duplicate" };

interface AttributedExposure {
  readonly exposure_id: string;
  readonly experiment_key: string;
  readonly variant_key: string;
  readonly is_holdout: boolean;
  readonly slot: string;
  readonly surface: string;
  /** The exposure's UTC date: its impression and its conversion share this rollup row. */
  readonly cohort_date: string;
}

/**
 * Converts the server-recorded exposures this order belongs to: matched by order id, or by cart token hash when the
 * order carries one (holdout and express-checkout orders often omit `note_attributes`). A client claim only ever
 * removes attribution: a claim the server never recorded, or one that names another variant, is rejected.
 */
async function attributeExposures(
  client: DbClient,
  tenantId: string,
  order: OrderCreated,
  cartTokenHash: string | null,
): Promise<{ attributed: AttributedExposure[]; rejectedClaims: number }> {
  const candidates = await client.query<AttributedExposure>(
    `select exposure_id::text, experiment_key, variant_key, is_holdout, slot,
            coalesce(surface, 'unknown') as surface,
            to_char((exposed_at at time zone 'utc')::date, 'YYYY-MM-DD') as cohort_date
     from convert.experiment_exposures
     where tenant_id = $1 and converted_at is null
       and (order_id = $2 or ($3::text is not null and cart_token_hash = $3))
     order by experiment_key, exposed_at asc, exposure_id asc
     for update`,
    [tenantId, order.orderId, cartTokenHash],
  );
  const firstPerExperiment = new Map<string, AttributedExposure>();
  for (const row of candidates.rows) {
    if (!firstPerExperiment.has(row.experiment_key)) {
      firstPerExperiment.set(row.experiment_key, row);
    }
  }

  const attributed: AttributedExposure[] = [];
  let rejectedClaims = 0;
  for (const [experimentKey, exposure] of firstPerExperiment) {
    const claim = order.checkoutExperiments[experimentKey];
    if (claim !== undefined && claim !== exposure.variant_key) {
      rejectedClaims += 1;
    } else {
      attributed.push(exposure);
    }
  }
  for (const experimentKey of Object.keys(order.checkoutExperiments)) {
    if (!firstPerExperiment.has(experimentKey)) {
      rejectedClaims += 1;
    }
  }

  if (attributed.length > 0) {
    await client.query(
      `update convert.experiment_exposures set
         order_id = $2, converted_at = $3, attributed_revenue_cents = $4,
         attributed_currency_code = $6
       where tenant_id = $1 and exposure_id = any($5::uuid[])`,
      [
        tenantId,
        order.orderId,
        order.orderedAt,
        order.subtotalCents,
        attributed.map((a) => a.exposure_id),
        order.currencyCode,
      ],
    );
  }
  return { attributed, rejectedClaims };
}

/** A webhook waits briefly for the tenant lock and is cut off rather than pinning a connection. */
const ORDER_TRANSACTION_OPTIONS = { lockTimeoutMs: 5_000, statementTimeoutMs: 15_000 } as const;

/**
 * Applies one orders/create delivery exactly once per (tenant, order): co-purchase counts and metrics, experiment
 * attribution, and the daily lift rollup all commit with the receipt, so a retried delivery changes nothing.
 */
export async function consumeOrderCreated(
  deps: OrdersConsumerDeps,
  tenantId: string,
  order: OrderCreated,
): Promise<OrderConsumeResult> {
  const items = distinctOrderItems(order.lines);
  const cartTokenHash =
    order.cartToken === undefined
      ? null
      : hashCartToken(deps.subjectHashKey, tenantId, order.cartToken);

  const outcome = await withTenantTransaction(
    deps.pool,
    tenantId,
    async (client) => {
      if (deps.activeInstall) await requireActiveInstall(client, tenantId, deps.activeInstall);
      await lockTenantCopurchase(client, tenantId);
      const receipt = await client.query(
        `insert into convert.order_receipts
         (tenant_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at)
       values ($1, $2, $3::jsonb, $4, $5, $6)
       on conflict (tenant_id, order_id) do nothing`,
        [
          tenantId,
          order.orderId,
          JSON.stringify(items),
          order.subtotalCents,
          order.currencyCode,
          order.orderedAt,
        ],
      );
      if (receipt.rowCount !== 1) {
        return { status: "duplicate" as const };
      }

      const edgesUpdated = await applyOrderToCopurchase(client, tenantId, items);
      const refresh = await refreshCopurchaseMetricsForOrder(client, tenantId, items, {
        deferFullRefresh: deps.scheduleCopurchaseRefresh !== undefined,
      });

      const { attributed, rejectedClaims } = await attributeExposures(
        client,
        tenantId,
        order,
        cartTokenHash,
      );
      if (attributed.length > 0) {
        await client.query(
          `insert into convert.events_rollup_daily
           (tenant_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code,
            orders_count, attributed_revenue_cents)
         select $1, x.cohort_date::date, x.surface, x.slot, $6, x.experiment_key, x.variant_key, $7,
                count(*)::bigint, sum($8::bigint)::bigint
         from unnest($2::text[], $3::text[], $4::text[], $5::text[], $9::text[])
           as x(cohort_date, surface, slot, experiment_key, variant_key)
         group by x.cohort_date, x.surface, x.slot, x.experiment_key, x.variant_key
         order by x.cohort_date, x.surface, x.slot, x.experiment_key, x.variant_key
         on conflict (tenant_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code)
         do update set
           orders_count = convert.events_rollup_daily.orders_count + excluded.orders_count,
           attributed_revenue_cents = convert.events_rollup_daily.attributed_revenue_cents + excluded.attributed_revenue_cents,
           updated_at = now()`,
          [
            tenantId,
            attributed.map((a) => a.cohort_date),
            attributed.map((a) => a.surface),
            attributed.map((a) => a.slot),
            attributed.map((a) => a.experiment_key),
            EXPERIMENT_ROLLUP_BLOCK_KEY,
            order.currencyCode,
            order.subtotalCents,
            attributed.map((a) => a.variant_key),
          ],
        );
      }
      const experimentDays = new Map(
        attributed.map((a) => [`${a.cohort_date}\0${a.experiment_key}`, a] as const),
      );
      for (const exposure of experimentDays.values()) {
        await refreshExperimentLift(client, tenantId, {
          rollupDate: exposure.cohort_date,
          experimentKey: exposure.experiment_key,
          currencyCode: order.currencyCode,
        });
      }

      return {
        status: "processed" as const,
        edgesUpdated,
        attributed,
        rejectedClaims,
        refresh,
      };
    },
    ORDER_TRANSACTION_OPTIONS,
  );

  if (outcome.status === "duplicate") {
    return outcome;
  }

  if (outcome.refresh.fullRefreshNeeded && deps.scheduleCopurchaseRefresh) {
    try {
      // Fire and forget: the receipt is committed, so a failing scheduler must not turn it into a retry.
      void Promise.resolve(
        deps.scheduleCopurchaseRefresh(tenantId, outcome.refresh.orderCount),
      ).catch(() => {});
    } catch {
      // Dropped: the next threshold crossing or a rebuild refreshes the untouched edges.
    }
  }

  // The receipt is committed: analytics is best effort and never turns a processed delivery into a retry.
  for (const exposure of outcome.attributed) {
    try {
      const event: ArchwayEventV1 = createConvertEvent({
        eventName: "checkout_experiment_attributed",
        tenantId,
        occurredAt: order.orderedAt,
        properties: {
          experimentKey: exposure.experiment_key,
          variantKey: exposure.variant_key,
          holdout: exposure.is_holdout,
          orderId: order.orderId,
          attributedRevenueCents: order.subtotalCents,
          currencyCode: order.currencyCode,
        },
      });
      await deps.hostPort.emitAnalyticsEvent(event);
    } catch {
      // Dropped: a retry would replay as a duplicate and could not re-send it anyway.
    }
  }

  return {
    status: "processed",
    edgesUpdated: outcome.edgesUpdated,
    attributed: outcome.attributed.length,
    rejectedClaims: outcome.rejectedClaims,
  };
}

export class UnknownConvertTenantError extends Error {
  constructor() {
    super("orders/create delivery for a shop with no Archway Convert tenant");
    this.name = "UnknownConvertTenantError";
  }
}

/** Thrown so the receiver answers 500 and the host retries: the order's owner could not be checked right now. */
export class OrderOwnershipUnavailableError extends Error {
  constructor() {
    super("orders/create ownership re-read unavailable; the host will retry");
    this.name = "OrderOwnershipUnavailableError";
  }
}

async function requireActiveInstall(client: DbClient, tenantId: string, key: ActiveInstall) {
  const active = await client.query(
    `select 1 from convert.tenants t
     join convert.host_connections hc using (tenant_id, host, deployment)
     where t.tenant_id = $1 and t.tenant_key = $2 and t.host = $3 and t.deployment = $4
       and t.status = 'active' and hc.status = 'active' for share of t, hc`,
    [
      tenantId,
      "tenantKey" in key ? key.tenantKey : tenantKeyToString(key),
      key.host,
      key.deployment,
    ],
  );
  if (!active.rowCount) throw new UnknownConvertTenantError();
}

export interface OrdersCreateTopicDeps extends OrdersConsumerDeps {
  readonly requireActiveInstall?: boolean;
  readonly resolveTenantId: (key: TenantKey) => Promise<string | undefined>;
}

/**
 * The host-kit `orders/create` topic handler. A malformed body is dropped (a retry cannot fix it). On Shopify the
 * signature proves only the app, not the shop, so the order is re-read through the tenant's grant before it counts:
 * an order the host says is not the tenant's is dropped, and a re-read that could not complete throws for a retry.
 */
export function createOrdersCreateTopicHandler(deps: OrdersCreateTopicDeps): TopicHandler {
  return async (event) => {
    const tenantId = await deps.resolveTenantId(event.claimed.tenant);
    if (tenantId === undefined) {
      throw new UnknownConvertTenantError();
    }
    const activeInstall = deps.requireActiveInstall ? event.claimed.tenant : undefined;
    if (activeInstall) {
      await withTenantTransaction(deps.pool, tenantId, (client) =>
        requireActiveInstall(client, tenantId, activeInstall),
      );
    }
    let order: OrderCreated;
    try {
      order = parseOrderWebhook(event.rawBody);
    } catch (error) {
      if (error instanceof OrderPayloadError) {
        return;
      }
      throw error;
    }
    if (event.claimed.proof === "header_only") {
      const ownership = await deps.hostPort.confirmOrderOwnership({
        tenantId,
        orderId: order.orderId,
      });
      if (ownership === "not_found") {
        return;
      }
      if (ownership === "unavailable") {
        throw new OrderOwnershipUnavailableError();
      }
    }
    await consumeOrderCreated({ ...deps, activeInstall }, tenantId, order);
  };
}
