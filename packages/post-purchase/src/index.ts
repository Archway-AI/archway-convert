import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { ProfileBlock } from "@archwayai/convert-config";
import {
  evaluateRuleset,
  type EvaluationContext,
  type Ruleset,
  type RankedCandidate,
} from "@archwayai/convert-rules-engine";
import {
  TermsSchema,
  OfferSchema,
  chargeCents,
  type Terms,
  type PostPurchaseOffer,
} from "./terms.ts";
export { OfferSchema, type PostPurchaseOffer } from "./terms.ts";
export * from "./commerce-charge-port.ts";
export * from "./shopify-changeset.ts";

type Funnel = Extract<ProfileBlock, { blockType: "post_purchase_funnel" }>;
type Step = Funnel["steps"][number];

const SIGNATURE_DOMAIN = "archway-convert:post-purchase-offer:v1";
const MIN_SECRET_BYTES = 16;
const DEFAULT_TIMER_SECONDS = 300;
/** A step's countdown when the funnel does not set `timerSeconds`. */
export const POST_PURCHASE_DEFAULT_TIMER_SECONDS = DEFAULT_TIMER_SECONDS;
const MIN_TIMER_SECONDS = 15;
const MAX_TIMER_SECONDS = 600;
const MAX_STEPS = 5;
const MAX_DEPTH = 2;
/** The most steps one purchase can be shown, and so the most changesets it can be signed. */
export const POST_PURCHASE_MAX_DEPTH = MAX_DEPTH;
const THANKS = "/orders/thanks";

/**
 * Trusted host state. Persist the active step, the steps already shown before it and its start
 * time (Unix ms) across refreshes.
 */
export interface PostPurchaseSession {
  readonly tenantId: string;
  readonly orderId: string;
  readonly paymentSucceeded: boolean;
  readonly signingKey: string;
  readonly funnel: Funnel;
  readonly rulesets: readonly Ruleset[];
  readonly context: EvaluationContext;
  readonly stepKey?: string | undefined;
  readonly stepHistory?: readonly string[] | undefined;
  readonly acceptedVariantIds?: readonly string[] | undefined;
  readonly stepStartedAt: number;
  /** The host resolves inherited values before signing. A missing required value suppresses the offer. */
  readonly resolveBinding?: (
    step: Step,
    candidate: RankedCandidate | undefined,
    ruleset: Ruleset | undefined,
  ) => Pick<Terms, "customAttributes" | "attributeBinding" | "configuratorFlowKey"> | null;
}

export interface ChargeRequest {
  readonly tenantId: string;
  readonly orderId: string;
  readonly idempotencyKey: string;
  readonly variantId: string;
  readonly quantity: 1;
  readonly discountPercent: number;
  readonly currencyCode: string;
  readonly expectedChargeCents: number;
  readonly customAttributes?:
    readonly { readonly key: string; readonly value: string }[] | undefined;
}
export type ChargeOutcome =
  "succeeded" | "declined" | "requires_action" | "pending_approval" | "transient_error";

export interface PostPurchaseChargePort {
  addOrderLineAndChargeOffSession(request: ChargeRequest): Promise<ChargeOutcome>;
  /** Only report not_found if it is safe to retry with this same key. */
  reconcile(idempotencyKey: string): Promise<ChargeOutcome | "not_found">;
}

