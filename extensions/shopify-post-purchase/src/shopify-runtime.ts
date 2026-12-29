// Shopify post-purchase binding: `extend` registration, Shopify `inputData` mapping, and a Remote UI render.
// Web APIs only. Requests carry Shopify's signed `inputData.token` as the bearer; the extension holds no secret.
import { parseApiOrigin } from "./api-origin.ts";
import {
  createPostPurchaseClient,
  createPostPurchaseController,
  handleShouldRender,
  type EvaluationContext,
  type InputData,
  type PostPurchaseClient,
  type PostPurchaseState,
  type StoredStep,
} from "./controller.ts";

export interface ShopifyPostPurchaseConfig {
  readonly apiBaseUrl: string;
  /**
   * Pins every request to one tenant. Omit it for a bundle shared by every installed shop: the API then resolves the
   * tenant from the shop in Shopify's signed input token.
   */
  readonly tenantId?: string | undefined;
  readonly funnelKey?: string | undefined;
  readonly fetch?: typeof fetch | undefined;
  /** Per-request network budget in ms; defaults to `SHOPIFY_WORKER_NETWORK_TIMEOUT_MS`. */
  readonly timeoutMs?: number | undefined;
}

/**
 * The network budget per request inside Shopify's worker. `ShouldRender` has about 3 s; a buyer on mobile with a cold
 * TLS handshake, a CORS preflight and a live catalog lookup can legitimately take 900-1800 ms, which the controller's
 * 800 ms default would silently turn into no post-purchase page.
 */
export const SHOPIFY_WORKER_NETWORK_TIMEOUT_MS = 2500;

export interface ShopifyPostPurchaseClientOptions {
  readonly apiBaseUrl: string;
  readonly token: string;
  readonly fetch?: typeof fetch | undefined;
}

const SAFE_TOKEN_RE = /^[A-Za-z0-9_.-]{1,8192}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,127}$/i;
const DECIMAL_RE = /^(\d{1,16})(?:\.(\d{1,30}))?$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const ORDER_ID_RE = /^(?:[1-9]\d{0,19}|gid:\/\/shopify\/Order\/[1-9]\d{0,19})$/;

