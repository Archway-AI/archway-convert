// Pure post-purchase controller and API client. Web APIs only: no Node, database or server import.
import { parseApiOrigin } from "./api-origin.ts";

export interface PostPurchaseOffer {
  readonly stepKey: string;
  readonly variantId: string;
  readonly unitPriceCents: number;
  readonly discountPercent: number;
  readonly currencyCode: string;
  readonly expiresAt: number;
  readonly offerToken: string;
}

export interface Purchase {
  /** Omitted in multi-tenant mode: the API resolves the tenant from the shop in Shopify's signed bearer token. */
  tenantId?: string | undefined;
  orderId?: string;
  funnelKey?: string;
  referenceId: string;
}

export interface EvaluationContext {
  cart: {
    currencyCode: string;
    subtotalCents: number;
    lines: readonly {
      lineId: string;
      productId: string;
      variantId: string;
      quantity: number;
      unitPriceCents: number;
    }[];
  };
  catalog?: readonly {
    variantId: string;
    productId: string;
    priceCents: number;
    collectionIds: readonly string[];
    available: boolean;
  }[];
  countryCode?: string;
}

export interface InputData extends Omit<Purchase, "referenceId"> {
  initialPurchase: { referenceId: string };
  token: string;
  context: EvaluationContext;
}

export interface OfferRequest extends Purchase {
  context: EvaluationContext;
  stepKey?: string;
  stepHistory?: string[];
  acceptedVariantIds?: string[];
}

export interface Branches {
  acceptNextStepKey?: string;
  declineNextStepKey?: string;
}

export interface ShowOffer extends Branches {
  decision: "show";
  heading: string;
  body: string;
  acceptLabel: string;
  declineLabel: string;
  timerSeconds: number;
  offer: PostPurchaseOffer;
}

export interface StoredStep extends ShowOffer {
  depth: 1 | 2;
}

export interface SignRequest extends Purchase {
  shopifyToken: string;
  offer: PostPurchaseOffer;
}

export interface PostPurchaseClient {
  offer(
    request: OfferRequest,
    signal: AbortSignal,
  ): Promise<ShowOffer | { decision: "complete"; redirectTo: string }>;
  signChangeset(request: SignRequest, signal: AbortSignal): Promise<{ token: string }>;
}

/** Inject a trusted signing adapter. No provider secret belongs in the extension. */
export function createPostPurchaseClient(
  apiBaseUrl: string,
  authenticate: (
    body: string,
    signal: AbortSignal,
  ) => Promise<ConstructorParameters<typeof Headers>[0]>,
  send: typeof fetch = fetch,
): PostPurchaseClient {
  async function post<T>(path: string, payload: Purchase, signal: AbortSignal): Promise<T> {
    const origin = parseApiOrigin(apiBaseUrl);
    if (origin === undefined) throw new Error("Invalid API origin");
    const url = new URL("/v1/post-purchase/" + path, origin);
    const body = JSON.stringify(payload);
    const headers = new Headers(await authenticate(body, signal));
    signal.throwIfAborted();
    headers.set("Content-Type", "application/json");
    if (payload.tenantId !== undefined) headers.set("X-Archway-Tenant-Id", payload.tenantId);
    const response = await send(url, {
      method: "POST",
      body,
      signal,
      headers,
      redirect: "error",
      credentials: "omit",
    });
    if (!response.ok) throw new Error("Post-purchase request failed");
    return response.json() as Promise<T>;
  }
  return {
    offer: (request, signal) => post("offer", request, signal),
    signChangeset: (request, signal) => post("sign-changeset", request, signal),
  };
}

/** The controller's default network budget per request. */
export const DEFAULT_NETWORK_TIMEOUT_MS = 800;

/** The largest delay setTimeout honors; larger values fire after 1 ms. */
export const MAX_NETWORK_TIMEOUT_MS = 2_147_483_647;

