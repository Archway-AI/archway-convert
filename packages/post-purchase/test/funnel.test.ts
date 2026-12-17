import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  acceptPostPurchaseOffer as accept,
  declinePostPurchaseOffer as decline,
  renderPostPurchaseOffer as render,
  type PostPurchaseLedgerPort,
  type PostPurchaseOffer,
  type PostPurchaseSession,
} from "../src/index.ts";
import { FakeChargePort, InMemoryLedger } from "../src/testing.ts";

type Step = PostPurchaseSession["funnel"]["steps"][number];

function session(): PostPurchaseSession {
  return {
    tenantId: "tenant",
    orderId: "order",
    signingKey: "test-only-signing-key",
    stepStartedAt: 1000,
    paymentSucceeded: true,
    funnel: {
      key: "funnel",
      blockType: "post_purchase_funnel",
      surface: "post_purchase",
      slot: "purchase.checkout.post-purchase.render",
      displayOrder: 0,
      enabled: true,
      steps: [
        {
          stepKey: "first",
          heading: "Offer",
          rulesetKey: "recommended",
          timerSeconds: 30,
          acceptNextStepKey: "last",
          declineNextStepKey: "less",
        },
        {
          stepKey: "less",
          heading: "Smaller",
          variantId: "small",
          discountPercent: 20,
          acceptNextStepKey: "last",
        },
        { stepKey: "last", heading: "Extra", variantId: "bonus" },
      ],
    },
    rulesets: [
      {
        id: "recommended",
        name: "Recommended",
        enabled: true,
        version: 1,
        rules: [
          {
            id: "rule",
            match: "all",
            conditions: [{ type: "cart_subtotal", minCents: 500 }],
            action: {
              type: "static_variants",
              variantIds: ["owned", "missing", "new"],
              excludeInCart: false,
              discountPercent: 15,
            },
          },
        ],
      },
    ],
    context: {
      cart: {
        currencyCode: "usd",
        subtotalCents: 500,
        lines: [
          { lineId: "line", variantId: "owned", productId: "p", quantity: 1, unitPriceCents: 500 },
        ],
      },
      catalog: ["owned", "small", "new", "bonus"].map((variantId) => ({
        variantId,
        productId: "p",
        collectionIds: [],
        priceCents: 1250,
        available: true,
      })),
    },
  };
}

function withSteps(input: PostPurchaseSession, steps: readonly Step[]): PostPurchaseSession {
  return { ...input, funnel: { ...input.funnel, steps: [...steps] } };
}

function withStep(input: PostPurchaseSession, index: number, patch: object): PostPurchaseSession {
  return withSteps(
    input,
    input.funnel.steps.map((step, i) => (i === index ? ({ ...step, ...patch } as Step) : step)),
  );
}

function withPrice(input: PostPurchaseSession, priceCents: number): PostPurchaseSession {
  const catalog = input.context.catalog?.map((item) => ({ ...item, priceCents }));
  return { ...input, context: { ...input.context, catalog } };
}

function forge(input: PostPurchaseSession, terms: Omit<PostPurchaseOffer, "offerToken">) {
  const offerToken = createHmac("sha256", input.signingKey)
    .update(
      JSON.stringify([
        "archway-convert:post-purchase-offer:v1",
        input.tenantId,
        input.orderId,
        input.funnel.key,
        terms.stepKey,
        terms.variantId,
        terms.unitPriceCents,
        terms.discountPercent,
        terms.currencyCode,
        terms.expiresAt,
      ]),
    )
    .digest("hex");
  return { ...terms, offerToken };
}

function setup(...outcomes: ConstructorParameters<typeof FakeChargePort>[0][]) {
  const input = session();
  const rendered = render(input, 1000);
  if (rendered.status !== "offered") throw new Error("Expected offer");
  return {
    session: input,
    offer: rendered.offer,
    now: 1001,
    ledger: new InMemoryLedger(),
    chargePort: new FakeChargePort(...outcomes),
  };
}

const invalid = { status: "invalid", redirect: "/orders/thanks" };

