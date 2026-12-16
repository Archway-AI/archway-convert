import { expectTypeOf, test } from "vitest";
import type {
  AttributionAllowlist,
  CartLineSelection,
  ContentLoadRequest,
  LandingPageRequest,
  LandingPageRoute,
  OfferBinding,
  ResolvedLandingPage,
  StorefrontResolverOptions,
  resolveLandingPage,
  routeLandingPage,
} from "../src/index.ts";

test("callers can explicitly pass undefined for optional fields", () => {
  expectTypeOf({ identity: undefined, attributionAllowlist: undefined }).toMatchTypeOf<
    Pick<LandingPageRequest, "identity" | "attributionAllowlist">
  >();
  expectTypeOf({
    utmSources: undefined,
    utmCampaigns: undefined,
  }).toMatchTypeOf<AttributionAllowlist>();
  expectTypeOf({
    origin: "https://example.com",
    headers: undefined,
    fetch: undefined,
    timeoutMs: undefined,
    maxSellingPlanPages: undefined,
  }).toMatchTypeOf<StorefrontResolverOptions>();
  expectTypeOf({
    cmsDocumentRef: "page",
    mdxBlocksRef: undefined,
    variantKey: undefined,
    blockKey: undefined,
  }).toMatchTypeOf<ContentLoadRequest>();
  const offer = {
    variantId: "v",
    slotKey: "hero",
    sellingPlanId: undefined,
    badge: undefined,
    customAttributes: undefined,
  };
  expectTypeOf(offer).toMatchTypeOf<OfferBinding>();
  expectTypeOf({ offer, quantity: undefined }).toMatchTypeOf<CartLineSelection>();
});

test("routing and resolution expose named success types", () => {
  expectTypeOf<ReturnType<typeof routeLandingPage>>().toEqualTypeOf<LandingPageRoute | null>();
  expectTypeOf<
    Awaited<ReturnType<typeof resolveLandingPage>>
  >().toEqualTypeOf<ResolvedLandingPage | null>();
});