/** A client whose every call carries Shopify's signed post-purchase input token. */
export function createShopifyPostPurchaseClient(
  options: ShopifyPostPurchaseClientOptions,
): PostPurchaseClient {
  if (!SAFE_TOKEN_RE.test(options.token)) throw new Error("Invalid Shopify input token");
  return createPostPurchaseClient(
    options.apiBaseUrl,
    async () => ({ Authorization: "Bearer " + options.token }),
    options.fetch ?? fetch,
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * ISO 4217 Table A.1 codes and minor-unit exponents, identical to `packages/config/src/currency.ts` and
 * `crates/convert-kernel/src/shopify_abi.rs`. Static so membership never depends on the worker's `Intl` support:
 * `Intl.NumberFormat` accepts any well-formed code (`ZZZ`), and `Intl.supportedValuesOf` is not in every runtime.
 */
const ISO_CURRENCIES =
  "AEDAFNALLAMDANGAOAARSAUDAWGAZNBAMBBDBDTBGNBHDBIFBMDBNDBOBBRLBSDBTNBWPBYNBZDCADCDFCHFCLFCLPCNYCOPCRCCUCCUPCVECZKDJFDKKDOPDZDEGPERNETBEURFJDFKPGBPGELGHSGIPGMDGNFGTQGYDHKDHNLHRKHTGHUFIDRILSINRIQDIRRISKJMDJODJPYKESKGSKHRKMFKPWKRWKWDKYDKZTLAKLBPLKRLRDLSLLYDMADMDLMGAMKDMMKMNTMOPMRUMURMVRMWKMXNMYRMZNNADNGNNIONOKNPRNZDOMRPABPENPGKPHPPKRPLNPYGQARRONRSDRUBRWFSARSBDSCRSDGSEKSGDSHPSLESLLSOSSRDSSPSTNSVCSYPSZLTHBTJSTMTTNDTOPTRYTTDTWDTZSUAHUGXUSDUYIUYUUYWUZSVESVNDVUVWSTXAFXCDXCGXDRXOFXPFXSUYERZARZMWZWGZWL";
const ISO_DIGITS =
  "222222222222223022222222222240222222202222222222222202222222222320230222020322222223222222222222222222223222222022220222222222222222222232222220202422002022200222222";

const ISO_CURRENCY_DIGITS: ReadonlyMap<string, number> = new Map(
  Array.from({ length: ISO_CURRENCIES.length / 3 }, (_, i) => [
    ISO_CURRENCIES.slice(i * 3, i * 3 + 3),
    Number(ISO_DIGITS[i]),
  ]),
);

/** The 165 ISO 4217 Table A.1 currency codes. */
export const VALID_ISO_CURRENCIES: ReadonlySet<string> = new Set(ISO_CURRENCY_DIGITS.keys());

/** Minor-unit digits for an ISO 4217 Table A.1 code; undefined for anything else, `ZZZ` and `usd` included. */
function minorDigits(currencyCode: unknown): number | undefined {
  return typeof currencyCode === "string" ? ISO_CURRENCY_DIGITS.get(currencyCode) : undefined;
}

/** Integer-string conversion to minor units (JPY 0, USD 2, KWD 3 digits), rounding half up past the minor unit. */
function toMinorUnits(amount: unknown, currencyCode: string): number | undefined {
  const digits = minorDigits(currencyCode);
  const decimal =
    typeof amount === "number" && Number.isFinite(amount)
      ? String(amount)
      : typeof amount === "string"
        ? amount.trim()
        : "";
  const match = DECIMAL_RE.exec(decimal);
  if (digits === undefined || !match) return undefined;
  const whole = match[1]!;
  const frac = match[2] ?? "";
  const extra = frac.slice(digits);
  const kept = frac.slice(0, digits).padEnd(digits, "0");
  let minor = BigInt(whole) * 10n ** BigInt(digits) + BigInt(kept === "" ? "0" : kept);
  if (extra !== "" && extra.charCodeAt(0) >= 53) minor += 1n;
  return minor <= MAX_SAFE_BIGINT ? Number(minor) : undefined;
}

/** `shopMoney` with an ISO 4217 Table A.1 currency; the amount stays unknown until `toMinorUnits` checks its type. */
function shopMoney(set: unknown): { amount: unknown; currencyCode: string } | undefined {
  const money = isRecord(set) ? set["shopMoney"] : undefined;
  if (!isRecord(money)) return undefined;
  const currencyCode = money["currencyCode"];
  return typeof currencyCode === "string" && VALID_ISO_CURRENCIES.has(currencyCode)
    ? { amount: money["amount"], currencyCode }
    : undefined;
}

const NUMERIC_ID_RE = /^[1-9]\d{0,19}$/;

/**
 * Shopify post-purchase ids arrive as positive numbers; Convert's catalog keys on Admin GIDs. A number, a numeric
 * string or a complete `gid://shopify/{type}/{positive integer}` normalizes to the GID. Anything else, including an
 * empty or whitespace id and a bare `gid://shopify/{type}/` prefix, is undefined.
 */
function gid(type: "Product" | "ProductVariant", id: unknown): string | undefined {
  if (typeof id === "number") {
    return Number.isSafeInteger(id) && id > 0 ? `gid://shopify/${type}/${id}` : undefined;
  }
  if (typeof id !== "string") return undefined;
  const prefix = `gid://shopify/${type}/`;
  const numeric = id.startsWith(prefix) ? id.slice(prefix.length) : id;
  return NUMERIC_ID_RE.test(numeric) ? prefix + numeric : undefined;
}

type CartLine = EvaluationContext["cart"]["lines"][number];

/** One purchased line with its discounted merchandise total in shop minor units, or undefined if any part is unusable. */
function purchaseLine(
  item: unknown,
  lineId: string,
): { line: CartLine; totalMinor: number; currencyCode: string } | undefined {
  if (!isRecord(item) || !isRecord(item["product"])) return undefined;
  const product = item["product"];
  const variant = isRecord(product["variant"]) ? product["variant"] : undefined;
  const productId = gid("Product", product["id"]);
  const variantId = gid("ProductVariant", variant?.["id"]);
  const quantity = item["quantity"];
  // `totalPriceSet.shopMoney` is the line's merchandise total after line discounts, before order tax and shipping.
  // A line without it cannot be priced, and guessing from list price would overstate the subtotal.
  const money = shopMoney(item["totalPriceSet"]);
  const totalMinor = money ? toMinorUnits(money.amount, money.currencyCode) : undefined;
  if (
    !productId ||
    !variantId ||
    typeof quantity !== "number" ||
    !Number.isSafeInteger(quantity) ||
    quantity <= 0 ||
    !money ||
    totalMinor === undefined
  ) {
    return undefined;
  }
  return {
    line: {
      lineId,
      productId,
      variantId,
      quantity,
      unitPriceCents: Math.round(totalMinor / quantity),
    },
    totalMinor,
    currencyCode: money.currencyCode,
  };
}

/**
 * The order id a caller put on `initialPurchase` as `orderId` or `order_id`: a positive integer or Shopify Order GID.
 * Shopify itself sends only the checkout `referenceId`; orders/create then links that reference to its order.
 * Anything else is ignored, never sent.
 */
function initialPurchaseOrderId(initialPurchase: Record<string, unknown>): string | undefined {
  for (const raw of [initialPurchase["orderId"], initialPurchase["order_id"]]) {
    const text =
      typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0
        ? String(raw)
        : typeof raw === "string"
          ? raw
          : undefined;
    if (text !== undefined && ORDER_ID_RE.test(text)) return text;
  }
  return undefined;
}

/**
 * Shopify's `inputData` plus Convert's optional tenant and funnel, as the `InputData` the controller runs on.
 * Undefined when anything required is missing or a configured tenant is not a UUID, so the extension declines.
 *
 * Every line must parse: one dropped line would skew product eligibility and the subtotal. The subtotal is the sum
 * of the lines' discounted merchandise totals, never `initialPurchase.totalPriceSet`, which includes tax and shipping.
 */
export function mapShopifyPostPurchaseInput(
  rawInput: unknown,
  config: Pick<ShopifyPostPurchaseConfig, "tenantId" | "funnelKey">,
): InputData | undefined {
  if (!isRecord(rawInput)) return undefined;
  if (config.tenantId !== undefined && !UUID_RE.test(config.tenantId)) return undefined;
  if (config.funnelKey !== undefined && !KEY_RE.test(config.funnelKey)) return undefined;
  const { token, initialPurchase } = rawInput;
  if (typeof token !== "string" || !SAFE_TOKEN_RE.test(token) || !isRecord(initialPurchase)) {
    return undefined;
  }
  const referenceId = initialPurchase["referenceId"];
  if (typeof referenceId !== "string" || !referenceId) return undefined;

  // A completed purchase has at least one line; a missing, non-array or empty list is unusable.
  const items = initialPurchase["lineItems"];
  if (!Array.isArray(items) || items.length === 0) return undefined;
  const lines: CartLine[] = [];
  let currencyCode: string | undefined;
  let subtotalCents = 0;
  for (const [index, item] of items.entries()) {
    const parsed = purchaseLine(item, `${referenceId}:${index}`);
    if (!parsed) return undefined;
    if (currencyCode !== undefined && parsed.currencyCode !== currencyCode) return undefined;
    currencyCode = parsed.currencyCode;
    subtotalCents += parsed.totalMinor;
    if (!Number.isSafeInteger(subtotalCents)) return undefined;
    lines.push(parsed.line);
  }
  if (currencyCode === undefined) return undefined;
  // The order total is not used for the subtotal, but a shop currency that disagrees with the lines is inconsistent.
  const total = initialPurchase["totalPriceSet"];
  if (total !== undefined && shopMoney(total)?.currencyCode !== currencyCode) return undefined;

  const country = initialPurchase["destinationCountryCode"];
  const orderId = initialPurchaseOrderId(initialPurchase);
  return {
    ...(config.tenantId !== undefined ? { tenantId: config.tenantId.toLowerCase() } : {}),
    ...(orderId !== undefined ? { orderId } : {}),
    ...(config.funnelKey ? { funnelKey: config.funnelKey } : {}),
    initialPurchase: { referenceId },
    token,
    context: {
      cart: { currencyCode, subtotalCents, lines },
      ...(typeof country === "string" && /^[A-Z]{2}$/.test(country)
        ? { countryCode: country }
        : {}),
    },
  };
}

/** The slice of Shopify's Remote UI root the render uses. */
export interface RemoteComponent {
  appendChild(child: RemoteComponent | RemoteText): void;
}
export type RemoteText = object;
export interface RemoteRoot {
  readonly children: readonly unknown[];
  createComponent(type: string, props?: Record<string, unknown>): RemoteComponent;
  createText(text: string): RemoteText;
  appendChild(child: RemoteComponent): void;
  removeChild(child: never): void;
  mount?(): void | Promise<void>;
}

type Changeset = Parameters<typeof createPostPurchaseController>[0];
type ControllerDeps = Parameters<typeof createPostPurchaseController<OutstandingCharge>>[0];

export interface ShopifyRenderApi {
  readonly inputData: unknown;
  readonly storage: { readonly initialData?: unknown };
  readonly calculateChangeset: Changeset["calculateChangeset"];
  readonly applyChangeset: Changeset["applyChangeset"];
  readonly done: () => void | Promise<void>;
}

export interface ShopifyShouldRenderApi {
  readonly inputData: unknown;
  readonly storage: { update(data: StoredStep): Promise<void> };
}

export type ShopifyExtend = (target: string, handler: (...args: never[]) => unknown) => unknown;

function validConfig(config: ShopifyPostPurchaseConfig): boolean {
  return parseApiOrigin(config.apiBaseUrl) !== undefined;
}

/**
 * The buyer-facing price. Only an ISO 4217 Table A.1 code is ever formatted; when the runtime's `Intl.NumberFormat`
 * is missing or rejects the code, the exact `CODE major.minor` form is shown instead.
 */
function formatPrice(minor: number, currencyCode: string): string {
  const digits = minorDigits(currencyCode);
  if (digits === undefined || !VALID_ISO_CURRENCIES.has(currencyCode)) return "";
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: currencyCode,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(minor / 10 ** digits);
  } catch {
    const text = String(minor).padStart(digits + 1, "0");
    const major = text.slice(0, text.length - digits);
    return digits === 0
      ? `${currencyCode} ${major}`
      : `${currencyCode} ${major}.${text.slice(-digits)}`;
  }
}

/** What the buyer is actually charged for the offer, from Shopify's own changeset calculation. */
export interface OutstandingCharge {
  readonly amountMinor: number;
  readonly currencyCode: string;
  readonly formatted: string;
}

/** Exact minor units: digits past the currency's minor unit must be zeros, so nothing is ever rounded. */
function exactMinorUnits(amount: string, currencyCode: string): number | undefined {
  const digits = minorDigits(currencyCode);
  const match = DECIMAL_RE.exec(amount);
  if (digits === undefined || !match) return undefined;
  const whole = match[1]!;
  const frac = match[2] ?? "";
  if (/[^0]/.test(frac.slice(digits))) return undefined;
  const kept = frac.slice(0, digits).padEnd(digits, "0");
  const minor = BigInt(whole) * 10n ** BigInt(digits) + BigInt(kept === "" ? "0" : kept);
  return minor <= MAX_SAFE_BIGINT ? Number(minor) : undefined;
}

/**
 * `calculatedPurchase.totalOutstandingSet.presentmentMoney`: the amount Shopify will charge for the changeset in the
 * buyer's currency, tax, shipping and conversion included. Undefined when missing or not exactly representable.
 */
export function parseOutstandingCharge(calculatedPurchase: unknown): OutstandingCharge | undefined {
  const outstanding = isRecord(calculatedPurchase)
    ? calculatedPurchase["totalOutstandingSet"]
    : undefined;
  const money = isRecord(outstanding) ? outstanding["presentmentMoney"] : undefined;
  if (!isRecord(money)) return undefined;
  const { amount, currencyCode } = money;
  if (typeof amount !== "string" || typeof currencyCode !== "string") return undefined;
  if (!VALID_ISO_CURRENCIES.has(currencyCode)) return undefined;
  const amountMinor = exactMinorUnits(amount, currencyCode);
  if (amountMinor === undefined) return undefined;
  const formatted = formatPrice(amountMinor, currencyCode);
  return formatted ? { amountMinor, currencyCode, formatted } : undefined;
}

function text(root: RemoteRoot, type: string, props: Record<string, unknown>, value: string) {
  const node = root.createComponent(type, props);
  node.appendChild(root.createText(value));
  return node;
}

function offerLabel(input: unknown, variantId: string): string {
  const id = gid("ProductVariant", variantId);
  const purchase = isRecord(input) ? input["initialPurchase"] : undefined;
  const items = isRecord(purchase) ? purchase["lineItems"] : undefined;
  if (id && Array.isArray(items)) {
    for (const item of items) {
      const product = isRecord(item) ? item["product"] : undefined;
      if (!isRecord(product)) continue;
      const variant = product["variant"];
      if (!isRecord(variant) || gid("ProductVariant", variant["id"]) !== id) continue;
      const title = product["title"];
      const option = variant["title"];
      if (typeof title !== "string" || !title.trim()) continue;
      return typeof option === "string" && option.trim() && option !== "Default Title"
        ? `${title.trim()} · ${option.trim()}`
        : title.trim();
    }
  }
  return `Variant ID ${variantId.replace(/^gid:\/\/shopify\/ProductVariant\//, "")}`;
}

/**
 * The catalog amount identifies the offer. Only Shopify's calculated outstanding charge enables acceptance.
 */
function renderState(
  root: RemoteRoot,
  state: PostPurchaseState<OutstandingCharge>,
  charge: OutstandingCharge | undefined,
  actions: { accept(): void; decline(): void },
  input: unknown,
): void {
  while (root.children.length > 0) root.removeChild(root.children[0] as never);
  if (state.kind === "done") return;
  const { step } = state;
  const busy = state.kind !== "ready" || charge === undefined;
  const stack = root.createComponent("BlockStack", { spacing: "loose" });
  stack.appendChild(text(root, "Heading", {}, step.heading));
  if (step.body) stack.appendChild(text(root, "Text", {}, step.body));
  const { variantId, unitPriceCents, currencyCode } = step.offer;
  const price = formatPrice(unitPriceCents, currencyCode);
  stack.appendChild(text(root, "Text", {}, offerLabel(input, variantId)));
  if (price) {
    const catalog = price.includes(currencyCode) ? price : `${price} ${currencyCode}`;
    stack.appendChild(text(root, "Text", {}, `Catalog price ${catalog}`));
  }
  if (state.kind === "calculating")
    stack.appendChild(text(root, "Text", {}, "• Calculating total…"));
  const total = root.createComponent("Layout", { sizes: ["fill", "auto"], spacing: "base" });
  total.appendChild(text(root, "Text", {}, "Additional charge"));
  total.appendChild(text(root, "Text", { emphasized: true }, charge?.formatted ?? "–"));
  stack.appendChild(total);
  stack.appendChild(
    text(
      root,
      "Button",
      { onPress: actions.accept, submit: true, loading: busy, disabled: busy },
      state.kind === "submitting" && state.action === "accept"
        ? "Adding to order…"
        : step.acceptLabel,
    ),
  );
  stack.appendChild(
    text(
      root,
      "Button",
      { onPress: actions.decline, subdued: true, disabled: busy },
      step.declineLabel,
    ),
  );
  root.appendChild(stack);
}

/** Picks the config for one call from Shopify's `inputData`; undefined declines to render. */
export type ShopifyPostPurchaseConfigResolver = (
  inputData: unknown,
) => ShopifyPostPurchaseConfig | undefined;

export interface ShopifyPostPurchaseHandlers {
  readonly shouldRender: (api: ShopifyShouldRenderApi) => Promise<{ render: boolean }>;
  readonly render: (root: RemoteRoot, api: ShopifyRenderApi) => Promise<void>;
}

/** The two post-purchase target handlers, independent of how they are registered. Neither ever throws. */
export function createPostPurchaseHandlers(
  configOrResolver: ShopifyPostPurchaseConfig | ShopifyPostPurchaseConfigResolver,
): ShopifyPostPurchaseHandlers {
  const resolve: ShopifyPostPurchaseConfigResolver =
    typeof configOrResolver === "function" ? configOrResolver : () => configOrResolver;
  const configFor = (inputData: unknown): ShopifyPostPurchaseConfig | undefined => {
    try {
      const config = resolve(inputData);
      return config !== undefined && validConfig(config) ? config : undefined;
    } catch {
      return undefined;
    }
  };
  const timeoutFor = (config: ShopifyPostPurchaseConfig) =>
    config.timeoutMs ?? SHOPIFY_WORKER_NETWORK_TIMEOUT_MS;
  const clientFor = (config: ShopifyPostPurchaseConfig, input: InputData) =>
    createShopifyPostPurchaseClient({
      apiBaseUrl: config.apiBaseUrl,
      token: input.token,
      fetch: config.fetch,
    });

  async function shouldRender({ inputData, storage }: ShopifyShouldRenderApi) {
    try {
      const config = configFor(inputData);
      const input = config ? mapShopifyPostPurchaseInput(inputData, config) : undefined;
      if (!config || !input) return { render: false };
      return await handleShouldRender(input, storage, clientFor(config, input), {
        timeoutMs: timeoutFor(config),
      });
    } catch {
      return { render: false };
    }
  }

  async function render(root: RemoteRoot, api: ShopifyRenderApi): Promise<void> {
    const config = configFor(api.inputData);
    const input = config ? mapShopifyPostPurchaseInput(api.inputData, config) : undefined;
    const initial = api.storage.initialData as StoredStep | undefined;
    if (!config || !input || !isRecord(initial)) {
      try {
        await api.done();
      } catch {
        // Nothing else to do: the buyer is already past payment.
      }
      return;
    }
    // A changeset Shopify could not price in the buyer's currency is treated as unprocessed, so the controller
    // finishes and the buyer can never accept an amount they were not shown.
    const calculateChangeset: ControllerDeps["calculateChangeset"] = async (request) => {
      const result = await api.calculateChangeset(request);
      if (result.status !== "processed") return { status: "unprocessed" };
      const charge = parseOutstandingCharge(result.calculatedPurchase);
      return charge
        ? { status: "processed", calculatedPurchase: charge }
        : { status: "unprocessed" };
    };
    const controller = createPostPurchaseController<OutstandingCharge>({
      inputData: input,
      initialData: initial,
      client: clientFor(config, input),
      calculateChangeset,
      applyChangeset: api.applyChangeset,
      done: api.done,
      timeoutMs: timeoutFor(config),
    });
    let shown: { step: StoredStep; charge: OutstandingCharge } | undefined;
    const draw = () => {
      const state = controller.state;
      if (state.kind === "ready") shown = { step: state.step, charge: state.calculatedPurchase };
      const charge = state.kind !== "done" && shown?.step === state.step ? shown.charge : undefined;
      renderState(root, state, charge, actions, api.inputData);
    };
    const settle = (work: Promise<void>) => {
      draw();
      void work.then(draw, draw);
    };
    const actions = {
      accept: () => settle(controller.accept()),
      decline: () => settle(controller.decline()),
    };
    draw();
    await root.mount?.();
    await controller.ready;
    draw();
  }

  return { shouldRender, render };
}

/**
 * Registers both post-purchase targets with Shopify's `extend`. Every failure path declines to render or finishes,
 * so the buyer always reaches the thank-you page.
 */
export function registerPostPurchaseExtension(
  extend: ShopifyExtend,
  configOrResolver: ShopifyPostPurchaseConfig | ShopifyPostPurchaseConfigResolver,
): void {
  const handlers = createPostPurchaseHandlers(configOrResolver);
  extend("Checkout::PostPurchase::ShouldRender", handlers.shouldRender as never);
  extend("Checkout::PostPurchase::Render", handlers.render as never);
}