it("renders the first eligible candidate and pins the deadline across refresh", () => {
  const input = session();
  const result = render(input, 2000);
  expect(result).toMatchObject({
    status: "offered",
    offer: {
      variantId: "new",
      discountPercent: 15,
      unitPriceCents: 1250,
      currencyCode: "USD",
      expiresAt: 31000,
    },
    event: { name: "post_purchase_viewed" },
  });
  expect(render(input, 30000)).toEqual(result);
  expect(render(input, 31000)).toMatchObject({
    status: "expired",
    event: { name: "post_purchase_expired" },
  });
  expect(render({ ...input, paymentSucceeded: false }, 1000).status).toBe("complete");
  expect(render({ ...input, funnel: { ...input.funnel, enabled: false } }, 1000).status).toBe(
    "complete",
  );
  expect(
    render(
      { ...input, context: { ...input.context, catalog: input.context.catalog?.slice(0, 1) } },
      1000,
    ).status,
  ).toBe("complete");
});

it("rejects modified fields, malformed signatures and replay in another session", async () => {
  const args = setup();
  for (const change of [
    { variantId: "small" },
    { unitPriceCents: 1 },
    { discountPercent: 100 },
    { discountPercent: 12.5 },
    { currencyCode: "EUR" },
    { expiresAt: 999999 },
    { offerToken: "x" },
    { stepKey: "last" },
  ]) {
    expect((await accept({ ...args, offer: { ...args.offer, ...change } })).status).toBe("invalid");
  }
  for (const change of [
    { orderId: "other" },
    { tenantId: "other" },
    { signingKey: "a-different-signing-key" },
    { funnel: { ...args.session.funnel, key: "other" } },
    {
      context: {
        ...args.session.context,
        cart: { ...args.session.context.cart, currencyCode: "EUR" },
      },
    },
  ]) {
    expect((await decline({ ...args, session: { ...args.session, ...change } })).status).toBe(
      "invalid",
    );
  }
  expect(args.chargePort.calls).toHaveLength(0);
});

it("serializes duplicate clicks and returns the same transition after expiry", async () => {
  const args = setup();
  const results = await Promise.all([accept(args), accept(args)]);
  expect(args.chargePort.calls).toEqual([
    {
      tenantId: "tenant",
      orderId: "order",
      quantity: 1,
      variantId: "new",
      discountPercent: 15,
      currencyCode: "USD",
      expectedChargeCents: 1062,
      idempotencyKey: createHash("sha256").update("tenant\0order\0funnel\0first").digest("hex"),
    },
  ]);
  expect(results.map((r) => r.status)).toEqual(["charged", "charged"]);
  expect(results[0]).toMatchObject({
    nextStepKey: "last",
    event: { name: "post_purchase_accepted" },
  });
  expect(results[1]?.event).toBeUndefined();
  expect(await accept({ ...args, now: 40000 })).toEqual(results[1]);
  expect(JSON.stringify(results)).not.toMatch(/test-only|offerToken|tenant|orderId/);
});

it("declines into the static downsell, then finishes at the depth cap", async () => {
  const args = setup();
  expect(await decline(args)).toMatchObject({
    status: "declined",
    nextStepKey: "less",
    event: { name: "post_purchase_declined" },
  });
  expect((await accept(args)).status).toBe("declined");
  const input = { ...args.session, stepKey: "less", stepHistory: ["first"], stepStartedAt: 2000 };
  const result = render(input, 2000);
  if (result.status !== "offered") throw new Error("Expected downsell");
  expect(await accept({ ...args, session: input, offer: result.offer, now: 2001 })).toEqual({
    status: "charged",
    redirect: "/orders/thanks",
    event: { name: "post_purchase_accepted", funnelKey: "funnel", stepKey: "less" },
  });
  expect(args.chargePort.calls.map((c) => c.expectedChargeCents)).toEqual([1000]);
});

