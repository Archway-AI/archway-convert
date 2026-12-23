import {
  signedCartTransformDigest,
  parseFunctionManifest,
  reconcileProfileFunctions,
  type CartTransformManifest,
  type FunctionManifest,
  type FunctionReconcileSummary,
  type HostCartTransformNode,
  type HostFunctionAdminPort,
  type ReconcileProfileFunctionsInput,
  type ShopifyDiscountClass,
  type ShopifyDiscountConfig,
  type ShopifyDiscountNode,
  functionMetafieldJson,
} from "@archwayai/convert-functions-bridge";
import {
  adminGraphql,
  classifyMutation,
  type AdminError,
  type GraphqlResponse,
  type TokenCustody,
} from "@archwayai/host-kit";
import type { AdminGraphql, TenantGrant } from "./host-port.ts";
import { postConvertShadowAction } from "./shadow-fence.ts";

/** The app-owned metafield namespace. Only this app can write `$app:` metafields, so it marks what Convert manages. */
export const CONVERT_METAFIELD_NAMESPACE = "$app:convert";
export const DISCOUNT_CONFIG_METAFIELD_KEY = "function-configuration";
export const CART_TRANSFORM_CONFIG_METAFIELD_KEY = "cart-transform-configuration";
export const DEFAULT_DISCOUNT_FUNCTION_HANDLE = "convert-discounts";
export const DEFAULT_CART_TRANSFORM_FUNCTION_HANDLE = "convert-cart-transform";
export const DISCOUNT_TITLE_PREFIX = "Archway Convert: ";
export const DISCOUNT_PAGE_SIZE = 50;
/** 20 pages of 50. Past this the listing would be partial, and a partial listing could leave a removed offer live. */
export const MAX_DISCOUNT_PAGES = 20;
export const CART_TRANSFORM_PAGE_SIZE = 25;
/**
 * Shopify's documented `discountNodes` search syntax for automatic app (function) discounts. `type:automatic_app` is
 * not a supported filter and would silently match nothing or everything.
 */
export const AUTOMATIC_APP_DISCOUNT_SEARCH = "method:automatic discount_type:app";

export type ShopifyFunctionAdminFailure =
  | "unknown_tenant"
  | "no_token"
  | "unknown_shop"
  | "http_error"
  | "graphql_error"
  | "network_error"
  | "refused"
  | "pending_approval"
  | "pagination_exceeded"
  | "invalid_response";

/** Carries only a reason code: never a token, shop secret, or host error text. */
export class ShopifyFunctionAdminError extends Error {
  readonly reason: ShopifyFunctionAdminFailure;
  constructor(reason: ShopifyFunctionAdminFailure) {
    super(`Shopify function admin call failed: ${reason}`);
    this.name = "ShopifyFunctionAdminError";
    this.reason = reason;
  }
}

export interface ShopifyFunctionAdminPortDeps {
  readonly tenantId: string;
  readonly resolveGrant: (tenantId: string) => Promise<TenantGrant | undefined>;
  readonly custody: Pick<TokenCustody, "get">;
  /** Defaults to host-kit's `adminGraphql`. Injectable so tests never reach a live host. */
  readonly admin?: AdminGraphql | undefined;
  readonly discountFunctionHandle?: string | undefined;
  readonly cartTransformFunctionHandle?: string | undefined;
  readonly now?: (() => Date) | undefined;
  /** When enabled, forces dryRun: true and fences all Shopify Function mutations to the shadow sink. */
  readonly shadowMode?: boolean | undefined;
  readonly shadowSinkUrl?: string | undefined;
  readonly shadowFetch?: typeof fetch | undefined;
  readonly shadowLog?: ((line: string) => void) | undefined;
}

const GRANTED_SCOPES = `query ConvertGrantedScopes {
  currentAppInstallation { accessScopes { handle } }
}`;

