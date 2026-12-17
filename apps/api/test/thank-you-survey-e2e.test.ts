import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createCheckoutClient,
  mountThankYou,
  type RenderRequest,
} from "../../../extensions/shopify-checkout-ui/src/index.ts";
import { serveApi, type RunningServer } from "../src/server.ts";
import { signPayload } from "../src/signature.ts";
import {
  ADMIN_TOKEN,
  createHarness,
  loadPilotProfile,
  PROVIDER_SECRET,
  type Harness,
} from "./support/harness.ts";

const SURVEY_KEY = "srv_post_purchase_attribution";
const BLOCK_KEY = "blk_thank_you_attribution_survey";
const SLOT = "thank_you_after_details";
const INCENTIVE = {
  couponCode: "THANKS15",
  label: "15% off your next order",
  autoApply: true,
} as const;
const FOLLOW_UP = {
  parentOptionKey: "podcast",
  prompt: "Which show?",
  options: [{ key: "daily_story", label: "Daily Story" }],
  allowFreeText: true,
} as const;

describe("Thank-You incentivized multi-response survey end-to-end (apps/api + shopify-checkout-ui)", () => {
  let h: Harness;
  let server: RunningServer;
  let tenantId: string;
  let origin: string;

  beforeAll(async () => {
    h = await createHarness();
    tenantId = await h.provisionTenant("9000", false);
    server = await serveApi(h.app, { hostname: "127.0.0.1", port: 0 });
    origin = `http://127.0.0.1:${server.port}`;

    const profile = loadPilotProfile();
    const surveys = (profile["surveys"] as Array<Record<string, unknown>>).map((survey) =>
      survey["key"] === SURVEY_KEY
        ? {
            ...survey,
            questionType: "multi_response",
            maxSelections: 2,
            followUpQuestions: [{ ...FOLLOW_UP, metafieldKey: "attribution_detail" }],
            incentive: INCENTIVE,
          }
        : survey,
    );

    const applied = await fetch(`${origin}/v1/config/apply`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN.reveal()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        tenantId,
        profile: { ...profile, surveys },
        expectedVersion: 0,
      }),
    });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ applied: true, version: 1 });
  });

  afterAll(async () => {
    await server.close();
    await h.db.drop();
  });

  function makeClient() {
    return createCheckoutClient({
      apiBaseUrl: "https://convert-api.example.com",
      fetch: (input, init) => {
        const target = new URL(String(input));
        return fetch(new URL(target.pathname + target.search, origin), init);
      },
      sign: async ({ payload }) => {
        const sep = payload.indexOf(".");
        return signPayload(PROVIDER_SECRET, payload.slice(sep + 1), payload.slice(0, sep));
      },
    });
  }

  function makeRenderRequest(orderId: string, cartToken: string): RenderRequest {
    return {
      tenantId,
      slot: SLOT,
      cartToken,
      orderId,
      cartLines: [
        {
          lineId: "line_1",
          productId: "gid://shopify/Product/2000000001",
          variantId: "gid://shopify/ProductVariant/1000000002",
          quantity: 1,
          unitPriceCents: 3499,
          attributes: [{ key: "Character", value: "Maya" }],
        },
      ],
      subtotalCents: 3499,
      countryCode: "US",
      currencyCode: "USD",
      customer: { orderCount: 1 },
    };
  }

  it("renders multi_response maxSelections without leaking the coupon, then reveals the reward after follow-up clarification", async () => {
    const orderId = "gid://shopify/Order/9001";
    const thankYou = await mountThankYou({
      client: makeClient(),
      request: makeRenderRequest(orderId, "cart_thank_you_9001"),
    });

    expect(thankYou.view.kind).toBe("blocks");
    const renderedCard =
      thankYou.view.kind === "blocks"
        ? thankYou.view.blocks.find((b) => b.type === "survey_card")
        : undefined;
    expect(renderedCard).toMatchObject({
      type: "survey_card",
      blockKey: BLOCK_KEY,
      surveyKey: SURVEY_KEY,
      questionType: "multi_response",
      maxSelections: 2,
    });
    // Coupon code must never leak before the buyer submits an answer.
    expect(JSON.stringify(thankYou.view)).not.toContain(INCENTIVE.couponCode);

    await thankYou.submit(BLOCK_KEY, { selectedOptionKeys: ["podcast", "instagram"] });
    expect(thankYou.view).toMatchObject({
      kind: "blocks",
      blocks: expect.arrayContaining([
        {
          type: "clarification",
          blockKey: BLOCK_KEY,
          surveyKey: SURVEY_KEY,
          followUp: FOLLOW_UP,
        },
      ]),
    });

    await thankYou.clarify(BLOCK_KEY, {
      selectedOptionKey: "daily_story",
      freeText: "Morning episode",
    });
    expect(thankYou.view).toMatchObject({
      kind: "blocks",
      blocks: expect.arrayContaining([
        {
          type: "incentive",
          blockKey: BLOCK_KEY,
          surveyKey: SURVEY_KEY,
          incentive: INCENTIVE,
        },
      ]),
    });
    thankYou.close(BLOCK_KEY);
    expect(
      thankYou.view.kind === "blocks"
        ? thankYou.view.blocks.find((b) => b.blockKey === BLOCK_KEY)
        : undefined,
    ).toBeUndefined();

    expect(h.hostPort.metafieldWrites.filter((w) => w.orderId === orderId)).toMatchObject([
      { namespace: "archway_convert", key: "attribution_source", value: "multi_response" },
      { namespace: "archway_convert", key: "attribution_detail", value: "daily_story" },
    ]);
  });

  it("immediately reveals the earned reward incentive when no follow-up matches and updates live summary", async () => {
    const orderId = "gid://shopify/Order/9002";
    const thankYou = await mountThankYou({
      client: makeClient(),
      request: makeRenderRequest(orderId, "cart_thank_you_9002"),
    });

    await thankYou.submit(BLOCK_KEY, { selectedOptionKeys: ["instagram"] });
    const rewardBlock =
      thankYou.view.kind === "blocks"
        ? thankYou.view.blocks.find((b) => b.blockKey === BLOCK_KEY)
        : undefined;
    expect(rewardBlock).toEqual({
      type: "incentive",
      blockKey: BLOCK_KEY,
      surveyKey: SURVEY_KEY,
      incentive: INCENTIVE,
    });

    expect(h.hostPort.metafieldWrites.filter((w) => w.orderId === orderId)).toMatchObject([
      { namespace: "archway_convert", key: "attribution_source", value: "multi_response" },
    ]);

    const summaryRes = await fetch(`${origin}/v1/surveys/summary?tenantId=${tenantId}`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN.reveal()}` },
    });
    expect(summaryRes.status).toBe(200);
    expect(await summaryRes.json()).toMatchObject({
      tenantId,
      surveys: [
        expect.objectContaining({
          surveyKey: SURVEY_KEY,
          questionType: "multi_response",
          impressions: 2,
          responses: 2,
          clarificationsCount: 1,
          options: expect.arrayContaining([
            expect.objectContaining({ key: "instagram", count: 2, sharePct: 100 }),
            expect.objectContaining({ key: "podcast", count: 1, sharePct: 50 }),
          ]),
        }),
      ],
    });
  });
});