it.each([accept, decline])("expires without a charge", async (action) => {
  const args = setup();
  expect(await action({ ...args, now: 31000 })).toMatchObject({
    status: "expired",
    event: { name: "post_purchase_expired" },
  });
  expect(args.chargePort.calls).toHaveLength(0);
});

it("holds pending_approval charges without resubmission or decline", async () => {
  const args = setup("pending_approval");
  expect((await accept(args)).status).toBe("pending_approval");
  expect((await decline(args)).status).toBe("pending_approval");
  expect((await accept(args)).status).toBe("pending_approval");
  args.chargePort.settle(args.chargePort.calls[0]!.idempotencyKey, "succeeded");
  expect((await accept({ ...args, now: 40000 })).status).toBe("charged");
  expect(args.chargePort.calls).toHaveLength(1);
});

it("reconciles a completed customer challenge without resubmission", async () => {
  const args = setup("requires_action");
  expect((await accept(args)).status).toBe("requires_action");
  expect((await accept(args)).status).toBe("requires_action");
  args.chargePort.settle(args.chargePort.calls[0]!.idempotencyKey, "succeeded");
  expect((await accept({ ...args, now: 40000 })).status).toBe("charged");
  expect(args.chargePort.calls).toHaveLength(1);
});

it.each(["requires_action", "not_found"] as const)(
  "records an abandoned customer challenge as declined when the provider reports %s",
  async (known) => {
    const saved: string[] = [];
    const ledger = new InMemoryLedger();
    const tracking: PostPurchaseLedgerPort = {
      exclusive: (key, run) =>
        ledger.exclusive(key, (record, save) =>
          run(record, async (next) => {
            saved.push(next.state);
            await save(next);
          }),
        ),
    };
    const args = { ...setup("requires_action"), ledger: tracking };
    expect((await accept(args)).status).toBe("requires_action");
    args.chargePort.reconcile = async () => known;
    expect((await accept(args)).status).toBe("requires_action");
    expect(saved).toEqual(["pending", "requires_action"]);
    expect(await decline(args)).toMatchObject({
      status: "declined",
      nextStepKey: "less",
      event: { name: "post_purchase_declined" },
    });
    expect((await accept(args)).status).toBe("declined");
    expect(saved).toEqual(["pending", "requires_action", "declined"]);
    expect(args.chargePort.calls).toHaveLength(1);
  },
);

it("reconciles a lost success response before retry", async () => {
  const args = setup("interrupt_after_accept");
  expect((await accept(args)).status).toBe("transient_error");
  expect((await accept(args)).status).toBe("charged");
  expect(args.chargePort.calls).toHaveLength(1);
});

it("retries only confirmed absent attempts with the same key", async () => {
  const args = setup("transient_error", "declined");
  expect((await accept(args)).status).toBe("transient_error");
  expect(await accept(args)).toMatchObject({ status: "declined", nextStepKey: "less" });
  expect((await accept(args)).status).toBe("declined");
  expect(args.chargePort.calls).toHaveLength(2);
  expect(args.chargePort.calls[1]).toEqual(args.chargePort.calls[0]);
});

it("does not resubmit approved-for-review charges when lookup is inconclusive", async () => {
  const args = setup("pending_approval");
  await accept(args);
  args.chargePort.reconcile = async () => {
    throw new Error("provider unavailable");
  };
  expect((await accept(args)).status).toBe("transient_error");
  args.chargePort.reconcile = async () => "not_found" as const;
  expect((await accept(args)).status).toBe("pending_approval");
  expect(args.chargePort.calls).toHaveLength(1);
});

