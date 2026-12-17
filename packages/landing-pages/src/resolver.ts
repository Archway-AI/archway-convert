import type { ConvertProfile } from "@archwayai/convert-config";
import {
  assignExperimentBucket,
  evaluateRuleset,
  type BucketAssignment,
  type BucketAssignmentInput,
  type EvaluationContext,
} from "@archwayai/convert-rules-engine";
import { buildCheckoutAttribution, type AttributionAllowlist } from "./attribution.ts";
import {
  resolveShoppablePage,
  type ContentDocumentLoader,
  type ShoppableLandingPage,
} from "./content-bridge.ts";
import type { StorefrontOfferResolver } from "./storefront.ts";
import { matchLandingPageTargeting } from "./targeting.ts";

export * from "./content-bridge.ts";
export { matchLandingPageTargeting } from "./targeting.ts";

export interface LandingPageRequest {
  profile: Omit<ConvertProfile, "landingPages"> & { landingPages: ShoppableLandingPage[] };
  slug: string;
  context: EvaluationContext;
  attributionAllowlist?: AttributionAllowlist | undefined;
  identity?: Omit<BucketAssignmentInput, "experiment"> | undefined;
}

function assignPageExperiment(
  profile: Pick<ConvertProfile, "experiments" | "blocks">,
  key: string | undefined,
  identity: LandingPageRequest["identity"],
): BucketAssignment | undefined {
  if (key === undefined) return undefined;
  const experiment = profile.experiments.find((e) => e.key === key);
  if (!experiment) throw new Error(`Unknown landing page experiment ${key}`);
  if (experiment.surface !== "landing_page")
    throw new Error(`Experiment ${key} must use the landing_page surface`);
  if (experiment.status !== "running" && experiment.status !== "concluded")
    return {
      assigned: false,
      experimentId: key,
      status: experiment.status,
      reason: "experiment_not_running",
    };
  if (!identity) throw new Error("Experiment requires tenant and subject identity");
  const bucket = assignExperimentBucket({
    ...identity,
    experiment: { ...experiment, experimentId: key },
  });
  if (!bucket.assigned && bucket.reason === "winner_not_found")
    throw new Error(`Experiment ${key} failed with winner_not_found`);
  return bucket.assigned &&
    profile.blocks.some((b) => b.key === bucket.blockKey && b.blockType === "control_holdout")
    ? { ...bucket, isHoldout: true }
    : bucket;
}

export function routeLandingPage({
  profile,
  slug,
  context,
  identity,
  attributionAllowlist,
}: LandingPageRequest) {
  const page = profile.landingPages.find((candidate) => candidate.slug === slug);
  if (!page?.enabled || !matchLandingPageTargeting(page.targeting, context)) return null;
  const assignment = assignPageExperiment(profile, page.experimentKey, identity);
  const variant = assignment?.assigned ? assignment : undefined;
  const holdout = variant?.isHoldout;
  const ruleset = profile.rulesets.find((r) => r.id === page.rulesetKey);
  const candidates = !holdout && ruleset ? evaluateRuleset(ruleset, context).candidates : [];
  return {
    page,
    assignment,
    refs: {
      cmsDocumentRef: page.cmsDocumentRef,
      ...(page.mdxBlocksRef && { mdxBlocksRef: page.mdxBlocksRef }),
      ...(variant && { variantKey: variant.variantKey }),
      ...(variant?.blockKey && { blockKey: variant.blockKey }),
    },
    bindings: holdout ? [] : page.offerBindings,
    candidates,
    attribution: buildCheckoutAttribution(page, context.utm, assignment, attributionAllowlist),
  };
}

export async function resolveLandingPage(
  request: LandingPageRequest & {
    loadDocument: ContentDocumentLoader;
    storefront: StorefrontOfferResolver;
  },
) {
  const route = routeLandingPage(request);
  if (!route) return null;
  const { page, refs, bindings, candidates, assignment, attribution } = route;
  const dynamic = candidates.map((candidate) => ({
    ...candidate,
    slotKey: candidate.variantId,
  }));
  const [source, offers, hydrated] = await Promise.all([
    request.loadDocument(refs),
    bindings.length ? request.storefront.resolve(bindings) : [],
    dynamic.length ? request.storefront.resolve(dynamic) : [],
  ]);
  const byVariant = new Map(
    hydrated.map(({ slotKey: _slotKey, ...offer }) => [offer.variantId, offer]),
  );
  const crossSells = candidates.flatMap((candidate) => {
    const offer = byVariant.get(candidate.variantId);
    return offer ? [{ ...candidate, ...offer }] : [];
  });
  return {
    page,
    assignment,
    attribution,
    ...resolveShoppablePage({
      source,
      offers,
      page,
      cart: request.context.cart,
      assignment,
      attribution,
    }),
    crossSells,
  };
}

export type LandingPageRoute = NonNullable<ReturnType<typeof routeLandingPage>>;
export type ResolvedLandingPage = NonNullable<Awaited<ReturnType<typeof resolveLandingPage>>>;
