// Shopify CLI's `checkout_post_purchase` worker entry: the CLI discovers `src/index.{js,jsx,ts,tsx}`, and
// `shopify.extension.toml` points both targets here. Web APIs only: no Node, database or server import may reach it.
//
// Loading this module inside Shopify's post-purchase worker registers both targets through `globalThis.extend`.
// The same handlers are also exported by name, so explicit target exports work too. Configuration comes from the
// per-call `inputData.extension.config`, else the build-time `__ARCHWAY_CONVERT_POST_PURCHASE_CONFIG__` global.
// Anything missing or unsafe declines to render (`{ render: false }`) or finishes (`done()`), never throws.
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

/** The global a bundler or the worker host sets with `{ apiBaseUrl, tenantId, funnelKey? }`. */
export const POST_PURCHASE_CONFIG_GLOBAL = "__ARCHWAY_CONVERT_POST_PURCHASE_CONFIG__";

/** The slice of the worker's global scope this entry reads. */
export interface PostPurchaseWorkerRuntime {
  readonly extend?: unknown;
  readonly [POST_PURCHASE_CONFIG_GLOBAL]?: unknown;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,127}$/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `{ apiBaseUrl, tenantId, funnelKey? }` with an `https:` API and no credentials in it, or undefined. */
export function parsePostPurchaseConfig(raw: unknown): ShopifyPostPurchaseConfig | undefined {
  if (!isRecord(raw)) return undefined;
  const { apiBaseUrl, tenantId, funnelKey } = raw;
  if (typeof apiBaseUrl !== "string" || !URL.canParse(apiBaseUrl)) return undefined;
  const url = new URL(apiBaseUrl);
  if (url.protocol !== "https:" || url.username || url.password) return undefined;
  if (typeof tenantId !== "string" || !UUID_RE.test(tenantId)) return undefined;
  if (funnelKey !== undefined && (typeof funnelKey !== "string" || !KEY_RE.test(funnelKey))) {
    return undefined;
  }
  return { apiBaseUrl, tenantId, ...(funnelKey !== undefined ? { funnelKey } : {}) };
}

/**
 * The config for one call. A per-call `inputData.extension.config` wins and, when present, must be valid on its own;
 * otherwise the runtime global is used. Never throws; undefined means decline.
 */
export function resolvePostPurchaseRuntimeConfig(
  inputData: unknown,
  runtime: PostPurchaseWorkerRuntime = globalThis as PostPurchaseWorkerRuntime,
): ShopifyPostPurchaseConfig | undefined {
  try {
    const extension = isRecord(inputData) ? inputData["extension"] : undefined;
    const perCall = isRecord(extension) ? extension["config"] : undefined;
    if (perCall !== undefined) return parsePostPurchaseConfig(perCall);
    return parsePostPurchaseConfig(runtime[POST_PURCHASE_CONFIG_GLOBAL]);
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

/**
 * Registers both targets with the runtime's `extend` when it has one. Returns whether it registered; outside the
 * worker (tests, bundlers, Node) there is no `extend` and this is a no-op.
 */
export function bootPostPurchaseWorker(
  runtime: PostPurchaseWorkerRuntime = globalThis as PostPurchaseWorkerRuntime,
): boolean {
  const extend = runtime.extend;
  if (typeof extend !== "function") return false;
  registerPostPurchaseExtension(extend as ShopifyExtend, (inputData) =>
    resolvePostPurchaseRuntimeConfig(inputData, runtime),
  );
  return true;
}

bootPostPurchaseWorker();
