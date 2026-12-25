import { createHash } from "node:crypto";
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
  applyOrdersToCopurchaseBatch,
  bumpTenantOrderCounterBatch,
  copurchaseEdgeCounts,
  copurchaseRebuildRequired,
  distinctOrderItems,
  rebuildCopurchaseFromReceipts,
  refreshCopurchaseMetricsForOrderBatch,
  runDeferredCopurchaseRefresh,
  type ProductVariantRef,
  type RefreshCopurchaseForOrderResult,
} from "./copurchase.ts";
import { createConvertEvent, type ArchwayEventV1 } from "./events.ts";
import { hashCartToken } from "./hashing.ts";
import type { ConvertHostPort } from "./host-port.ts";
import { EXPERIMENT_ROLLUP_BLOCK_KEY, refreshExperimentLift, rollupLocksCte } from "./lift.ts";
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
  /**
   * Shopify's `checkout_token` and the order `token`. A post-purchase extension names its purchase by one of them
   * (`initialPurchase.referenceId`), so they link its post-purchase rows to this order for customers/redact.
   */
  readonly checkoutToken?: string | undefined;
  readonly orderToken?: string | undefined;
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

/** Shopify sends far fewer; a body with more is refused before any attribute is read. */
export const MAX_ORDER_NOTE_ATTRIBUTES = 100;

// PostgreSQL refuses NUL in text: refuse such a body as malformed here, not as a 500 the host retries forever.
const UNSAFE_TEXT_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/** A calendar date PostgreSQL accepts: year 0001 or later, and a day that exists in its month. */
function isStorableTimestamp(iso: string): boolean {
  const year = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7));
  const day = Number(iso.slice(8, 10));
  if (year < 1) return false;
  const date = new Date(Date.UTC(2000, month - 1, day));
  date.setUTCFullYear(year);
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** An opaque token: no NUL, control, format (bidi) or line-separator character, and not blank. */
const SafeTokenSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((v) => v.trim() !== "" && !UNSAFE_TEXT_RE.test(v));

