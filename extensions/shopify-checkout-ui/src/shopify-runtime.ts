// Shopify 2026-10 checkout UI extension binding: the global `shopify` runtime object in, Polaris web components out.
// Web APIs only. The extension holds no provider key: requests carry Shopify's own session token.
import { parseApiOrigin } from "./api-origin.ts";
import { TIMEOUT_MS, type CheckoutClient } from "./client.ts";
import type { CartLine, RenderRequest, Surface, SurveyAnswer, SurveyOption } from "./contract.ts";
import {
  mountCheckoutBlocks,
  type BlockView,
  type CartChange,
  type CheckoutController,
} from "./controller.ts";

/** Present on Shopify signals that hydrate after mount (Order Status, Thank-You). */
export interface ShopifySubscribable<T> {
  readonly subscribe?: (listener: (value: T) => void) => (() => void) | void;
}

/** A Shopify target value: a 2026-10 signal (`.value`), an older subscribable (`.current`), or a plain value. */
export type ShopifySignal<T> =
  | ({ readonly value: T } & ShopifySubscribable<T>)
  | ({ readonly current: T } & ShopifySubscribable<T>)
  | T;

export interface ShopifyMoney {
  readonly amount: number | string;
  readonly currencyCode: string;
}

export interface ShopifyCartLine {
  readonly id: string;
  readonly quantity: number;
  readonly merchandise: { readonly id: string; readonly product?: { readonly id: string } };
  readonly cost?: { readonly totalAmount?: ShopifySignal<ShopifyMoney> };
  readonly attributes?: readonly { readonly key: string; readonly value: string }[];
}

export interface ShopifyCheckoutRuntimeApi {
  readonly settings?: ShopifySignal<Readonly<Record<string, unknown>>>;
  readonly lines?: ShopifySignal<readonly ShopifyCartLine[]>;
  readonly cost?: { readonly subtotalAmount?: ShopifySignal<ShopifyMoney> };
  readonly localization?: {
    readonly country?: ShopifySignal<{ readonly isoCode: string } | undefined>;
    readonly currency?: ShopifySignal<{ readonly isoCode: string } | undefined>;
  };
  readonly checkoutToken?: ShopifySignal<string | undefined>;
  readonly orderConfirmation?: ShopifySignal<
    { readonly order?: { readonly id: string }; readonly isFirstOrder?: boolean } | undefined
  >;
  readonly order?: ShopifySignal<{ readonly id: string } | undefined>;
  readonly shippingAddress?: ShopifySignal<
    { readonly countryCode?: string | undefined } | undefined
  >;
  readonly sessionToken?: { get(): Promise<string> };
  readonly applyCartLinesChange?: (change: CartChange) => Promise<{ type: "success" | "error" }>;
  /** What Shopify allows on this surface; Thank You, Order Status and some checkouts forbid cart edits. */
  readonly instructions?: ShopifySignal<
    | {
        readonly lines?: {
          readonly canAddCartLine?: boolean;
          readonly canUpdateCartLine?: boolean;
        };
      }
    | undefined
  >;
}