type Terminal = "charged" | "declined" | "expired";
export type LedgerState = Terminal | "pending" | "requires_action" | "pending_approval";
export interface LedgerRecord {
  readonly state: LedgerState;
  readonly offerDigest?: string | undefined;
  readonly approvalRequestId?: string | undefined;
}
export interface PostPurchaseLedgerPort {
  /** Serialize across workers. Each save must be durable before it resolves, even on interruption. */
  exclusive<T>(
    key: string,
    run: (
      record: LedgerRecord | undefined,
      save: (next: LedgerRecord) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T>;
}

type EventName =
  | "post_purchase_viewed"
  | "post_purchase_accepted"
  | "post_purchase_declined"
  | "post_purchase_expired";
export interface FunnelEvent {
  name: EventName;
  funnelKey: string;
  stepKey: string;
}

const validId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && !id.includes("\0");
const nextKeys = (step: Step) =>
  [step.acceptNextStepKey, step.declineNextStepKey].filter((key) => key !== undefined);

function stepGraph(steps: readonly Step[]) {
  const byKey = new Map(steps.map((step) => [step.stepKey, step]));
  const acyclic = (step: Step, path: readonly Step[]): boolean =>
    !path.includes(step) &&
    nextKeys(step).every((key) => acyclic(byKey.get(key)!, [...path, step]));
  const valid =
    steps.length > 0 &&
    steps.length <= MAX_STEPS &&
    byKey.size === steps.length &&
    steps.every(
      (step) =>
        validId(step.stepKey) &&
        (step.timerSeconds === undefined ||
          (Number.isSafeInteger(step.timerSeconds) &&
            step.timerSeconds >= MIN_TIMER_SECONDS &&
            step.timerSeconds <= MAX_TIMER_SECONDS)) &&
        (step.discountPercent === undefined ||
          TermsSchema.shape.discountPercent.safeParse(step.discountPercent).success) &&
        nextKeys(step).every((key) => byKey.has(key)),
    ) &&
    steps.every((step) => acyclic(step, []));
  return valid ? byKey : undefined;
}

type Active =
  | { kind: "complete" | "invalid" }
  | { kind: "step"; step: Step; depth: number; currencyCode: string };

function activeStep(session: PostPurchaseSession, now: number): Active {
  const { funnel, stepStartedAt } = session;
  if (
    !session.paymentSucceeded ||
    !funnel.enabled ||
    funnel.surface !== "post_purchase" ||
    funnel.slot !== "purchase.checkout.post-purchase.render"
  )
    return { kind: "complete" };
  const currencyCode = session.context.cart.currencyCode.toUpperCase();
  const graph = stepGraph(funnel.steps);
  const path = [...(session.stepHistory ?? []), session.stepKey ?? funnel.steps[0]?.stepKey];
  if (
    !graph ||
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(stepStartedAt) ||
    stepStartedAt < 0 ||
    now < stepStartedAt ||
    !TermsSchema.shape.currencyCode.safeParse(currencyCode).success ||
    typeof session.signingKey !== "string" ||
    Buffer.byteLength(session.signingKey, "utf8") < MIN_SECRET_BYTES ||
    ![session.tenantId, session.orderId, funnel.key].every(validId) ||
    path[0] !== funnel.steps[0]!.stepKey ||
    path.some(
      (key, i) => !graph.has(key!) || (i > 0 && !nextKeys(graph.get(path[i - 1]!)!).includes(key!)),
    )
  )
    return { kind: "invalid" };
  if (path.length > MAX_DEPTH) return { kind: "complete" };
  return { kind: "step", step: graph.get(path.at(-1)!)!, depth: path.length, currencyCode };
}

type OfferScope = Pick<PostPurchaseSession, "tenantId" | "orderId" | "funnel" | "signingKey">;
function sign(session: OfferScope, terms: Terms) {
  return createHmac("sha256", session.signingKey)
    .update(
      JSON.stringify([
        SIGNATURE_DOMAIN,
        session.tenantId,
        session.orderId,
        session.funnel.key,
        terms.stepKey,
        terms.variantId,
        terms.unitPriceCents,
        terms.discountPercent,
        terms.currencyCode,
        terms.expiresAt,
        // Preserve existing unbound signatures and authenticate all new offer fields.
        ...(terms.attributeBinding || terms.configuratorFlowKey || terms.customAttributes
          ? [terms.attributeBinding, terms.configuratorFlowKey, terms.customAttributes]
          : []),
      ]),
    )
    .digest("hex");
}

export type RenderResult =
  | { status: "complete"; redirect: typeof THANKS }
  | { status: "invalid"; redirect: typeof THANKS }
  | { status: "expired"; redirect: typeof THANKS; event: FunnelEvent }
  | { status: "offered"; offer: PostPurchaseOffer; event: FunnelEvent };

function hasDirectAddBinding(offer: {
  readonly attributeBinding?:
    { readonly mode: string; readonly requiredKeys?: readonly string[] | undefined } | undefined;
  readonly customAttributes?:
    readonly { readonly key: string; readonly value: string }[] | undefined;
}): boolean {
  const binding = offer.attributeBinding;
  if (!binding || binding.mode === "static") return true;
  if (binding.mode === "requires_configuration") return false;
  const required = binding.requiredKeys ?? [];
  if (required.length === 0) return false;
  const values = new Map((offer.customAttributes ?? []).map((a) => [a.key, a.value]));
  return required.every((key) => Boolean(values.get(key)?.trim()));
}

export function renderPostPurchaseOffer(session: PostPurchaseSession, now: number): RenderResult {
  const active = activeStep(session, now);
  if (active.kind !== "step") return { status: active.kind, redirect: THANKS };
  const { step, currencyCode } = active;
  const { context, funnel, stepStartedAt } = session;
  const complete = { status: "complete", redirect: THANKS } as const;
  const event = { funnelKey: funnel.key, stepKey: step.stepKey };
  const expiresAt = stepStartedAt + (step.timerSeconds ?? DEFAULT_TIMER_SECONDS) * 1000;
  if (now >= expiresAt)
    return {
      status: "expired",
      redirect: THANKS,
      event: { ...event, name: "post_purchase_expired" },
    };
  const owned = new Set([
    ...context.cart.lines.map((line) => line.variantId),
    ...(session.acceptedVariantIds ?? []),
  ]);
  const eligible = (id: string) =>
    context.catalog?.find((item) => item.variantId === id && item.available && !owned.has(id));
  const ruleset = session.rulesets.find((rule) => rule.id === step.rulesetKey);
  const candidate =
    ruleset &&
    evaluateRuleset(ruleset, context).candidates.find((item) => eligible(item.variantId));
  const variantId = candidate?.variantId ?? step.variantId;
  const item = variantId && eligible(variantId);
  if (!item) return complete;
  const attributeBinding = candidate?.attributeBinding ?? step.attributeBinding;
  const bound = session.resolveBinding
    ? session.resolveBinding(step, candidate, ruleset)
    : attributeBinding
      ? attributeBinding.mode === "static"
        ? { attributeBinding }
        : null
      : {};
  if (!bound) return complete;
  if (!hasDirectAddBinding(bound)) return complete;
  const { data: terms } = TermsSchema.safeParse({
    ...bound,
    stepKey: step.stepKey,
    variantId: item.variantId,
    unitPriceCents: item.priceCents,
    discountPercent: step.discountPercent ?? candidate?.discountPercent ?? 0,
    currencyCode,
    expiresAt,
  });
  if (!terms || chargeCents(terms) <= 0) return complete;
  return {
    status: "offered",
    offer: { ...terms, offerToken: sign(session, terms) },
    event: { ...event, name: "post_purchase_viewed" },
  };
}

export const evaluatePostPurchaseStep = renderPostPurchaseOffer;

function authenticOffer(scope: OfferScope, offer: PostPurchaseOffer) {
  return (
    chargeCents(offer) > 0 &&
    timingSafeEqual(Buffer.from(offer.offerToken), Buffer.from(sign(scope, offer)))
  );
}

export function verifyOffer(
  scope: OfferScope,
  input: unknown,
  now: number,
): input is PostPurchaseOffer {
  const { data: offer } = OfferSchema.safeParse(input);
  return (
    !!offer &&
    Number.isSafeInteger(now) &&
    offer.expiresAt > now &&
    Buffer.byteLength(scope.signingKey, "utf8") >= MIN_SECRET_BYTES &&
    scope.funnel.enabled &&
    scope.funnel.steps.some((step) => step.stepKey === offer.stepKey) &&
    authenticOffer(scope, offer)
  );
}

export interface DecisionInput {
  readonly session: PostPurchaseSession;
  readonly offer: PostPurchaseOffer;
  readonly now: number;
  readonly chargePort: PostPurchaseChargePort;
  readonly ledger: PostPurchaseLedgerPort;
}

export interface DecisionResult {
  status:
    Terminal | "invalid" | "conflict" | "transient_error" | "requires_action" | "pending_approval";
  event?: FunnelEvent | undefined;
  nextStepKey?: string | undefined;
  redirect?: typeof THANKS | undefined;
}

function transition(status: Terminal, step: Step, depth: number): DecisionResult {
  const nextStepKey =
    depth >= MAX_DEPTH
      ? undefined
      : status === "charged"
        ? step.acceptNextStepKey
        : status === "declined"
          ? step.declineNextStepKey
          : undefined;
  return nextStepKey ? { status, nextStepKey } : { status, redirect: THANKS };
}

const EVENTS = {
  charged: "post_purchase_accepted",
  declined: "post_purchase_declined",
  expired: "post_purchase_expired",
} as const satisfies Record<Terminal, EventName>;

async function decide(input: DecisionInput, action: "accept" | "decline"): Promise<DecisionResult> {
  const { session, ledger, chargePort, now } = input;
  const { tenantId, orderId, funnel, stepStartedAt } = session;
  const active = activeStep(session, now);
  const { data: offer } = OfferSchema.safeParse(input.offer);
  if (
    active.kind !== "step" ||
    !offer ||
    offer.stepKey !== active.step.stepKey ||
    offer.currencyCode !== active.currencyCode ||
    offer.expiresAt > stepStartedAt + MAX_TIMER_SECONDS * 1000 ||
    !authenticOffer(session, offer) ||
    !hasDirectAddBinding(offer)
  )
    return { status: "invalid" };
  const { step, depth } = active;
  const expectedChargeCents = chargeCents(offer);
  const offerDigest = createHash("sha256")
    .update(
      JSON.stringify([
        offer.variantId,
        offer.unitPriceCents,
        offer.discountPercent,
        expectedChargeCents,
        offer.currencyCode,
        offer.customAttributes ?? [],
      ]),
    )
    .digest("hex");
  const idempotencyKey = createHash("sha256")
    .update([tenantId, orderId, funnel.key, step.stepKey].join("\0"))
    .digest("hex");
  return ledger.exclusive<DecisionResult>(idempotencyKey, async (record, write) => {
    let current = record?.state;
    const save = async (state: LedgerState) => {
      if (state === current) return;
      await write({
        state,
        offerDigest,
        ...(record?.approvalRequestId !== undefined
          ? { approvalRequestId: record.approvalRequestId }
          : {}),
      });
      current = state;
    };
    const finish = async (status: Terminal): Promise<DecisionResult> => {
      await save(status);
      return {
        ...transition(status, step, depth),
        event: { name: EVENTS[status], funnelKey: funnel.key, stepKey: step.stepKey },
      };
    };
    async function resolve(outcome: ChargeOutcome): Promise<DecisionResult> {
      if (outcome === "succeeded") return finish("charged");
      if (outcome === "declined") return finish("declined");
      if (outcome !== "transient_error") await save(outcome);
      return { status: outcome };
    }

    if (record?.state === "declined" || record?.state === "expired")
      return transition(record.state, step, depth);
    if (record && record.offerDigest !== offerDigest) return { status: "conflict" };
    if (record?.state === "charged") return transition(record.state, step, depth);
    if (record) {
      const known = await chargePort
        .reconcile(idempotencyKey)
        .catch(() => "transient_error" as const);
      const awaiting = known === "not_found" || known === "requires_action";
      if (record.state === "pending_approval" && (awaiting || known === "pending_approval"))
        return { status: "pending_approval" };
      if (record.state === "requires_action" && awaiting)
        return action === "decline" ? finish("declined") : { status: "requires_action" };
      if (known !== "not_found") return resolve(known);
    }
    if (now >= offer.expiresAt) return finish("expired");
    if (action === "decline") return finish("declined");
    await save("pending");
    const outcome = await chargePort
      .addOrderLineAndChargeOffSession({
        tenantId,
        orderId,
        idempotencyKey,
        variantId: offer.variantId,
        quantity: 1,
        discountPercent: offer.discountPercent,
        currencyCode: offer.currencyCode,
        expectedChargeCents,
        ...(offer.customAttributes?.length ? { customAttributes: offer.customAttributes } : {}),
      })
      .catch(() => "transient_error" as const);
    return resolve(outcome);
  });
}

export function acceptPostPurchaseOffer(input: DecisionInput) {
  return decide(input, "accept");
}
export function declinePostPurchaseOffer(input: DecisionInput) {
  return decide(input, "decline");
}