const OrderWebhookSchema = z.object({
  // An unsafe JSON integer id is ignored; admin_graphql_api_id is preferred anyway.
  id: numericId.optional().catch(undefined),
  admin_graphql_api_id: z.string().optional(),
  cart_token: SafeTokenSchema.nullish(),
  checkout_token: SafeTokenSchema.nullish(),
  token: SafeTokenSchema.nullish(),
  subtotal_price: z.string().regex(DECIMAL_MONEY_RE),
  currency: z.string().regex(/^[A-Za-z]{3}$/),
  created_at: z.iso.datetime({ offset: true }).refine(isStorableTimestamp),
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
  note_attributes: z
    .array(z.object({ name: z.string(), value: z.unknown().optional() }))
    .max(MAX_ORDER_NOTE_ATTRIBUTES)
    .nullish(),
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
    checkoutToken: body.checkout_token ?? undefined,
    orderToken: body.token ?? undefined,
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

export interface BackgroundCopurchaseRefreshFailure {
  readonly tenantId: string;
  readonly errorName: string;
  readonly errorCode: string | null;
}

export interface BackgroundCopurchaseRefreshOptions {
  /** Called with bounded, PII-free error metadata whenever a deferred refresh fails. */
  readonly onError?: ((failure: BackgroundCopurchaseRefreshFailure) => void) | undefined;
}

function extractRefreshFailure(
  tenantId: string,
  error: unknown,
): BackgroundCopurchaseRefreshFailure {
  const rawCode = (error as { code?: unknown } | null)?.code;
  return {
    tenantId,
    errorName: error instanceof Error ? error.name : "UnknownError",
    errorCode: typeof rawCode === "string" || typeof rawCode === "number" ? String(rawCode) : null,
  };
}

function logRefreshFailure(failure: BackgroundCopurchaseRefreshFailure): void {
  console.warn(
    JSON.stringify({
      event: "copurchase_deferred_refresh_failed",
      tenantId: failure.tenantId,
      errorName: failure.errorName,
      errorCode: failure.errorCode,
    }),
  );
}

/**
 * A scheduler that runs the deferred refresh on the pool in the background. Receipts remain committed on failure,
 * while structured PII-free error telemetry is emitted (and forwarded to `onError` when supplied) so repeated lock
 * timeouts or DB failures remain visible.
 */
export function backgroundCopurchaseRefresh(
  pool: pg.Pool,
  options: BackgroundCopurchaseRefreshOptions = {},
): NonNullable<OrdersConsumerDeps["scheduleCopurchaseRefresh"]> {
  return (tenantId) => {
    void runDeferredCopurchaseRefresh(pool, tenantId).catch((error: unknown) => {
      const failure = extractRefreshFailure(tenantId, error);
      logRefreshFailure(failure);
      try {
        options.onError?.(failure);
      } catch {
        // Telemetry observers must never turn a committed order into an unhandled rejection.
      }
    });
  };
}

export type OrderConsumeResult =
  | {
      readonly status: "processed";
      readonly edgesUpdated: number;
      readonly attributed: number;
      readonly rejectedClaims: number;
    }
  | { readonly status: "duplicate" }
  | { readonly status: "ignored_redacted_order" };

function hashRedactedOrderId(orderId: string): string {
  return createHash("sha256").update(orderId, "utf8").digest("hex");
}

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

interface OrderAttribution {
  readonly attributed: AttributedExposure[];
  readonly rejectedClaims: number;
}

/** What attribution needs of an order: its payload and the cart token hash computed with the caller's key. */
interface AttributableOrder {
  readonly order: OrderCreated;
  readonly cartTokenHash: string | null;
}

const byAscii = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Converts server-recorded exposures that preceded this order. Match by order id, or by cart token hash when the
 * order carries one (holdout and express-checkout orders often omit `note_attributes`). A client claim only ever
 * removes attribution: a claim the server never recorded, or one that names another variant, is rejected.
 *
 * Several orders are matched against one locked candidate set: an exposure attributed to an earlier order of the
 * batch is consumed, exactly as its `converted_at` would have hidden it from the next order's own query, so orders
 * sharing a cart token keep the first-order-wins semantics of one-at-a-time ingestion. The attributed exposures,
 * their rollup rows, and the lift of every (day, experiment, currency) they touch then settle in one pass each.
 */
async function attributeExposuresBatch(
  client: DbClient,
  tenantId: string,
  orders: readonly AttributableOrder[],
): Promise<OrderAttribution[]> {
  const cartTokenHashes = orders.flatMap(({ cartTokenHash }) => cartTokenHash ?? []);
  // A single order matches by scalar equality, and the cart-token arm is dropped when no order carries a token,
  // so the common one-order transaction plans as plain index lookups instead of array scans.
  const single = orders.length === 1;
  const byOrder = single ? "order_id = $2" : "order_id = any($2::text[])";
  const byToken = single ? "cart_token_hash = $3" : "cart_token_hash = any($3::text[])";
  const match = cartTokenHashes.length > 0 ? `(${byOrder} or ${byToken})` : byOrder;
  const orderParam = single ? orders[0]!.order.orderId : orders.map(({ order }) => order.orderId);
  const params: unknown[] = [tenantId, orderParam];
  if (cartTokenHashes.length > 0) params.push(single ? cartTokenHashes[0]! : cartTokenHashes);
  // Rows are locked in the exposure order render batches lock them in (step 1 of the rollup lock hierarchy, see
  // `rollupLocksCte`), never chronologically: two exposures whose hash order reverses their chronology would
  // otherwise deadlock against a render batch re-exposing both subjects.
  const candidates = await client.query<
    AttributedExposure & {
      order_id: string | null;
      cart_token_hash: string | null;
      exposed_at_iso: string;
    }
  >(
    `select exposure_id::text, experiment_key, variant_key, is_holdout, slot,
            coalesce(surface, 'unknown') as surface,
            to_char((exposed_at at time zone 'utc')::date, 'YYYY-MM-DD') as cohort_date,
            order_id, cart_token_hash,
            to_char(exposed_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as exposed_at_iso
     from convert.experiment_exposures
     where tenant_id = $1 and converted_at is null and ${match}
     order by experiment_key collate "C", subject_token_hash collate "C"
     for update`,
    params,
  );
  // First exposure wins: chronological per experiment, exposure id breaking microsecond ties.
  const chronological = candidates.rows.toSorted(
    (a, b) =>
      byAscii(a.experiment_key, b.experiment_key) ||
      byAscii(a.exposed_at_iso, b.exposed_at_iso) ||
      byAscii(a.exposure_id, b.exposure_id),
  );

  const consumed = new Set<string>();
  const perOrder: OrderAttribution[] = [];
  for (const { order, cartTokenHash } of orders) {
    const orderedAtMs = order.orderedAt.getTime();
    const firstPerExperiment = new Map<string, AttributedExposure>();
    for (const row of chronological) {
      const mine =
        row.order_id === order.orderId ||
        (cartTokenHash !== null && row.cart_token_hash === cartTokenHash);
      if (!mine || consumed.has(row.exposure_id)) continue;
      // A late paid webhook can arrive after its own Thank You page. Compare event times per order
      // before consuming the exposure. A tie at millisecond precision cannot establish precedence.
      if (!(orderedAtMs > Date.parse(row.exposed_at_iso))) continue;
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
    // Only an attributed exposure is written, so a rejected claim leaves its exposure free for the next order.
    for (const exposure of attributed) consumed.add(exposure.exposure_id);
    perOrder.push({ attributed, rejectedClaims });
  }

  const converted = orders.flatMap(({ order }, index) =>
    perOrder[index]!.attributed.map((exposure) => ({ order, exposure })),
  );
  if (converted.length === 0) {
    return perOrder;
  }

  await client.query(
    `update convert.experiment_exposures e set
       order_id = u.order_id, converted_at = u.converted_at,
       attributed_revenue_cents = u.attributed_revenue_cents, attributed_currency_code = u.currency_code
     from unnest($2::uuid[], $3::text[], $4::timestamptz[], $5::bigint[], $6::text[])
       as u(exposure_id, order_id, converted_at, attributed_revenue_cents, currency_code)
     where e.tenant_id = $1 and e.exposure_id = u.exposure_id`,
    [
      tenantId,
      converted.map(({ exposure }) => exposure.exposure_id),
      converted.map(({ order }) => order.orderId),
      converted.map(({ order }) => order.orderedAt),
      converted.map(({ order }) => order.subtotalCents),
      converted.map(({ order }) => order.currencyCode),
    ],
  );

  const experimentDays = new Map(
    converted.map(({ order, exposure }) => [
      `${exposure.cohort_date}\0${exposure.experiment_key}\0${order.currencyCode}`,
      {
        rollupDate: exposure.cohort_date,
        experimentKey: exposure.experiment_key,
        currencyCode: order.currencyCode,
      },
    ]),
  );
  // Step 2 of the rollup lock hierarchy (`rollupLocksCte`) runs inside the upsert, before it writes a rollup row: every
  // write to a touched experiment-day, in any currency, from a render batch, another order or the lift refresh, waits
  // here until this transaction commits. The upsert and `refreshExperimentLift` below then never meet another writer
  // on a rollup row, existing or not yet inserted.
  await client.query(
    `with ${rollupLocksCte("$1", "unnest($3::text[], $6::text[]) as k(cohort_date, experiment_key)")}
     insert into convert.events_rollup_daily
       (tenant_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code,
        orders_count, attributed_revenue_cents)
     select $1, x.cohort_date::date, x.surface, x.slot, $2, x.experiment_key, x.variant_key, x.currency_code,
            count(*)::bigint, sum(x.subtotal_cents)::bigint
     from unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::bigint[])
       as x(cohort_date, surface, slot, experiment_key, variant_key, currency_code, subtotal_cents)
     cross join (select count(*) from rollup_locks) _locked
     group by x.cohort_date, x.surface, x.slot, x.experiment_key, x.variant_key, x.currency_code
     order by x.cohort_date, x.surface, x.slot, x.experiment_key, x.variant_key, x.currency_code
     on conflict (tenant_id, rollup_date, surface, slot, block_key, experiment_key, variant_key, currency_code)
     do update set
       orders_count = convert.events_rollup_daily.orders_count + excluded.orders_count,
       attributed_revenue_cents = convert.events_rollup_daily.attributed_revenue_cents + excluded.attributed_revenue_cents,
       updated_at = now()`,
    [
      tenantId,
      EXPERIMENT_ROLLUP_BLOCK_KEY,
      converted.map(({ exposure }) => exposure.cohort_date),
      converted.map(({ exposure }) => exposure.surface),
      converted.map(({ exposure }) => exposure.slot),
      converted.map(({ exposure }) => exposure.experiment_key),
      converted.map(({ exposure }) => exposure.variant_key),
      converted.map(({ order }) => order.currencyCode),
      converted.map(({ order }) => order.subtotalCents),
    ],
  );

  // One fixed order over the whole batch, so concurrent refreshes of a day queue instead of deadlocking.
  for (const key of [...experimentDays.keys()].toSorted()) {
    await refreshExperimentLift(client, tenantId, experimentDays.get(key)!);
  }
  return perOrder;
}

/** A webhook waits briefly for the tenant lock and is cut off rather than pinning a connection. */
const ORDER_TRANSACTION_OPTIONS = { lockTimeoutMs: 5_000, statementTimeoutMs: 15_000 } as const;

/**
 * Orders spliced into one group commit. Pair expansion and the exposure match are the per-order work; everything
 * else is one statement for the whole batch, so a batch of this size costs about as much as a single order.
 */
export const MAX_ORDER_BATCH_SIZE = 64;

/** One queued delivery: its payload, the key-dependent hash computed for its own caller, and its caller's promise. */
interface QueuedOrder {
  readonly deps: OrdersConsumerDeps;
  readonly tenantId: string;
  readonly order: OrderCreated;
  readonly items: readonly ProductVariantRef[];
  readonly cartTokenHash: string | null;
  readonly resolve: (result: OrderConsumeResult) => void;
  readonly reject: (error: unknown) => void;
}

interface OrderBatchState {
  readonly queue: QueuedOrder[];
  flushing: boolean;
}

type CommittedOrder =
  | { readonly status: "duplicate" }
  | { readonly status: "ignored_redacted_order" }
  | {
      readonly status: "processed";
      readonly edgesUpdated: number;
      readonly attributed: readonly AttributedExposure[];
      readonly rejectedClaims: number;
    };

interface CommittedBatch {
  readonly orders: readonly CommittedOrder[];
  readonly refresh: RefreshCopurchaseForOrderResult | undefined;
}

/**
 * Per pool, the group-commit queue of each (tenant, active install, defer-full-refresh) key. Orders of one key
 * are interchangeable inside one transaction: they take the same install check, the same tenant lock, and the
 * same refresh policy. The pool is the weak key, so a discarded pool takes its queues with it.
 */
const orderBatches = new WeakMap<pg.Pool, Map<string, OrderBatchState>>();

function orderBatchKey(deps: OrdersConsumerDeps, tenantId: string): string {
  const install = deps.activeInstall;
  // The three values requireActiveInstall checks, so one key always means one verdict.
  const installKey =
    install === undefined
      ? ""
      : [
          "tenantKey" in install ? install.tenantKey : tenantKeyToString(install),
          install.host,
          install.deployment,
        ].join("\u0000");
  return [
    tenantId.toLowerCase(),
    installKey,
    String(deps.scheduleCopurchaseRefresh !== undefined),
  ].join("\u0001");
}

/**
 * Applies one orders/create delivery exactly once per (tenant, order): co-purchase counts and metrics, experiment
 * attribution, and the daily lift rollup all commit with the receipt, so a retried delivery changes nothing.
 *
 * Deliveries that arrive while another is committing are spliced into its successor's transaction, so a burst of
 * concurrent orders for one tenant costs one transaction instead of queueing on the tenant co-purchase lock.
 * A delivery that arrives alone waits for nothing. Every caller gets the result it would have got on its own.
 */
export async function consumeOrderCreated(
  deps: OrdersConsumerDeps,
  tenantId: string,
  order: OrderCreated,
): Promise<OrderConsumeResult> {
  let resolve!: (result: OrderConsumeResult) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<OrderConsumeResult>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  const queued: QueuedOrder = {
    deps,
    tenantId,
    order,
    items: distinctOrderItems(order.lines),
    cartTokenHash:
      order.cartToken === undefined
        ? null
        : hashCartToken(deps.subjectHashKey, tenantId, order.cartToken),
    resolve,
    reject,
  };

  let states = orderBatches.get(deps.pool);
  if (!states) {
    states = new Map();
    orderBatches.set(deps.pool, states);
  }
  const key = orderBatchKey(deps, tenantId);
  const state = states.get(key) ?? { queue: [], flushing: false };
  states.set(key, state);
  if (state.flushing) {
    state.queue.push(queued);
  } else {
    state.flushing = true;
    void drainOrderBatches(states, key, state, [queued]);
  }
  return promise;
}

/** Runs batches back to back until the queue empties. Every queued order is settled, however its batch ends. */
async function drainOrderBatches(
  states: Map<string, OrderBatchState>,
  key: string,
  state: OrderBatchState,
  first: QueuedOrder[],
): Promise<void> {
  let batch = first;
  try {
    while (batch.length > 0) {
      try {
        await runOrderBatch(batch);
      } catch (error) {
        // runOrderBatch settles its own orders; this is the last resort so that no caller waits forever.
        for (const queued of batch) queued.reject(error);
      }
      batch = state.queue.splice(0, MAX_ORDER_BATCH_SIZE);
    }
  } finally {
    state.flushing = false;
    if (state.queue.length === 0) states.delete(key);
  }
}

async function runOrderBatch(batch: readonly QueuedOrder[]): Promise<void> {
  let committed: CommittedBatch;
  try {
    committed = await commitOrderBatch(batch);
  } catch (error) {
    if (batch.length === 1) {
      batch[0]!.reject(error);
      return;
    }
    // The batch rolled back whole. One unusable order must not fail its healthy peers, so each retries alone.
    for (const queued of batch) await runOrderBatch([queued]);
    return;
  }
  // Not awaited: a slow analytics sink must not hold the next queued batch's transaction. It never rejects.
  void settleOrderBatch(batch, committed).catch(() => {});
}

/**
 * The whole batch in one tenant transaction: one install check, one tenant lock, one receipt insert that also
 * decides which orders are duplicates, and one pass each of co-purchase application, counter bump, metric
 * refresh and exposure attribution over the orders that are new.
 */
async function commitOrderBatch(batch: readonly QueuedOrder[]): Promise<CommittedBatch> {
  const { deps, tenantId } = batch[0]!;
  return withTenantTransaction(
    deps.pool,
    tenantId,
    async (client) => {
      if (deps.activeInstall) await requireActiveInstall(client, tenantId, deps.activeInstall);

      const orders: CommittedOrder[] = Array.from(batch, () => ({ status: "duplicate" as const }));
      // A re-delivered order id inside one batch is a duplicate of the batch's first delivery of it.
      const firstDelivery = new Map<string, number>();
      const pending: Array<{ queued: QueuedOrder; index: number }> = [];
      batch.forEach((queued, index) => {
        if (firstDelivery.has(queued.order.orderId)) return;
        firstDelivery.set(queued.order.orderId, index);
        pending.push({ queued, index });
      });

      // Acquire the tenant co-purchase lock (the same lock `convert.redact_customer_orders` takes)
      // in its own unconditional statement BEFORE reading redaction exclusions. Under PostgreSQL
      // READ COMMITTED, each statement takes its snapshot when it begins, so acquiring the lock
      // first guarantees any concurrent `convert.redact_customer_orders` that commits while we wait
      // is visible to the exclusion query that follows.
      await client.query(
        "select pg_advisory_xact_lock(hashtextextended('convert.copurchase:' || lower($1::text), 0))",
        [tenantId],
      );
      const pendingHashes = pending.map(({ queued }) => hashRedactedOrderId(queued.order.orderId));
      const redactedRes = await client.query<{ order_id_hash: string }>(
        `select order_id_hash
           from convert.redacted_orders
          where tenant_id = $1::uuid
            and order_id_hash = any($2::text[])`,
        [tenantId, pendingHashes],
      );
      const redactedHashes = new Set(redactedRes.rows.map((row) => row.order_id_hash));
      const eligiblePending: Array<{ queued: QueuedOrder; index: number }> = [];
      for (let i = 0; i < pending.length; i++) {
        const entry = pending[i]!;
        if (!redactedHashes.has(pendingHashes[i]!)) {
          eligiblePending.push(entry);
        }
      }
      if (redactedHashes.size > 0) {
        batch.forEach((queued, index) => {
          if (redactedHashes.has(hashRedactedOrderId(queued.order.orderId))) {
            orders[index] = { status: "ignored_redacted_order" };
          }
        });
      }
      if (eligiblePending.length === 0) {
        return { orders, refresh: undefined };
      }

      const receipts =
        eligiblePending.length === 1
          ? await client.query<{ order_id: string }>(
              `insert into convert.order_receipts
                 (tenant_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at,
                  checkout_token, order_token)
               values ($1::uuid, $2, $3::jsonb, $4, $5, $6, $7, $8)
               on conflict (tenant_id, order_id) do nothing
               returning order_id`,
              [
                tenantId,
                eligiblePending[0]!.queued.order.orderId,
                JSON.stringify(eligiblePending[0]!.queued.items),
                eligiblePending[0]!.queued.order.subtotalCents,
                eligiblePending[0]!.queued.order.currencyCode,
                eligiblePending[0]!.queued.order.orderedAt,
                eligiblePending[0]!.queued.order.checkoutToken ?? null,
                eligiblePending[0]!.queued.order.orderToken ?? null,
              ],
            )
          : await client.query<{ order_id: string }>(
              `insert into convert.order_receipts
                 (tenant_id, order_id, lines_json, subtotal_cents, currency_code, ordered_at,
                  checkout_token, order_token)
               select $1::uuid, x.order_id, x.lines_json::jsonb, x.subtotal_cents, x.currency_code,
                      x.ordered_at, x.checkout_token, x.order_token
               from unnest($2::text[], $3::text[], $4::bigint[], $5::text[], $6::timestamptz[],
                           $7::text[], $8::text[])
                 as x(order_id, lines_json, subtotal_cents, currency_code, ordered_at, checkout_token,
                      order_token)
               order by x.order_id
               on conflict (tenant_id, order_id) do nothing
               returning order_id`,
              [
                tenantId,
                eligiblePending.map(({ queued }) => queued.order.orderId),
                eligiblePending.map(({ queued }) => JSON.stringify(queued.items)),
                eligiblePending.map(({ queued }) => queued.order.subtotalCents),
                eligiblePending.map(({ queued }) => queued.order.currencyCode),
                eligiblePending.map(({ queued }) => queued.order.orderedAt),
                eligiblePending.map(({ queued }) => queued.order.checkoutToken ?? null),
                eligiblePending.map(({ queued }) => queued.order.orderToken ?? null),
              ],
            );
      await linkPostPurchaseOrders(
        client,
        tenantId,
        eligiblePending.map(({ queued }) => queued.order),
      );
      const insertedIds = new Set(receipts.rows.map((row) => row.order_id));
      const fresh = eligiblePending.filter(({ queued }) => insertedIds.has(queued.order.orderId));
      const rebuildRequired = await copurchaseRebuildRequired(client, tenantId);
      if (fresh.length === 0) {
        if (!rebuildRequired) return { orders, refresh: undefined };
        // A redelivery after customers/redact still rebuilds the dropped matrix; its order is already counted there.
        const rebuilt = await rebuildCopurchaseFromReceipts(client, tenantId);
        return { orders, refresh: { orderCount: rebuilt.orderCount, fullRefreshNeeded: false } };
      }

      const freshItems = fresh.map(({ queued }) => queued.items);
      let edgesUpdated: number[];
      let refresh: RefreshCopurchaseForOrderResult;
      if (rebuildRequired) {
        // customers/redact dropped the matrix; rebuild it from every surviving receipt, these orders included.
        const rebuilt = await rebuildCopurchaseFromReceipts(client, tenantId);
        edgesUpdated = copurchaseEdgeCounts(freshItems);
        refresh = { orderCount: rebuilt.orderCount, fullRefreshNeeded: false };
      } else {
        edgesUpdated = await applyOrdersToCopurchaseBatch(client, tenantId, freshItems);
        const counter = await bumpTenantOrderCounterBatch(client, tenantId, fresh.length);
        refresh = await refreshCopurchaseMetricsForOrderBatch(client, tenantId, freshItems.flat(), {
          counter,
          deferFullRefresh: deps.scheduleCopurchaseRefresh !== undefined,
        });
      }
      const attribution = await attributeExposuresBatch(
        client,
        tenantId,
        fresh.map(({ queued }) => queued),
      );

      fresh.forEach(({ index }, position) => {
        orders[index] = {
          status: "processed",
          edgesUpdated: edgesUpdated[position] ?? 0,
          attributed: attribution[position]!.attributed,
          rejectedClaims: attribution[position]!.rejectedClaims,
        };
      });
      return { orders, refresh };
    },
    ORDER_TRANSACTION_OPTIONS,
  );
}

/**
 * Records each order's id on the post-purchase rows its checkout already wrote (a redelivery repeats harmlessly).
 * Rows the extension writes later find the receipt instead, under the same per-purchase lock.
 */
async function linkPostPurchaseOrders(
  client: DbClient,
  tenantId: string,
  orders: readonly OrderCreated[],
): Promise<void> {
  const links = orders.flatMap((order) =>
    [order.checkoutToken, order.orderToken].flatMap((token) =>
      token === undefined ? [] : [{ reference: token, orderId: order.orderId }],
    ),
  );
  if (links.length === 0) return;
  await client.query("select convert.link_post_purchase_orders($1, $2::text[], $3::text[])", [
    tenantId,
    links.map((link) => link.reference),
    links.map((link) => link.orderId),
  ]);
}

function consumeResult(result: CommittedOrder): OrderConsumeResult {
  return result.status === "duplicate" || result.status === "ignored_redacted_order"
    ? result
    : {
        status: "processed",
        edgesUpdated: result.edgesUpdated,
        attributed: result.attributed.length,
        rejectedClaims: result.rejectedClaims,
      };
}

/**
 * After the commit: one deferred refresh for the batch, then each order's own best-effort analytics. Runs off the
 * drain loop, so every caller is resolved here whatever happens: the receipts are already committed. Each order
 * settles independently: a duplicate or unattributed order resolves at once, and an attributed one as soon as its
 * own events were attempted, so one stalled analytics sink never holds up its batch peers.
 */
async function settleOrderBatch(
  batch: readonly QueuedOrder[],
  committed: CommittedBatch,
): Promise<void> {
  try {
    scheduleDeferredRefresh(batch, committed);
  } catch {
    // Dropped: the next threshold crossing or a rebuild refreshes the untouched edges.
  }
  try {
    for (const [index, queued] of batch.entries()) {
      const result = committed.orders[index]!;
      if (
        result.status === "duplicate" ||
        result.status === "ignored_redacted_order" ||
        result.attributed.length === 0
      ) {
        queued.resolve(consumeResult(result));
        continue;
      }
      void emitAttributedAndResolve(queued, result);
    }
  } catch {
    // Last resort; resolving twice is a no-op, so this only reaches callers an unexpected throw skipped.
    for (const [index, queued] of batch.entries()) {
      queued.resolve(consumeResult(committed.orders[index]!));
    }
  }
}

function scheduleDeferredRefresh(batch: readonly QueuedOrder[], committed: CommittedBatch): void {
  // The scheduler of an order this batch actually processed, never of a duplicate delivery.
  const scheduler = batch.find(
    (queued, index) =>
      committed.orders[index]?.status === "processed" &&
      queued.deps.scheduleCopurchaseRefresh !== undefined,
  );
  const schedule = scheduler?.deps.scheduleCopurchaseRefresh;
  if (committed.refresh?.fullRefreshNeeded && scheduler && schedule) {
    // Fire and forget: the receipts are committed, so a failing scheduler must not turn them into retries,
    // but failures are logged with bounded PII-free metadata instead of silently discarded.
    void Promise.resolve(schedule(scheduler.tenantId, committed.refresh.orderCount)).catch(
      (error: unknown) => {
        logRefreshFailure(extractRefreshFailure(scheduler.tenantId, error));
      },
    );
  }
}

/** One order's analytics, then its caller. Never rejects; always resolves the caller. */
async function emitAttributedAndResolve(
  queued: QueuedOrder,
  result: Extract<CommittedOrder, { status: "processed" }>,
): Promise<void> {
  const { order } = queued;
  try {
    // The receipt is committed: analytics is best effort and never turns a processed delivery into a retry.
    for (const exposure of result.attributed) {
      try {
        const event: ArchwayEventV1 = createConvertEvent({
          eventName: "checkout_experiment_attributed",
          tenantId: queued.tenantId,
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
        await queued.deps.hostPort.emitAnalyticsEvent(event);
      } catch {
        // Dropped: a retry would replay as a duplicate and could not re-send it anyway.
      }
    }
  } finally {
    queued.resolve(consumeResult(result));
  }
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