/** The DOM surface the extension sandbox provides. Text goes in through `textContent` only, never markup. */
export interface RuntimeElement {
  readonly firstChild: unknown;
  textContent: string | null;
  value?: unknown;
  values?: unknown;
  hidden?: boolean;
  setAttribute(name: string, value: string): void;
  appendChild(child: RuntimeElement): unknown;
  removeChild(child: never): unknown;
  addEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface RuntimeDocument {
  readonly body?: RuntimeElement | null;
  createElement(tag: string): RuntimeElement;
}

export interface ShopifyRenderInput {
  readonly apiBaseUrl: string;
  readonly request: RenderRequest;
}

export interface ShopifySessionClientOptions {
  readonly apiBaseUrl: string;
  readonly getSessionToken: () => Promise<string>;
  readonly fetch?: typeof fetch;
}

const SAFE_TOKEN_RE = /^[A-Za-z0-9_.-]{1,8192}$/;

function apiUrl(path: string, apiBaseUrl: string): URL {
  const origin = parseApiOrigin(apiBaseUrl);
  if (origin === undefined) throw new Error("Invalid API origin");
  const url = new URL(path, origin);
  if (url.origin !== origin) throw new Error("Invalid API origin");
  return url;
}

/** A `CheckoutClient` that authenticates each call with a fresh Shopify session token, inside the 800 ms budget. */
export function createShopifySessionClient(options: ShopifySessionClientOptions): CheckoutClient {
  async function post<T>(path: string, req: { tenantId: string }): Promise<T> {
    const abort = new AbortController();
    async function send(): Promise<T> {
      const url = apiUrl(path, options.apiBaseUrl);
      const token = await options.getSessionToken();
      abort.signal.throwIfAborted();
      if (typeof token !== "string" || !SAFE_TOKEN_RE.test(token)) {
        throw new Error("Invalid session token");
      }
      const response = await (options.fetch ?? fetch)(url, {
        method: "POST",
        body: JSON.stringify(req),
        redirect: "error",
        credentials: "omit",
        signal: abort.signal,
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
          "X-Archway-Tenant-Id": req.tenantId,
        },
      });
      if (!response.ok) throw new Error("Checkout request failed");
      return (await response.json()) as T;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error("Checkout deadline exceeded"));
      }, TIMEOUT_MS);
    });
    try {
      return await Promise.race([send(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    renderBlock: (req) => post("/v1/checkout-blocks/render", req),
    trackEvent: (req) => post("/v1/checkout-blocks/event", req),
    recordSurveyImpression: (req) => post("/v1/surveys/impression", req),
    async submitSurvey(req) {
      const result = await post<Record<string, unknown>>("/v1/surveys/submit", req);
      return { surveyKey: req.surveyKey, orderId: req.orderId, ...result } as Awaited<
        ReturnType<CheckoutClient["submitSurvey"]>
      >;
    },
    clarifySurvey: (req) => post("/v1/surveys/clarify", req),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads a signal, a subscribable or a plain value without assuming which one Shopify handed over. */
export function readSignal<T>(source: ShopifySignal<T> | undefined): T | undefined {
  if (isRecord(source)) {
    if ("value" in source) return source["value"] as T;
    if ("current" in source) return source["current"] as T;
  }
  return source as T | undefined;
}

const DECIMAL_RE = /^(\d{1,16})(?:\.(\d{1,30}))?$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * ISO 4217 Table A.1 codes and minor-unit exponents, identical to `packages/config/src/currency.ts`,
 * `extensions/shopify-post-purchase/src/shopify-runtime.ts` and `crates/convert-kernel/src/shopify_abi.rs`. Static
 * because `Intl.NumberFormat` reports display digits (0 for HUF, IQD, IDR, COP) and accepts any well-formed code.
 */
const ISO_CURRENCIES =
  "AEDAFNALLAMDANGAOAARSAUDAWGAZNBAMBBDBDTBGNBHDBIFBMDBNDBOBBRLBSDBTNBWPBYNBZDCADCDFCHFCLFCLPCNYCOPCRCCUCCUPCVECZKDJFDKKDOPDZDEGPERNETBEURFJDFKPGBPGELGHSGIPGMDGNFGTQGYDHKDHNLHRKHTGHUFIDRILSINRIQDIRRISKJMDJODJPYKESKGSKHRKMFKPWKRWKWDKYDKZTLAKLBPLKRLRDLSLLYDMADMDLMGAMKDMMKMNTMOPMRUMURMVRMWKMXNMYRMZNNADNGNNIONOKNPRNZDOMRPABPENPGKPHPPKRPLNPYGQARRONRSDRUBRWFSARSBDSCRSDGSEKSGDSHPSLESLLSOSSRDSSPSTNSVCSYPSZLTHBTJSTMTTNDTOPTRYTTDTWDTZSUAHUGXUSDUYIUYUUYWUZSVESVNDVUVWSTXAFXCDXCGXDRXOFXPFXSUYERZARZMWZWGZWL";
const ISO_DIGITS =
  "222222222222223022222222222240222222202222222222222202222222222320230222020322222223222222222222222222223222222022220222222222222222222232222220202422002022200222222";

/** The 165 ISO 4217 Table A.1 codes and their minor-unit digits. */
export const ISO_CURRENCY_DIGITS: ReadonlyMap<string, number> = new Map(
  Array.from({ length: ISO_CURRENCIES.length / 3 }, (_, i) => [
    ISO_CURRENCIES.slice(i * 3, i * 3 + 3),
    Number(ISO_DIGITS[i]),
  ]),
);

/** Minor-unit digits for an ISO 4217 Table A.1 code; undefined for anything else, `ZZZ` and `usd` included. */
function minorDigits(currencyCode: unknown): number | undefined {
  return typeof currencyCode === "string" ? ISO_CURRENCY_DIGITS.get(currencyCode) : undefined;
}

/**
 * A money amount in the currency's minor units, by integer string arithmetic: `"12.34" USD` is 1234, `"1500" JPY` is
 * 1500, `"1.234" KWD` is 1234. Digits past the minor unit round half up, so a binary float never drifts a cent.
 */
export function toMinorUnits(amount: unknown, currencyCode: unknown): number | undefined {
  if (typeof currencyCode !== "string" || !/^[A-Z]{3}$/.test(currencyCode)) return undefined;
  const digits = minorDigits(currencyCode);
  if (digits === undefined) return undefined;
  // Only a finite number or a string is an amount; null, objects and missing values never reach `.trim()`.
  const text =
    typeof amount === "number"
      ? Number.isFinite(amount)
        ? String(amount)
        : ""
      : typeof amount === "string"
        ? amount.trim()
        : "";
  const match = DECIMAL_RE.exec(text);
  if (!match) return undefined;
  const whole = match[1]!;
  const frac = match[2] ?? "";
  const extra = frac.slice(digits);
  const kept = frac.slice(0, digits).padEnd(digits, "0");
  let minor = BigInt(whole) * 10n ** BigInt(digits) + BigInt(kept === "" ? "0" : kept);
  if (extra !== "" && extra.charCodeAt(0) >= 53) minor += 1n;
  return minor <= MAX_SAFE_BIGINT ? Number(minor) : undefined;
}

function setting(settings: Record<string, unknown>, key: string): string | undefined {
  const value = settings[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const TENANT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLOT_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;

// Shopify CLI bundles with esbuild and `define`s `process.env.<NAME>` for the variables in the app's `.env` and
// environment, replacing that exact member expression with a string literal. This module-local declaration types
// the expression without pulling in Node typings; in the worker, where nothing was inlined and `process` does not
// exist, the ReferenceError is caught.
declare const process: {
  readonly env: { readonly ARCHWAY_CONVERT_API_BASE_URL?: string | undefined };
};

/**
 * The API origin inlined at build time from `ARCHWAY_CONVERT_API_BASE_URL`, if any. Never throws. Merchants cannot
 * edit it: the extension exposes no API origin setting, so a merchant cannot point session tokens at another host.
 */
export function readBuildTimeApiBaseUrl(): string | undefined {
  try {
    const value: unknown = process.env.ARCHWAY_CONVERT_API_BASE_URL;
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A complete Shopify GID of `type`: `gid://shopify/{type}/{id}`, with an optional `?key=value` suffix as on cart
 * lines. Non-strings, empty or whitespace ids, another resource type and a bare `gid://shopify/{type}/` are undefined.
 */
const SHOPIFY_GID_RE = /^gid:\/\/shopify\/([A-Za-z]+)\/[A-Za-z0-9_-]+(?:\?[A-Za-z0-9_.=&%-]+)?$/;

type GidType = "CartLine" | "OrderLineItem" | "LineItem" | "Product" | "ProductVariant";

function shopifyGid(value: unknown, ...types: readonly GidType[]) {
  if (typeof value !== "string") return undefined;
  const type = SHOPIFY_GID_RE.exec(value)?.[1];
  return types.some((t) => t === type) ? value : undefined;
}

/** Post-checkout surfaces may report order line items instead of cart lines. */
const LINE_TYPES: Readonly<Record<Surface, readonly GidType[]>> = {
  checkout: ["CartLine"],
  thank_you: ["CartLine", "OrderLineItem", "LineItem"],
  order_status: ["CartLine", "OrderLineItem", "LineItem"],
};

/** One cart line and its total in `currencyCode` minor units, or undefined if any part of it is unusable. */
function mapLine(
  line: ShopifyCartLine,
  currencyCode: string,
  surface: Surface,
): { readonly line: CartLine; readonly totalCents: number } | undefined {
  if (!isRecord(line)) return undefined;
  const money = readSignal(line.cost?.totalAmount);
  const lineId = shopifyGid(line.id, ...LINE_TYPES[surface]);
  const variantId = shopifyGid(
    isRecord(line.merchandise) ? line.merchandise.id : undefined,
    "ProductVariant",
  );
  const product = isRecord(line.merchandise) ? line.merchandise.product : undefined;
  const productId = shopifyGid(isRecord(product) ? product.id : undefined, "Product");
  if (
    !lineId ||
    !variantId ||
    !productId ||
    !Number.isSafeInteger(line.quantity) ||
    line.quantity <= 0 ||
    !isRecord(money) ||
    money.currencyCode !== currencyCode
  ) {
    return undefined;
  }
  const total = toMinorUnits(money.amount, money.currencyCode);
  if (total === undefined) return undefined;
  const attributes = (line.attributes ?? []).filter(
    (a) => typeof a?.key === "string" && typeof a.value === "string",
  );
  return {
    line: {
      lineId,
      productId,
      variantId,
      quantity: line.quantity,
      unitPriceCents: Math.round(total / line.quantity),
      ...(attributes.length
        ? { attributes: attributes.map(({ key, value }) => ({ key, value })) }
        : {}),
    },
    totalCents: total,
  };
}

// Thank-You's `orderConfirmation.order.id` names the order as an OrderIdentity; the API keys orders by Order GID.
// Only a canonical Order or OrderIdentity GID is accepted; anything else renders nothing.
const ORDER_GID_RE = /^gid:\/\/shopify\/(?:Order|OrderIdentity)\/([1-9]\d{0,19})$/;

function surfaceOrderId(surface: Surface, api: ShopifyCheckoutRuntimeApi): string | undefined {
  const id =
    surface === "thank_you"
      ? readSignal(api.orderConfirmation)?.order?.id
      : surface === "order_status"
        ? readSignal(api.order)?.id
        : undefined;
  if (typeof id !== "string") return undefined;
  const numeric = ORDER_GID_RE.exec(id)?.[1];
  return numeric === undefined ? undefined : `gid://shopify/Order/${numeric}`;
}

/** The live, parseable cart lines in `currencyCode`, or undefined when Shopify reports no line list. */
function readCurrentCartLines(
  surface: Surface,
  api: ShopifyCheckoutRuntimeApi,
  currencyCode: string,
): CartLine[] | undefined {
  const lines = readSignal(api.lines);
  if (!Array.isArray(lines)) return undefined;
  return (lines as readonly ShopifyCartLine[]).flatMap((line) => {
    const mapped = mapLine(line, currencyCode, surface);
    return mapped ? [mapped.line] : [];
  });
}

function firstLineCurrency(lines: readonly unknown[]): unknown {
  const cost = isRecord(lines[0]) ? lines[0]["cost"] : undefined;
  const money = isRecord(cost) ? readSignal(cost["totalAmount"]) : undefined;
  return isRecord(money) ? money["currencyCode"] : undefined;
}

/** The render request for this surface, or `null` (render nothing) when settings or checkout data are incomplete. */
export function readShopifyRenderRequest(
  surface: Surface,
  api: ShopifyCheckoutRuntimeApi,
  buildTimeApiBaseUrl: string | undefined = readBuildTimeApiBaseUrl(),
): ShopifyRenderInput | null {
  const apiBaseUrl = parseApiOrigin(buildTimeApiBaseUrl);
  if (!apiBaseUrl) return null;
  const settings = readSignal(api.settings);
  if (!isRecord(settings)) return null;
  const tenantId = setting(settings, "tenant_id");
  const slot = setting(settings, "slot");
  if (!tenantId || !TENANT_ID_RE.test(tenantId) || !slot || !SLOT_RE.test(slot)) return null;

  // Checkout always knows the buyer's country. After checkout Shopify may report none: the request then omits it
  // and the API fails country-targeted content closed. A malformed country fails closed everywhere.
  const countryCode =
    readSignal(api.localization?.country)?.isoCode ?? readSignal(api.shippingAddress)?.countryCode;
  if (
    countryCode === undefined
      ? surface === "checkout"
      : typeof countryCode !== "string" || !/^[A-Z]{2}$/.test(countryCode)
  ) {
    return null;
  }

  const orderId = surfaceOrderId(surface, api);
  const checkoutToken = readSignal(api.checkoutToken);
  const cartToken = typeof checkoutToken === "string" && checkoutToken ? checkoutToken : orderId;
  if (!cartToken || (surface !== "checkout" && !orderId)) return null;

  // Every surface exposes `shopify.lines`. A missing list, or any line that does not parse, renders nothing: a
  // silently dropped line would skew product eligibility against the subtotal. Only an empty, zero-value cart may
  // have no lines.
  const lines = readSignal(api.lines);
  if (!Array.isArray(lines)) return null;
  const subtotal = readSignal(api.cost?.subtotalAmount);
  // Order Status can hydrate `cost` after `lines`; there the subtotal is the exact sum of the line totals.
  const derived = surface === "order_status" && subtotal === undefined;
  const currencyCode =
    subtotal?.currencyCode ??
    readSignal(api.localization?.currency)?.isoCode ??
    (derived ? firstLineCurrency(lines) : undefined);
  if (typeof currencyCode !== "string") return null;

  const cartLines: CartLine[] = [];
  let lineTotalCents = 0;
  for (const line of lines as readonly ShopifyCartLine[]) {
    const mapped = mapLine(line, currencyCode, surface);
    if (!mapped) return null;
    cartLines.push(mapped.line);
    lineTotalCents += mapped.totalCents;
  }
  const subtotalCents = derived
    ? cartLines.length && Number.isSafeInteger(lineTotalCents)
      ? lineTotalCents
      : undefined
    : isRecord(subtotal)
      ? toMinorUnits(subtotal.amount, currencyCode)
      : undefined;
  if (subtotalCents === undefined) return null;
  if (cartLines.length === 0 && subtotalCents !== 0) return null;
  // Thank You reports first-order status; the API skips returning-customer surveys when `orderCount > 1`.
  const isFirstOrder =
    surface === "thank_you" ? readSignal(api.orderConfirmation)?.isFirstOrder : undefined;
  return {
    apiBaseUrl,
    request: {
      tenantId,
      slot,
      cartToken,
      ...(orderId ? { orderId } : {}),
      cartLines,
      subtotalCents,
      ...(countryCode !== undefined ? { countryCode } : {}),
      currencyCode,
      ...(typeof isFirstOrder === "boolean"
        ? { customer: { orderCount: isFirstOrder ? 1 : 2 } }
        : {}),
    },
  };
}

const BANNER_TONE: ReadonlyMap<string, string> = new Map([
  ["info", "info"],
  ["success", "success"],
  ["warning", "warning"],
  ["neutral", "auto"],
]);

function el(
  doc: RuntimeDocument,
  tag: string,
  attributes: Record<string, string> = {},
  text?: string,
): RuntimeElement {
  const node = doc.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

function append(parent: RuntimeElement, ...children: RuntimeElement[]): RuntimeElement {
  for (const child of children) parent.appendChild(child);
  return parent;
}

function clear(root: RuntimeElement): void {
  while (root.firstChild) root.removeChild(root.firstChild as never);
}

/**
 * The buyer-facing price. Only an ISO 4217 Table A.1 code is ever formatted (anything else shows no price); when the
 * runtime's `Intl.NumberFormat` is missing or rejects the code, the exact `CODE major.minor` form is shown instead.
 */
function formatPrice(minor: number, currencyCode: string): string {
  const digits = minorDigits(currencyCode);
  if (digits === undefined || !Number.isSafeInteger(minor) || minor < 0) return "";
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

/** Selected values of a choice list, as Polaris reports them on `values` (or a single `value`). */
function selected(list: RuntimeElement): string[] {
  const values = Array.isArray(list.values) ? list.values : [list.value];
  return values.filter((v): v is string => typeof v === "string" && v.length > 0);
}

const fieldText = (field: RuntimeElement | undefined): string =>
  typeof field?.value === "string" ? field.value.trim() : "";
/** A field's value exactly as the buyer typed it, for restoring after a re-render. */
const rawText = (field: RuntimeElement | undefined): string =>
  typeof field?.value === "string" ? field.value : "";
/** Length in Unicode code points, as the API's survey schemas count it. */
const codePoints = (value: string) => [...value].length;

function choiceList(
  doc: RuntimeDocument,
  name: string,
  label: string,
  options: readonly SurveyOption[],
  multiple: boolean,
  chosen: readonly string[] = [],
): RuntimeElement {
  const list = el(doc, "s-choice-list", { name, label, ...(multiple ? { multiple: "" } : {}) });
  for (const option of options) {
    const isChosen = chosen.includes(option.key);
    append(
      list,
      el(
        doc,
        "s-choice",
        { value: option.key, ...(isChosen ? { selected: "" } : {}) },
        option.label,
      ),
    );
  }
  if (chosen.length) list.values = [...chosen];
  return list;
}

function textField(
  doc: RuntimeDocument,
  attributes: Record<string, string>,
  value: string,
): RuntimeElement {
  const field = el(doc, "s-text-field", { ...attributes, ...(value ? { value } : {}) });
  if (value) field.value = value;
  return field;
}

type Survey = Extract<BlockView, { type: "survey_card" }>;
const NPS_OPTIONS: SurveyOption[] = Array.from({ length: 11 }, (_, n) => ({
  key: String(n),
  label: String(n),
}));

/** A buyer's unfinished survey answer, kept across re-renders until the block leaves view or is submitted. */
export interface SurveyDraft {
  values: string[];
  otherText: string;
  textValue: string;
  error?: string;
}
export type SurveyDrafts = Map<string, SurveyDraft>;

/** The reserved option key the API accepts for a write-in answer when `allowOther` is set. */
const OTHER_KEY = "other";
const MAX_SURVEY_TEXT = 280;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TOO_LONG = `Keep your answer to ${MAX_SURVEY_TEXT} characters or fewer.`;

/** A strict `YYYY-MM-DD` that names a real calendar day: `2026-02-30` and `2026-2-3` are not. */
function isCalendarDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
}

type SurveyResult = { readonly answer: SurveyAnswer } | { readonly error: string } | undefined;

/**
 * The survey form, restored from `draft`. `sync` copies what the buyer has entered back into the draft; `submit`
 * returns the answer, an inline validation error, or `undefined` when nothing is entered yet.
 */
function surveyForm(
  doc: RuntimeDocument,
  block: Survey,
  draft: SurveyDraft,
): {
  readonly nodes: RuntimeElement[];
  readonly sync: () => void;
  readonly submit: () => SurveyResult;
} {
  const type = block.questionType ?? "single_choice";
  switch (type) {
    case "open_ended":
    case "date": {
      const field = textField(
        doc,
        {
          label: block.prompt,
          name: block.blockKey,
          ...(type === "date" ? { placeholder: "YYYY-MM-DD" } : {}),
        },
        draft.textValue,
      );
      return {
        nodes: [field],
        sync: () => {
          draft.textValue = rawText(field);
        },
        submit: () => {
          const text = fieldText(field);
          if (!text) return undefined;
          if (type === "date") {
            return isCalendarDate(text)
              ? { answer: { dateAnswer: text } }
              : { error: "Enter a real date as YYYY-MM-DD." };
          }
          return codePoints(text) <= MAX_SURVEY_TEXT
            ? { answer: { freeText: text } }
            : { error: TOO_LONG };
        },
      };
    }
    case "nps": {
      const list = choiceList(doc, block.blockKey, block.prompt, NPS_OPTIONS, false, draft.values);
      return {
        nodes: [list],
        sync: () => {
          draft.values = selected(list);
        },
        submit: () => {
          const [score] = selected(list);
          return score === undefined ? undefined : { answer: { npsScore: Number(score) } };
        },
      };
    }
    case "multi_response":
    case "single_choice": {
      const multiple = type === "multi_response";
      const otherLabel = block.otherLabel ?? "Other";
      const options =
        block.allowOther && !block.options.some((option) => option.key === OTHER_KEY)
          ? [...block.options, { key: OTHER_KEY, label: otherLabel }]
          : block.options;
      const list = choiceList(doc, block.blockKey, block.prompt, options, multiple, draft.values);
      const other = block.allowOther
        ? textField(doc, { label: otherLabel, name: block.blockKey + "-other" }, draft.otherText)
        : undefined;
      const nodes = [list];
      if (multiple && block.maxSelections !== undefined) {
        nodes.unshift(el(doc, "s-text", {}, `Choose up to ${block.maxSelections}.`));
      }
      if (other) {
        const syncOther = () => {
          other.hidden = !selected(list).includes(OTHER_KEY);
        };
        syncOther();
        list.addEventListener("change", syncOther);
        nodes.push(other);
      }
      return {
        nodes,
        sync: () => {
          draft.values = selected(list);
          if (other) draft.otherText = rawText(other);
        },
        submit: () => {
          const keys = multiple ? selected(list) : selected(list).slice(0, 1);
          if (!keys.length) return undefined;
          const max = block.maxSelections ?? options.length;
          if (multiple && keys.length > max) {
            return { error: `Select at most ${max} option${max === 1 ? "" : "s"}.` };
          }
          // The API accepts write-in text only alongside the reserved "other" option.
          let write: { otherText?: string } = {};
          if (block.allowOther && keys.includes(OTHER_KEY)) {
            const text = fieldText(other);
            if (!text) return { error: `Enter your answer for ${otherLabel}.` };
            if (codePoints(text) > MAX_SURVEY_TEXT) return { error: TOO_LONG };
            write = { otherText: text };
          }
          return {
            answer: multiple
              ? { selectedOptionKeys: keys, ...write }
              : { selectedOptionKey: keys[0]!, ...write },
          };
        },
      };
    }
  }
}

/** Each root's live survey forms, synced into their drafts before the next render clears them. */
const liveForms = new WeakMap<RuntimeElement, (() => void)[]>();

/**
 * Renders the controller's view into `root` with Polaris web components, replacing what was there. Every action
 * re-renders once it starts (the pending state) and again when it settles. `drafts` carries unfinished survey
 * answers across re-renders, so dismissing a sibling block never wipes what the buyer has typed.
 */
export function renderBlocksToPolarisRoot(
  doc: RuntimeDocument,
  root: RuntimeElement,
  controller: CheckoutController,
  drafts: SurveyDrafts = new Map(),
): void {
  const rerender = () => renderBlocksToPolarisRoot(doc, root, controller, drafts);
  const act = (work: () => Promise<void> | void) => {
    const running = work();
    rerender();
    void Promise.resolve(running).then(rerender, rerender);
  };
  const button = (label: string, onClick: () => void, variant = "primary") => {
    const node = el(doc, "s-button", { variant }, label);
    node.addEventListener("click", onClick);
    return node;
  };
  const dismiss = (blockKey: string) =>
    button("Dismiss", () => act(() => controller.close(blockKey)), "secondary");

  for (const sync of liveForms.get(root) ?? []) sync();
  const syncs: (() => void)[] = [];
  liveForms.set(root, syncs);
  clear(root);
  const view = controller.view;
  const surveys = new Set(
    view.kind === "blocks"
      ? view.blocks
          .filter(
            (block) => block.type === "survey_card" || (block.type === "pending" && block.survey),
          )
          .map((block) => block.blockKey)
      : [],
  );
  for (const key of drafts.keys()) if (!surveys.has(key)) drafts.delete(key);
  if (view.kind === "empty") return;
  const stack = el(doc, "s-stack", { direction: "block", gap: "base" });
  for (const [index, currentBlock] of view.blocks.entries()) {
    const adding = currentBlock.type === "pending" ? currentBlock.adding : undefined;
    const block = adding?.block ?? currentBlock;
    if (index > 0) append(stack, el(doc, "s-divider"));
    switch (block.type) {
      case "callout_banner":
        append(
          stack,
          append(
            el(doc, "s-banner", {
              heading: block.title,
              tone: BANNER_TONE.get(block.tone) ?? "auto",
            }),
            el(doc, "s-text", {}, block.body),
            dismiss(block.blockKey),
          ),
        );
        break;
      case "upsell_offer": {
        const offers = el(doc, "s-stack", { direction: "block", gap: "small-200" });
        append(offers, el(doc, "s-heading", {}, block.heading));
        for (const offer of block.offers) {
          const row = el(doc, "s-stack", { direction: "inline", gap: "base" });
          const details = el(doc, "s-stack", { direction: "block", gap: "small-100" });
          const product = el(doc, "s-stack", { direction: "block", gap: "small-100" });
          if (offer.title) append(product, el(doc, "s-text", {}, offer.title));
          const price =
            offer.priceCents !== undefined && offer.currencyCode
              ? formatPrice(offer.priceCents, offer.currencyCode)
              : "";
          if (price) append(product, el(doc, "s-text", {}, `Catalog price ${price}`));
          if (offer.title || price) append(details, product);
          if (offer.badge) append(details, el(doc, "s-text", { type: "strong" }, offer.badge));
          const accept = adding
            ? el(
                doc,
                "s-button",
                { variant: "primary", disabled: "" },
                adding.variantId === offer.variantId ? "Adding…" : block.ctaLabel,
              )
            : button(block.ctaLabel, () =>
                act(() => controller.accept(block.blockKey, offer.variantId)),
              );
          append(row, details, accept);
          append(offers, row);
        }
        append(
          offers,
          adding
            ? el(doc, "s-button", { variant: "secondary", disabled: "" }, "No thanks")
            : button("No thanks", () => act(() => controller.close(block.blockKey)), "secondary"),
        );
        append(stack, offers);
        break;
      }
      case "survey_card": {
        const { blockKey } = block;
        let draft = drafts.get(blockKey);
        if (!draft) {
          draft = { values: [], otherText: "", textValue: "" };
          drafts.set(blockKey, draft);
        }
        const current = draft;
        const form = surveyForm(doc, block, current);
        syncs.push(form.sync);
        const card = el(doc, "s-stack", { direction: "block", gap: "small-200" });
        append(card, el(doc, "s-heading", {}, block.prompt), ...form.nodes);
        if (current.error) append(card, el(doc, "s-text", { tone: "critical" }, current.error));
        append(
          card,
          button("Submit", () => {
            const result = form.submit();
            if (!result) return;
            if ("error" in result) {
              current.error = result.error;
              rerender();
              return;
            }
            form.sync();
            delete current.error;
            act(() => controller.submit(blockKey, result.answer));
          }),
        );
        append(stack, card);
        break;
      }
      case "clarification": {
        const { followUp } = block;
        const card = el(doc, "s-stack", { direction: "block", gap: "small-200" });
        append(card, el(doc, "s-heading", {}, followUp.prompt));
        const list = followUp.options?.length
          ? choiceList(doc, block.blockKey, followUp.prompt, followUp.options, false)
          : undefined;
        const field = followUp.allowFreeText
          ? el(doc, "s-text-field", {
              label: list ? "Tell us more (optional)" : "Your answer",
              name: block.blockKey + "-text",
            })
          : undefined;
        if (list) append(card, list);
        if (field) append(card, field);
        append(
          card,
          button("Submit", () => {
            const [selectedOptionKey] = list ? selected(list) : [];
            const freeText = fieldText(field);
            if (selectedOptionKey !== undefined) {
              act(() =>
                controller.clarify(block.blockKey, {
                  selectedOptionKey,
                  ...(freeText ? { freeText } : {}),
                }),
              );
            } else if (freeText) {
              act(() => controller.clarify(block.blockKey, { freeText }));
            }
          }),
        );
        append(stack, card);
        break;
      }
      case "incentive":
        append(
          stack,
          append(
            el(doc, "s-banner", { heading: block.incentive.label ?? "Thank you", tone: "success" }),
            el(doc, "s-text", { type: "strong" }, block.incentive.couponCode),
            dismiss(block.blockKey),
          ),
        );
        break;
      case "pending":
        {
          const draft = drafts.get(block.blockKey);
          if (block.survey && draft) {
            const form = surveyForm(doc, block.survey, draft);
            for (const node of form.nodes) node.setAttribute("disabled", "");
            append(
              stack,
              el(doc, "s-heading", {}, block.survey.prompt),
              ...form.nodes,
              el(doc, "s-button", { disabled: "" }, "Submitting…"),
            );
          } else {
            append(stack, el(doc, "s-text", { color: "subdued" }, "…"));
          }
        }
        break;
    }
  }
  append(root, stack);
}

export interface ShopifyExtensionEnv {
  readonly shopify?: ShopifyCheckoutRuntimeApi | undefined;
  readonly document?: RuntimeDocument | undefined;
  readonly fetch?: typeof fetch | undefined;
}

/**
 * The extension entry point for one surface. Anything missing or failing renders nothing: checkout must never break
 * because Convert could not answer.
 */
export async function runShopifyCheckoutExtension(
  surface: Surface,
  env: ShopifyExtensionEnv = {},
): Promise<CheckoutController | undefined> {
  const scope = globalThis as { shopify?: ShopifyCheckoutRuntimeApi; document?: RuntimeDocument };
  const api = env.shopify ?? scope.shopify;
  const doc = env.document ?? scope.document;
  const root = doc?.body;
  if (!api || !doc || !root) return undefined;
  const mount = async (input: ShopifyRenderInput, token: { get(): Promise<string> }) => {
    const client = createShopifySessionClient({
      apiBaseUrl: input.apiBaseUrl,
      getSessionToken: () => token.get(),
      ...(env.fetch ? { fetch: env.fetch } : {}),
    });
    const apply = api.applyCartLinesChange;
    const lineInstructions = () => readSignal(api.instructions)?.lines;
    const controller = await mountCheckoutBlocks(surface, {
      client,
      request: input.request,
      ...(apply ? { applyCartLinesChange: (change: CartChange) => apply(change) } : {}),
      readCartLines: () => readCurrentCartLines(surface, api, input.request.currencyCode),
      canAddCartLine: () => lineInstructions()?.canAddCartLine !== false,
      canUpdateCartLine: () => lineInstructions()?.canUpdateCartLine !== false,
    });
    renderBlocksToPolarisRoot(doc, root, controller, new Map());
    return controller;
  };
  try {
    const sessionToken = api.sessionToken;
    const input = readShopifyRenderRequest(surface, api);
    if (input && sessionToken) return await mount(input, sessionToken);
    clear(root);
    if (!input && sessionToken) {
      whenHydrated(surface, api, (ready) => {
        mount(ready, sessionToken).catch(() => clear(root));
      });
    }
    return undefined;
  } catch {
    clear(root);
    return undefined;
  }
}

/**
 * Subscribes to the signals Shopify may hydrate after mount and calls `start` exactly once, the first time they form
 * a complete render request, unsubscribing everything first. Never calls it if they never do.
 */
function whenHydrated(
  surface: Surface,
  api: ShopifyCheckoutRuntimeApi,
  start: (input: ShopifyRenderInput) => void,
): void {
  const sources: unknown[] = [
    api.settings,
    api.checkoutToken,
    api.order,
    api.orderConfirmation,
    api.lines,
    api.cost?.subtotalAmount,
    api.localization?.country,
    api.localization?.currency,
    api.shippingAddress,
  ];
  const unsubscribers: (() => void)[] = [];
  let started = false;
  const stop = () => {
    started = true;
    for (const unsubscribe of unsubscribers.splice(0)) {
      try {
        unsubscribe();
      } catch {
        // One failing unsubscriber must not leak the rest or skip the start.
      }
    }
  };
  const check = () => {
    if (started) return;
    let input: ShopifyRenderInput | null;
    try {
      input = readShopifyRenderRequest(surface, api);
    } catch {
      // The root is already empty: stop listening and render nothing.
      stop();
      return;
    }
    if (!input) return;
    stop();
    start(input);
  };
  try {
    for (const source of sources) {
      if (started) break;
      const subscribe = isRecord(source) ? source["subscribe"] : undefined;
      if (typeof subscribe !== "function") continue;
      const unsubscribe: unknown = subscribe.call(source, check);
      if (typeof unsubscribe === "function") unsubscribers.push(unsubscribe as () => void);
    }
  } catch (error) {
    stop();
    throw error;
  }
  // A signal may change during setup without notifying: check once more now that every listener is registered.
  if (started) stop();
  else check();
}

export const runCheckoutExtension = (env?: ShopifyExtensionEnv) =>
  runShopifyCheckoutExtension("checkout", env);
export const runThankYouExtension = (env?: ShopifyExtensionEnv) =>
  runShopifyCheckoutExtension("thank_you", env);
export const runOrderStatusExtension = (env?: ShopifyExtensionEnv) =>
  runShopifyCheckoutExtension("order_status", env);