it.each([Number.NaN, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
  "rejects a session with clock origin %s",
  async (stepStartedAt) => {
    const args = setup();
    const input = { ...args.session, stepStartedAt };
    expect(render(input, 1000)).toEqual(invalid);
    expect((await accept({ ...args, session: input })).status).toBe("invalid");
    expect(args.chargePort.calls).toHaveLength(0);
  },
);

describe("funnel validation", () => {
  it("defaults the timer to 300 seconds and allows the 600 second ceiling", () => {
    const input = session();
    expect(render(withStep(input, 0, { timerSeconds: undefined }), 1000)).toMatchObject({
      offer: { expiresAt: 301000 },
    });
    expect(render(withStep(input, 0, { timerSeconds: 600 }), 1000)).toMatchObject({
      offer: { expiresAt: 601000 },
    });
    expect(render(withStep(input, 0, { timerSeconds: 15 }), 1000).status).toBe("offered");
  });

  const [first, less, last] = session().funnel.steps as [Step, Step, Step];
  it.each<[string, readonly Step[]]>([
    ["timer 0", [{ ...first, timerSeconds: 0 }, less, last]],
    ["timer 14", [{ ...first, timerSeconds: 14 }, less, last]],
    ["timer 601", [{ ...first, timerSeconds: 601 }, less, last]],
    ["timer 3600", [{ ...first, timerSeconds: 3600 }, less, last]],
    ["fractional timer", [{ ...first, timerSeconds: 30.5 }, less, last]],
    ["NaN timer", [{ ...first, timerSeconds: Number.NaN }, less, last]],
    ["infinite timer", [{ ...first, timerSeconds: Number.POSITIVE_INFINITY }, less, last]],
    ["fractional step discount", [first, { ...less, discountPercent: 12.5 }, last]],
    ["empty step key", [first, less, { ...last, stepKey: "" }]],
    ["NUL in step key", [first, { ...less, stepKey: "le\0ss" }, last]],
    ["duplicate step key", [first, less, { ...last, stepKey: "less" }]],
    ["unknown accept step", [{ ...first, acceptNextStepKey: "nowhere" }, less, last]],
    ["unknown decline step", [first, { ...less, declineNextStepKey: "nowhere" }, last]],
    ["self loop", [first, less, { ...last, declineNextStepKey: "last" }]],
    ["cycle", [first, less, { ...last, acceptNextStepKey: "first" }]],
    ["no steps", []],
  ])("rejects %s without throwing", async (_, steps) => {
    const args = setup();
    const input = withSteps(args.session, steps);
    expect(render(input, 1000)).toEqual(invalid);
    expect(await accept({ ...args, session: input })).toEqual({ status: "invalid" });
    expect(args.chargePort.calls).toHaveLength(0);
  });

  it.each([
    ["an empty key", ""],
    ["a 15-byte key", "fifteen-bytes!!"],
  ])("rejects %s", async (_, signingKey) => {
    const args = setup();
    const input = { ...args.session, signingKey };
    expect(render(input, 1000)).toEqual(invalid);
    expect((await accept({ ...args, session: input })).status).toBe("invalid");
  });

  it("measures the signing key in UTF-8 bytes", () => {
    expect(render({ ...session(), signingKey: "ééééééééé" }, 1000).status).toBe("offered");
    expect(render({ ...session(), signingKey: "éééééééé" }, 1000).status).toBe("offered");
    expect(render({ ...session(), signingKey: "ééééééé" }, 1000)).toEqual(invalid);
  });

  it.each(["US", "US1", "", "dollars"])("rejects currency code %j", (currencyCode) => {
    const input = session();
    expect(
      render(
        { ...input, context: { ...input.context, cart: { ...input.context.cart, currencyCode } } },
        1000,
      ),
    ).toEqual(invalid);
  });
});

describe("funnel depth", () => {
  it("never renders or charges a third offer", async () => {
    const args = setup();
    const third = { ...args.session, stepKey: "last", stepHistory: ["first", "less"] };
    expect(render(third, 1000)).toEqual({ status: "complete", redirect: "/orders/thanks" });
    const second = { ...args.session, stepKey: "last", stepHistory: ["first"] };
    const offered = render(second, 1000);
    if (offered.status !== "offered") throw new Error("Expected offer");
    expect((await accept({ ...args, session: third, offer: offered.offer })).status).toBe(
      "invalid",
    );
    expect(args.chargePort.calls).toHaveLength(0);
  });

  it.each([
    ["a later step without history", undefined],
    ["a history that skips the first step", ["less"]],
    ["a history with an unlinked step", ["first", "first"]],
  ])("rejects %s", (_, stepHistory) => {
    expect(render({ ...session(), stepKey: "last", stepHistory }, 1000)).toEqual(invalid);
  });

  it("rejects an unknown active step", () => {
    expect(render({ ...session(), stepKey: "nowhere", stepHistory: ["first"] }, 1000)).toEqual(
      invalid,
    );
  });
});

describe("offer terms", () => {
  it("signs with a domain separator and the currency", () => {
    const { session: input, offer } = setup();
    expect(forge(input, { ...offer })).toEqual(offer);
  });

  it("rounds the discount half-up like convert-kernel", async () => {
    for (const [priceCents, percent, charge] of [
      [1250, 15, 1062],
      [1, 50, 0],
      [3, 50, 1],
      [999, 33, 669],
      [Number.MAX_SAFE_INTEGER, 1, 8917127262193581],
    ] as const) {
      const input = withStep(withPrice(session(), priceCents), 0, { discountPercent: percent });
      const rendered = render(input, 1000);
      if (charge === 0) {
        expect(rendered.status).toBe("complete");
        continue;
      }
      if (rendered.status !== "offered") throw new Error("Expected offer");
      const chargePort = new FakeChargePort();
      await accept({
        session: input,
        offer: rendered.offer,
        now: 1001,
        ledger: new InMemoryLedger(),
        chargePort,
      });
      expect(chargePort.calls[0]?.expectedChargeCents).toBe(charge);
    }
  });

  it.each([
    ["a free variant", withPrice(session(), 0)],
    ["a full discount", withStep(session(), 0, { discountPercent: 100 })],
  ])("does not offer %s", (_, input) => {
    expect(render(input, 1000)).toEqual({ status: "complete", redirect: "/orders/thanks" });
  });

  it("does not offer a fractional rule discount", () => {
    const input = session();
    const [ruleset] = input.rulesets;
    const [rule] = ruleset!.rules;
    const fractional = {
      ...input,
      rulesets: [
        { ...ruleset!, rules: [{ ...rule!, action: { ...rule!.action, discountPercent: 12.5 } }] },
      ],
    } as PostPurchaseSession;
    expect(render(fractional, 1000).status).toBe("complete");
  });

  it("refuses to charge a signed zero-value offer", async () => {
    const args = setup();
    const offer = forge(args.session, { ...args.offer, discountPercent: 100 });
    expect(await accept({ ...args, offer })).toEqual({ status: "invalid" });
    expect(args.chargePort.calls).toHaveLength(0);
  });

  it("refuses a signed offer whose deadline exceeds the timer ceiling", async () => {
    const args = setup();
    const offer = forge(args.session, { ...args.offer, expiresAt: 1000 + 600_000 + 1 });
    expect(await accept({ ...args, offer })).toEqual({ status: "invalid" });
    const atCeiling = forge(args.session, { ...args.offer, expiresAt: 1000 + 600_000 });
    expect((await accept({ ...args, offer: atCeiling })).status).toBe("charged");
  });

  it("does not re-offer a variant accepted on an earlier step", () => {
    const input = { ...session(), stepKey: "last", stepHistory: ["first"] };
    expect(render(input, 1000).status).toBe("offered");
    expect(render({ ...input, acceptedVariantIds: ["bonus"] }, 1000).status).toBe("complete");
    expect(render({ ...session(), acceptedVariantIds: ["new"] }, 1000).status).toBe("complete");
  });

  it.each(["pending_approval", "succeeded"] as const)(
    "rejects changed terms after a %s charge attempt",
    async (outcome) => {
      const args = setup(outcome);
      await accept(args);
      const repriced = withPrice(args.session, 1300);
      const rendered = render(repriced, 1000);
      if (rendered.status !== "offered") throw new Error("Expected offer");
      expect(await accept({ ...args, session: repriced, offer: rendered.offer })).toEqual({
        status: "conflict",
      });
      expect(args.chargePort.calls).toHaveLength(1);
    },
  );
});
