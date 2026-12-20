// Shopify CLI's `checkout_post_purchase` worker entry: the CLI discovers `src/index.{js,jsx,ts,tsx}`, and
// `shopify.extension.toml` points both targets here. Web APIs only: no Node, database or server import may reach it.
//
// Loading this module inside Shopify's post-purchase worker registers both targets through `globalThis.shopify.extend`
// (falling back to a top-level `globalThis.extend`).
// The same handlers are also exported by name, so explicit target exports work too. Configuration comes from the
// per-call `inputData.extension.config`, else the `__ARCHWAY_CONVERT_POST_PURCHASE_CONFIG__` global, else the API
// origin Shopify CLI inlines from `ARCHWAY_CONVERT_API_BASE_URL` at build time. That build-time origin, when set, pins
// every request: a config naming any other origin declines. A `checkout_post_purchase` extension has no merchant
// settings, so the bundle normally carries no tenant: the API resolves it from the shop in Shopify's signed input
// token. Anything missing or unsafe declines to render (`{ render: false }`) or finishes (`done()`).
import { parseApiOrigin } from "./api-origin.ts";
import {
  createPostPurchaseHandlers,
  registerPostPurchaseExtension,
  type RemoteRoot,
  type ShopifyExtend,
  type ShopifyPostPurchaseConfig,
  type ShopifyRenderApi,
  type ShopifyShouldRenderApi,
} from "./shopify-runtime.ts";

export * from "./controller.ts";
export * from "./shopify-runtime.ts";

/** The global a bundler or the worker host sets with `{ apiBaseUrl, tenantId?, funnelKey? }`. */
export const POST_PURCHASE_CONFIG_GLOBAL = "__ARCHWAY_CONVERT_POST_PURCHASE_CONFIG__";

/** The slice of the worker's global scope this entry reads. */
export interface PostPurchaseWorkerRuntime {
  /** Shopify's live post-purchase worker exposes `extend` here (`self.shopify.extend`). */
  readonly shopify?: { readonly extend?: unknown } | undefined;
  /** A top-level `extend`, kept for hosts and harnesses that install one. */
  readonly extend?: unknown;
  readonly [POST_PURCHASE_CONFIG_GLOBAL]?: unknown;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,127}$/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `{ apiBaseUrl, tenantId?, funnelKey? }` with `apiBaseUrl` normalized to its exact `https:` origin on a public DNS
 * name (no credentials, IP literal or `localhost`, `.local` or `.internal` host), or undefined. A `tenantId` that is
 * present must be a UUID.
 */
export function parsePostPurchaseConfig(raw: unknown): ShopifyPostPurchaseConfig | undefined {
  if (!isRecord(raw)) return undefined;
  const { tenantId, funnelKey } = raw;
  const apiBaseUrl = parseApiOrigin(raw["apiBaseUrl"]);
  if (apiBaseUrl === undefined) return undefined;
  if (tenantId !== undefined && (typeof tenantId !== "string" || !UUID_RE.test(tenantId))) {
    return undefined;
  }
  if (funnelKey !== undefined && (typeof funnelKey !== "string" || !KEY_RE.test(funnelKey))) {
    return undefined;
  }
  return {
    apiBaseUrl,
    ...(tenantId !== undefined ? { tenantId } : {}),
    ...(funnelKey !== undefined ? { funnelKey } : {}),
  };
}

// Shopify CLI bundles with esbuild and `define`s `process.env.<NAME>` for the variables in the app's `.env` and
// environment, replacing that exact member expression with a string literal. This module-local declaration types
// the expression without pulling in Node typings; in the worker, where nothing was inlined and `process` does not
// exist, the ReferenceError is caught.
declare const process: {
  readonly env: { readonly ARCHWAY_CONVERT_API_BASE_URL?: string | undefined };
};

/** The API origin inlined at build time from `ARCHWAY_CONVERT_API_BASE_URL`, if any. Never throws. */
export function readBuildTimeApiBaseUrl(): string | undefined {
  try {
    const value: unknown = process.env.ARCHWAY_CONVERT_API_BASE_URL;
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The config for one call. A per-call `inputData.extension.config` wins, then the runtime global, then the
 * build-time API origin. A per-call or global config that is present must be valid on its own and never falls
 * through to the next source. A build-time origin, when set, pins the API: an unsafe one declines every call, and a
 * per-call or global config may add a tenant and funnel but declines if it names any other origin. Never throws;
 * undefined means decline.
 */
export function resolvePostPurchaseRuntimeConfig(
  inputData: unknown,
  runtime: PostPurchaseWorkerRuntime = globalThis as PostPurchaseWorkerRuntime,
  buildTimeApiBaseUrl: string | undefined = readBuildTimeApiBaseUrl(),
): ShopifyPostPurchaseConfig | undefined {
  try {
    const pinned = parseApiOrigin(buildTimeApiBaseUrl);
    if (buildTimeApiBaseUrl !== undefined && pinned === undefined) return undefined;
    const extension = isRecord(inputData) ? inputData["extension"] : undefined;
    const perCall = isRecord(extension) ? extension["config"] : undefined;
    const global = runtime[POST_PURCHASE_CONFIG_GLOBAL];
    const config =
      perCall !== undefined
        ? parsePostPurchaseConfig(perCall)
        : global !== undefined
          ? parsePostPurchaseConfig(global)
          : pinned === undefined
            ? undefined
            : { apiBaseUrl: pinned };
    return config && (pinned === undefined || config.apiBaseUrl === pinned) ? config : undefined;
  } catch {
    return undefined;
  }
}

const handlers = createPostPurchaseHandlers((inputData) =>
  resolvePostPurchaseRuntimeConfig(inputData),
);

/** `Checkout::PostPurchase::ShouldRender`. */
export async function shouldRenderHandler(
  api: ShopifyShouldRenderApi,
): Promise<{ render: boolean }> {
  return handlers.shouldRender(api);
}

/** `Checkout::PostPurchase::Render`. */
export async function renderHandler(root: RemoteRoot, api: ShopifyRenderApi): Promise<void> {
  return handlers.render(root, api);
}

/** `shopify.extend` bound to `shopify`, as `@shopify/post-purchase-ui-extensions` calls it, else a top-level `extend`. */
function resolveExtend(runtime: PostPurchaseWorkerRuntime): ShopifyExtend | undefined {
  const shopify: unknown = runtime.shopify;
  if (isRecord(shopify) && typeof shopify["extend"] === "function") {
    return (shopify["extend"] as ShopifyExtend).bind(shopify);
  }
  return typeof runtime.extend === "function" ? (runtime.extend as ShopifyExtend) : undefined;
}

/**
 * Registers both targets with the runtime's `shopify.extend` (Shopify's live worker) or top-level `extend`. Returns
 * whether it registered; outside the worker (tests, bundlers, Node) there is neither and this is a no-op.
 */
export function bootPostPurchaseWorker(
  runtime: PostPurchaseWorkerRuntime = globalThis as PostPurchaseWorkerRuntime,
): boolean {
  const extend = resolveExtend(runtime);
  if (extend === undefined) return false;
  registerPostPurchaseExtension(extend, (inputData) =>
    resolvePostPurchaseRuntimeConfig(inputData, runtime),
  );
  return true;
}

bootPostPurchaseWorker();