const LIST_DISCOUNTS = `query ConvertDiscounts($cursor: String, $query: String!) {
  discountNodes(first: ${DISCOUNT_PAGE_SIZE}, after: $cursor, query: $query) {
    nodes {
      id
      discount {
        ... on DiscountAutomaticApp {
          title
          status
          startsAt
          combinesWith { orderDiscounts productDiscounts shippingDiscounts }
          discountClasses
          appDiscountType { functionId }
        }
      }
      metafield(namespace: "${CONVERT_METAFIELD_NAMESPACE}", key: "${DISCOUNT_CONFIG_METAFIELD_KEY}") { value }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

const CREATE_DISCOUNT = `mutation ConvertDiscountCreate($automaticAppDiscount: DiscountAutomaticAppInput!) {
  discountAutomaticAppCreate(automaticAppDiscount: $automaticAppDiscount) {
    automaticAppDiscount { discountId }
    userErrors { field message code }
  }
}`;

const UPDATE_DISCOUNT = `mutation ConvertDiscountUpdate($id: ID!, $automaticAppDiscount: DiscountAutomaticAppInput!) {
  discountAutomaticAppUpdate(id: $id, automaticAppDiscount: $automaticAppDiscount) {
    automaticAppDiscount { discountId }
    userErrors { field message code }
  }
}`;

const METAFIELDS_SET = `mutation ConvertFunctionMetafield($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) { metafields { id } userErrors { field message code } }
}`;

const LIST_CART_TRANSFORMS = `query ConvertCartTransforms {
  cartTransforms(first: ${CART_TRANSFORM_PAGE_SIZE}) {
    nodes {
      id
      functionId
      metafield(namespace: "${CONVERT_METAFIELD_NAMESPACE}", key: "${CART_TRANSFORM_CONFIG_METAFIELD_KEY}") { value }
    }
    pageInfo { hasNextPage }
  }
}`;

const CREATE_CART_TRANSFORM = `mutation ConvertCartTransformCreate($functionHandle: String!, $blockOnFailure: Boolean!, $metafields: [MetafieldInput!]) {
  cartTransformCreate(functionHandle: $functionHandle, blockOnFailure: $blockOnFailure, metafields: $metafields) {
    cartTransform { id }
    userErrors { field message code }
  }
}`;

const DELETE_CART_TRANSFORM = `mutation ConvertCartTransformDelete($id: ID!) {
  cartTransformDelete(id: $id) { deletedId userErrors { field message code } }
}`;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function adminFailure(error: AdminError): ShopifyFunctionAdminFailure {
  switch (error.kind) {
    case "unknown_shop":
      return "unknown_shop";
    case "http":
      return "http_error";
    case "graphql":
      return "graphql_error";
    case "network":
      return "network_error";
  }
}

/** The JSON object a node's Convert metafield holds, or undefined for anything else. Never throws. */
function metafieldJson(node: Record<string, unknown>): Record<string, unknown> | undefined {
  const value = asRecord(node["metafield"])?.["value"];
  if (typeof value !== "string") return undefined;
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return undefined;
  }
}

/**
 * Marks a config written by an earlier release. It never equals a 64-hex digest, so the reconciler sees drift and
 * rewrites the node in place.
 */
const legacyDigest = (digest: string) => `legacy:${digest}`;

const sortedUnique = (values: Iterable<string>) => [...new Set(values)].toSorted();

/**
 * The discount Function's `function-configuration` JSON. Shopify resolves the input query's `$tags` and
 * `$collectionIds` from its top level, so they list every tag and collection an enabled rule filters on, exactly as
 * `crates/convert-kernel/src/shopify_abi.rs` collects them.
 */
function discountFunctionConfiguration(manifest: FunctionManifest) {
  const tags: string[] = [];
  const collectionIds: string[] = [];
  for (const rule of manifest.rules as readonly Record<string, unknown>[]) {
    if (rule["enabled"] === false) continue;
    for (const source of [rule, asRecord(rule["buyFilter"]), asRecord(rule["getFilter"])]) {
      const tag = source?.["requiredTag"];
      const collectionId = source?.["requiredCollectionId"];
      if (typeof tag === "string") tags.push(tag);
      if (typeof collectionId === "string") collectionIds.push(collectionId);
    }
    if (typeof rule["excludedTag"] === "string") tags.push(rule["excludedTag"]);
    const excluded = rule["excludedTags"];
    if (Array.isArray(excluded)) tags.push(...excluded.filter((t) => typeof t === "string"));
  }
  return { manifest, tags: sortedUnique(tags), collectionIds: sortedUnique(collectionIds) };
}

const sameStrings = (actual: unknown, expected: readonly string[]) =>
  Array.isArray(actual) &&
  actual.length === expected.length &&
  actual.every((value, i) => value === expected[i]);

const DISCOUNT_STATUSES = new Set(["ACTIVE", "SCHEDULED", "EXPIRED"]);
const DISCOUNT_CLASSES = new Set<string>(["PRODUCT", "ORDER", "SHIPPING"]);

/** What the port last listed about a node's schedule; Shopify derives `status` from `startsAt`/`endsAt`. */
interface DiscountSchedule {
  readonly status: ShopifyDiscountNode["status"];
  /** Epoch ms, when Shopify returned a readable `startsAt`. */
  readonly startsAtMs: number | undefined;
}

/** A listed Convert node's `startsAt`. Absent stays unknown; present but unreadable fails closed. */
function parseStartsAt(raw: unknown): number | undefined {
  const startsAt = asRecord(asRecord(raw)?.["discount"])?.["startsAt"];
  if (startsAt === undefined || startsAt === null) return undefined;
  const ms = typeof startsAt === "string" ? Date.parse(startsAt) : Number.NaN;
  if (!Number.isFinite(ms)) throw new ShopifyFunctionAdminError("invalid_response");
  return ms;
}

function parseDiscountNode(raw: unknown): ShopifyDiscountNode | undefined {
  const node = asRecord(raw);
  const id = node?.["id"];
  if (!node || typeof id !== "string") return undefined;
  const config = metafieldJson(node);
  let manifest;
  try {
    manifest = parseFunctionManifest(config?.["manifest"]);
  } catch {
    // Another app's automatic discount, or one without a Convert manifest: never ours to touch.
    return undefined;
  }
  if (manifest.target !== "shopify_function" || manifest.rules.length !== 1) return undefined;
  const discount = asRecord(node["discount"]);
  const status = discount?.["status"];
  // A node carrying a valid Convert manifest is ours. If its shape is unreadable, stop rather than leave it live.
  if (typeof status !== "string" || !DISCOUNT_STATUSES.has(status) || !id.trim()) {
    throw new ShopifyFunctionAdminError("invalid_response");
  }
  const combines = asRecord(discount?.["combinesWith"]);
  const classes = discount?.["discountClasses"];
  const expected = discountFunctionConfiguration(manifest);
  const current =
    sameStrings(config?.["tags"], expected.tags) &&
    sameStrings(config?.["collectionIds"], expected.collectionIds);
  return {
    id,
    key: manifest.rules[0]!.key,
    configDigest: current ? manifest.digest : legacyDigest(manifest.digest),
    status: status as ShopifyDiscountNode["status"],
    combinesWith: {
      orderDiscounts: combines?.["orderDiscounts"] === true,
      productDiscounts: combines?.["productDiscounts"] === true,
      shippingDiscounts: combines?.["shippingDiscounts"] === true,
    },
    ...(Array.isArray(classes)
      ? {
          discountClasses: classes.filter(
            (c): c is ShopifyDiscountClass => typeof c === "string" && DISCOUNT_CLASSES.has(c),
          ),
        }
      : {}),
  };
}

/**
 * The Function reads the manifest at the top level (`$tags` included). An earlier release wrapped it in
 * `{ manifest }`; that node is still Convert's, so it is updated in place rather than duplicated.
 */
function parseCartTransformNode(raw: unknown): HostCartTransformNode | undefined {
  const node = asRecord(raw);
  const id = node?.["id"];
  if (!node || typeof id !== "string" || !id.trim()) return undefined;
  const config = metafieldJson(node);
  if (!config) return undefined;
  try {
    return "manifest" in config
      ? { id, configDigest: legacyDigest(signedCartTransformDigest(config["manifest"])) }
      : { id, configDigest: signedCartTransformDigest(config) };
  } catch {
    return undefined;
  }
}

const functionConfigMetafield = (key: string, config: unknown) => ({
  namespace: CONVERT_METAFIELD_NAMESPACE,
  key,
  type: "json",
  // Throws before any GraphQL call when the value exceeds Shopify's 10,000-byte metafield limit.
  value: functionMetafieldJson(config),
});

/** A connection's nodes and page info, or a fail-closed error when the shape is not one. */
function connection(data: Record<string, unknown>, field: string) {
  const conn = asRecord(data[field]);
  const nodes = conn?.["nodes"];
  const pageInfo = asRecord(conn?.["pageInfo"]);
  if (!Array.isArray(nodes) || typeof pageInfo?.["hasNextPage"] !== "boolean") {
    throw new ShopifyFunctionAdminError("invalid_response");
  }
  return { nodes, hasNextPage: pageInfo["hasNextPage"], endCursor: pageInfo["endCursor"] };
}

const title = (config: ShopifyDiscountConfig) => DISCOUNT_TITLE_PREFIX + config.key;

/** Shopify Admin GraphQL (2026-10) operations for one tenant's Convert discounts and cart transform. Fails closed. */
export function createShopifyFunctionAdminPort(
  deps: ShopifyFunctionAdminPortDeps,
): HostFunctionAdminPort {
  const admin = deps.admin ?? adminGraphql;
  const now = deps.now ?? (() => new Date());
  const discountHandle = deps.discountFunctionHandle ?? DEFAULT_DISCOUNT_FUNCTION_HANDLE;
  const transformHandle =
    deps.cartTransformFunctionHandle ?? DEFAULT_CART_TRANSFORM_FUNCTION_HANDLE;
  /** Refreshed by every `listDiscounts()`, which the reconciler always runs before it writes. */
  const schedules = new Map<string, DiscountSchedule>();

  /** True when Shopify would still hold this discount back: `SCHEDULED`, or a `startsAt` after now. */
  function notStarted(id: string, status: ShopifyDiscountNode["status"] | undefined): boolean {
    const known = schedules.get(id);
    if (status === "SCHEDULED" || known?.status === "SCHEDULED") return true;
    return known?.startsAtMs !== undefined && known.startsAtMs > now().getTime();
  }

  async function call(document: string, variables: Record<string, unknown> = {}) {
    const grant = await deps.resolveGrant(deps.tenantId);
    if (!grant) throw new ShopifyFunctionAdminError("unknown_tenant");
    const token = await deps.custody.get(grant.grant);
    if (!token) throw new ShopifyFunctionAdminError("no_token");
    const res = await admin(grant.host, grant.shop, token.accessToken, document, variables);
    if (!res.ok) throw new ShopifyFunctionAdminError(adminFailure(res.error));
    return res.value;
  }

  async function query(text: string, variables?: Record<string, unknown>) {
    const res: GraphqlResponse = await call(text, variables);
    if ((res.errors?.length ?? 0) > 0) throw new ShopifyFunctionAdminError("graphql_error");
    const data = asRecord(res.data);
    if (!data) throw new ShopifyFunctionAdminError("invalid_response");
    return data;
  }

  async function mutate(text: string, variables: Record<string, unknown>, root: string) {
    const outcome = classifyMutation(await call(text, variables), root);
    switch (outcome.kind) {
      case "done":
        return;
      case "waiting":
        throw new ShopifyFunctionAdminError("pending_approval");
      case "refused":
        throw new ShopifyFunctionAdminError("refused");
    }
  }

  const setConfig = (ownerId: string, key: string, config: unknown) =>
    mutate(
      METAFIELDS_SET,
      { metafields: [{ ownerId, ...functionConfigMetafield(key, config) }] },
      "metafieldsSet",
    );

  const shadowAction = (action: string, payload: Record<string, unknown>) =>
    postConvertShadowAction({
      sinkUrl: deps.shadowSinkUrl,
      fetchImpl: deps.shadowFetch,
      log: deps.shadowLog,
      action,
      payload: { tenantId: deps.tenantId, ...payload },
    });

  return {
    async grantedScopes() {
      const data = await query(GRANTED_SCOPES);
      const scopes = asRecord(data["currentAppInstallation"])?.["accessScopes"];
      if (!Array.isArray(scopes)) throw new ShopifyFunctionAdminError("invalid_response");
      return scopes.flatMap((scope) => {
        const handle = asRecord(scope)?.["handle"];
        return typeof handle === "string" ? [handle] : [];
      });
    },

    async listDiscounts() {
      const found: ShopifyDiscountNode[] = [];
      schedules.clear();
      let cursor: string | null = null;
      for (let page = 1; ; page++) {
        const { nodes, hasNextPage, endCursor } = connection(
          await query(LIST_DISCOUNTS, { cursor, query: AUTOMATIC_APP_DISCOUNT_SEARCH }),
          "discountNodes",
        );
        for (const raw of nodes) {
          const node = parseDiscountNode(raw);
          if (!node) continue;
          found.push(node);
          schedules.set(node.id, { status: node.status, startsAtMs: parseStartsAt(raw) });
        }
        if (!hasNextPage) return found;
        if (page >= MAX_DISCOUNT_PAGES) throw new ShopifyFunctionAdminError("pagination_exceeded");
        if (typeof endCursor !== "string" || !endCursor || endCursor === cursor) {
          throw new ShopifyFunctionAdminError("invalid_response");
        }
        cursor = endCursor;
      }
    },

    async createDiscount(config) {
      if (deps.shadowMode) {
        await shadowAction("reconcile-functions", {
          operation: "createDiscount",
          key: config.key,
          digest: config.manifest.digest,
        });
        return;
      }
      await mutate(
        CREATE_DISCOUNT,
        {
          automaticAppDiscount: {
            title: title(config),
            functionHandle: discountHandle,
            startsAt: now().toISOString(),
            discountClasses: config.discountClasses,
            combinesWith: config.combinesWith,
            metafields: [
              functionConfigMetafield(
                DISCOUNT_CONFIG_METAFIELD_KEY,
                discountFunctionConfiguration(config.manifest),
              ),
            ],
          },
        },
        "discountAutomaticAppCreate",
      );
    },

    async updateDiscount(config) {
      if (deps.shadowMode) {
        await shadowAction("reconcile-functions", {
          operation: "updateDiscount",
          id: config.id,
          key: config.key,
          digest: config.manifest.digest,
        });
        return;
      }
      // The manifest goes first: a reactivated discount must never run with the stale one.
      await setConfig(
        config.id,
        DISCOUNT_CONFIG_METAFIELD_KEY,
        discountFunctionConfiguration(config.manifest),
      );
      // `endsAt: null` alone leaves a SCHEDULED discount waiting for its future start, so the reconciler would see it
      // as drifted on every pass. Starting it now moves it to ACTIVE. A node this port never listed gets the same
      // treatment, since the update's whole purpose is a discount that is live now.
      const startNow = !schedules.has(config.id) || notStarted(config.id, undefined);
      const nowIso = now().toISOString();
      await mutate(
        UPDATE_DISCOUNT,
        {
          id: config.id,
          automaticAppDiscount: {
            title: title(config),
            discountClasses: config.discountClasses,
            combinesWith: config.combinesWith,
            ...(startNow ? { startsAt: nowIso } : {}),
            endsAt: null,
          },
        },
        "discountAutomaticAppUpdate",
      );
      schedules.set(config.id, {
        status: "ACTIVE",
        startsAtMs: startNow ? Date.parse(nowIso) : schedules.get(config.id)?.startsAtMs,
      });
    },

    async expireDiscount(node) {
      if (deps.shadowMode) {
        await shadowAction("reconcile-functions", {
          operation: "expireDiscount",
          id: node.id,
          key: node.key,
        });
        return;
      }
      // Shopify refuses `endsAt` before `startsAt`, so a not-yet-started discount is started and ended at once.
      const nowIso = now().toISOString();
      const startNow = notStarted(node.id, node.status);
      await mutate(
        UPDATE_DISCOUNT,
        {
          id: node.id,
          automaticAppDiscount: startNow
            ? { startsAt: nowIso, endsAt: nowIso }
            : { endsAt: nowIso },
        },
        "discountAutomaticAppUpdate",
      );
      schedules.set(node.id, {
        status: "EXPIRED",
        startsAtMs: startNow ? Date.parse(nowIso) : schedules.get(node.id)?.startsAtMs,
      });
    },

    async listCartTransforms() {
      const { nodes, hasNextPage } = connection(
        await query(LIST_CART_TRANSFORMS),
        "cartTransforms",
      );
      if (hasNextPage) throw new ShopifyFunctionAdminError("pagination_exceeded");
      return nodes.flatMap((raw) => {
        const node = parseCartTransformNode(raw);
        return node ? [node] : [];
      });
    },

    async createCartTransform(manifest: CartTransformManifest) {
      if (deps.shadowMode) {
        await shadowAction("reconcile-functions", {
          operation: "createCartTransform",
          digest: manifest.digest,
        });
        return;
      }
      await mutate(
        CREATE_CART_TRANSFORM,
        {
          functionHandle: transformHandle,
          blockOnFailure: false,
          metafields: [functionConfigMetafield(CART_TRANSFORM_CONFIG_METAFIELD_KEY, manifest)],
        },
        "cartTransformCreate",
      );
    },

    async updateCartTransform(id, manifest) {
      if (deps.shadowMode) {
        await shadowAction("reconcile-functions", {
          operation: "updateCartTransform",
          id,
          digest: manifest.digest,
        });
        return;
      }
      await setConfig(id, CART_TRANSFORM_CONFIG_METAFIELD_KEY, manifest);
    },

    async deleteCartTransform(id) {
      if (deps.shadowMode) {
        await shadowAction("reconcile-functions", {
          operation: "deleteCartTransform",
          id,
        });
        return;
      }
      await mutate(DELETE_CART_TRANSFORM, { id }, "cartTransformDelete");
    },
  };
}

export type ShopifyFunctionsReconcilerDeps = Omit<ShopifyFunctionAdminPortDeps, "tenantId">;

export interface ShopifyFunctionsReconcileInput {
  readonly tenantId: string;
  readonly profile: ReconcileProfileFunctionsInput["profile"];
  readonly dryRun: boolean;
}

export type ShopifyFunctionsReconcileResult =
  FunctionReconcileSummary | { readonly skipped: "non_shopify_host"; readonly dryRun: boolean };

/**
 * The `reconcileFunctions` hook for the config routes. An unknown tenant fails the apply; a tenant on another host
 * is skipped, since its functions are reconciled there.
 */
export function createShopifyFunctionsReconciler(
  deps: ShopifyFunctionsReconcilerDeps,
): (input: ShopifyFunctionsReconcileInput) => Promise<ShopifyFunctionsReconcileResult> {
  return async ({ tenantId, profile, dryRun }) => {
    const grant = await deps.resolveGrant(tenantId);
    if (grant === undefined) throw new ShopifyFunctionAdminError("unknown_tenant");
    const effectiveDryRun = deps.shadowMode ? true : dryRun;
    if (grant.host.id !== "shopify") {
      return { skipped: "non_shopify_host", dryRun: effectiveDryRun };
    }
    const summary = await reconcileProfileFunctions({
      profile,
      hostPort: createShopifyFunctionAdminPort({ ...deps, tenantId }),
      dryRun: effectiveDryRun,
    });
    if (deps.shadowMode) {
      await postConvertShadowAction({
        sinkUrl: deps.shadowSinkUrl,
        fetchImpl: deps.shadowFetch,
        log: deps.shadowLog,
        action: "reconcile-functions",
        payload: {
          tenantId,
          requestedDryRun: dryRun,
          effectiveDryRun: true,
          summary,
        },
      });
    }
    return summary;
  };
}