/** A positive integer timeout within the setTimeout range, else the 800 ms default. */
function budgetMs(timeoutMs: number | undefined): number {
  return typeof timeoutMs === "number" &&
    Number.isSafeInteger(timeoutMs) &&
    timeoutMs > 0 &&
    timeoutMs <= MAX_NETWORK_TIMEOUT_MS
    ? timeoutMs
    : DEFAULT_NETWORK_TIMEOUT_MS;
}

// Include signing, body reads and non-cooperative transports in the same budget.
async function withinBudget<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number = DEFAULT_NETWORK_TIMEOUT_MS,
) {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error("Post-purchase request timed out"));
    }, budgetMs(timeoutMs));
  });
  try {
    return await Promise.race([work(abort.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function purchase({ tenantId, orderId, funnelKey, initialPurchase }: InputData): Purchase {
  return {
    ...(tenantId !== undefined ? { tenantId } : {}),
    referenceId: initialPurchase.referenceId,
    ...(orderId ? { orderId } : {}),
    ...(funnelKey ? { funnelKey } : {}),
  };
}

const STEP_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const MAX_HEADING_LENGTH = 140;

function active(step: ShowOffer) {
  const { offer } = step;
  return (
    step.decision === "show" &&
    typeof step.heading === "string" &&
    step.heading.length <= MAX_HEADING_LENGTH &&
    !CONTROL_CHARS_RE.test(step.heading) &&
    typeof offer.stepKey === "string" &&
    STEP_KEY_RE.test(offer.stepKey) &&
    typeof offer.variantId === "string" &&
    typeof offer.offerToken === "string" &&
    /^[a-f0-9]{64}$/.test(offer.offerToken) &&
    Number.isSafeInteger(offer.unitPriceCents) &&
    offer.unitPriceCents > 0 &&
    /^[A-Z]{3}$/.test(offer.currencyCode) &&
    Number.isSafeInteger(offer.discountPercent) &&
    offer.discountPercent >= 0 &&
    offer.discountPercent <= 100 &&
    Number.isSafeInteger(offer.expiresAt) &&
    offer.expiresAt > Date.now()
  );
}

export async function handleShouldRender(
  inputData: InputData,
  storage: { update(data: StoredStep): Promise<void> },
  client: Pick<PostPurchaseClient, "offer">,
  options: { readonly timeoutMs?: number | undefined } = {},
): Promise<{ render: boolean }> {
  try {
    return await withinBudget(async (signal) => {
      const step = await client.offer(
        { ...purchase(inputData), context: inputData.context },
        signal,
      );
      if (signal.aborted || step.decision !== "show" || !active(step)) return { render: false };
      await storage.update({ ...step, depth: 1 });
      return { render: active(step) };
    }, options.timeoutMs);
  } catch {
    return { render: false };
  }
}

function previewChanges({ offer: { variantId, discountPercent }, heading }: ShowOffer) {
  const id = Number(/^(?:gid:\/\/shopify\/ProductVariant\/)?([1-9]\d*)$/.exec(variantId)?.[1]);
  if (!Number.isSafeInteger(id)) throw new Error("Invalid Shopify variant");
  return [
    {
      type: "add_variant" as const,
      variantId: id,
      quantity: 1,
      ...(discountPercent > 0
        ? {
            discount: {
              value: discountPercent,
              valueType: "percentage" as const,
              title: heading,
            },
          }
        : {}),
    },
  ];
}

export interface ControllerDependencies<Preview> {
  inputData: InputData;
  initialData: StoredStep;
  /** The active funnel profile supplies routing if the offer contains display copy only. */
  branches?: Readonly<Record<string, Branches>>;
  client: PostPurchaseClient;
  calculateChangeset(request: {
    changes: ReturnType<typeof previewChanges>;
  }): Promise<{ status: "processed"; calculatedPurchase: Preview } | { status: "unprocessed" }>;
  applyChangeset(token: string): Promise<{
    status: "processed" | "partially_processed" | "unprocessed";
    changesetApplicationsRemaining: number;
  }>;
  done(): void | Promise<void>;
  /** Per-request network budget; omitted or invalid means 800 ms. */
  readonly timeoutMs?: number | undefined;
}

export type PostPurchaseState<Preview> =
  | { kind: "done" }
  | { kind: "calculating"; step: StoredStep }
  | { kind: "submitting"; step: StoredStep; action: "accept" | "decline" }
  | { kind: "ready"; step: StoredStep; calculatedPurchase: Preview };

export function createPostPurchaseController<Preview>(deps: ControllerDependencies<Preview>) {
  const { client, inputData, initialData, timeoutMs } = deps;
  let state: PostPurchaseState<Preview> = { kind: "calculating", step: initialData };
  let expiry: ReturnType<typeof setTimeout>;

  async function finish() {
    if (state.kind === "done") return;
    state = { kind: "done" };
    clearTimeout(expiry);
    try {
      await deps.done();
    } catch {
      // A failed redirect must never re-enable a completed purchase.
    }
  }

  function isDone() {
    return state.kind === "done";
  }

  function current() {
    return state.kind !== "done" && state.step.offer.expiresAt > Date.now();
  }

  async function preview(step: StoredStep) {
    try {
      if ((step.depth !== 1 && step.depth !== 2) || !active(step)) return finish();
      state = { kind: "calculating", step };
      clearTimeout(expiry);
      expiry = setTimeout(
        finish,
        Math.min(Math.max(step.offer.expiresAt - Date.now(), 0), MAX_NETWORK_TIMEOUT_MS),
      );
      const result = await deps.calculateChangeset({ changes: previewChanges(step) });
      if (!current() || result.status !== "processed" || result.calculatedPurchase == null)
        return finish();
      state = { kind: "ready", step, calculatedPurchase: result.calculatedPurchase };
    } catch {
      return finish();
    }
  }

  async function decide(action: "accept" | "decline") {
    if (state.kind !== "ready") return;
    if (!current()) return finish();
    const { step } = state;
    state = { kind: "submitting", step, action };
    try {
      const order = purchase(inputData);
      if (action === "accept") {
        const { token } = await withinBudget(
          (signal) =>
            client.signChangeset(
              {
                ...order,
                shopifyToken: inputData.token,
                offer: step.offer,
              },
              signal,
            ),
          timeoutMs,
        );
        if (!current() || typeof token !== "string" || !token.trim()) return finish();
        // Once committed to applyChangeset, step 1's expiry timer must not interrupt settlement.
        clearTimeout(expiry);
        const applied = await deps.applyChangeset(token);
        if (applied.status !== "processed" || applied.changesetApplicationsRemaining <= 0)
          return finish();
      } else {
        // Step 1 was declined before expiry; cancel step 1's timer before requesting step 2.
        clearTimeout(expiry);
      }
      if (isDone() || step.depth >= 2) return finish();
      const branch = action === "accept" ? "acceptNextStepKey" : "declineNextStepKey";
      const stepKey = step[branch] ?? deps.branches?.[step.offer.stepKey]?.[branch];
      if (!stepKey || stepKey === step.offer.stepKey) return finish();
      const next = await withinBudget(
        (signal) =>
          client.offer(
            {
              ...order,
              context: inputData.context,
              stepKey,
              stepHistory: [step.offer.stepKey],
              acceptedVariantIds: action === "accept" ? [step.offer.variantId] : [],
            },
            signal,
          ),
        timeoutMs,
      );
      if (isDone() || next.decision !== "show" || next.offer.stepKey !== stepKey) return finish();
      await preview({ ...next, depth: 2 });
    } catch {
      return finish();
    }
  }

  return {
    ready: preview(initialData),
    get state() {
      return state;
    },
    get secondsRemaining() {
      return state.kind === "done"
        ? 0
        : Math.max(0, Math.ceil((state.step.offer.expiresAt - Date.now()) / 1000));
    },
    accept: () => decide("accept"),
    decline: () => decide("decline"),
    done: finish,
  };
}
