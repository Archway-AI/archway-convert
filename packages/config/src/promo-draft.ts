import { createHash } from "node:crypto";
import { z } from "zod";
import { ConvertProfileSchema, PROMO_IMPRESSION_SURFACE } from "./schema.ts";

const Hostname = z.hostname().max(253);

function validShortUrl(value: string): boolean {
  if (typeof value !== "string" || value.length > 2048 || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    Hostname.safeParse(url.hostname).success &&
    /^\/[a-zA-Z0-9_-]+$/.test(url.pathname) &&
    value === `https://${url.hostname}${url.pathname}`
  );
}

export type PromoDraftLink = (input: {
  source: "convert";
  workspaceId: string;
  draftId: string;
  slot: string;
  destination: string;
}) => Promise<{
  id: string;
  reference: string;
  revision: number;
  shortUrl: string;
  active: false;
  track: false;
}>;

/** Supply the workspace and public storefront from the authorized host, never the profile. */
export async function previewPromoDraftLink(
  scope: { workspaceId: string; storefrontHost: string },
  input: unknown,
  placementKey: string,
  reserve: PromoDraftLink,
) {
  const profile = ConvertProfileSchema.parse(input);
  if (profile.host.shopDomain !== scope.storefrontHost) throw new Error("promo_shop_mismatch");

  const bar = profile.promoPlacements?.find((p) => p.key === placementKey);
  const experiment = profile.experiments.find((e) => e.key === bar?.experimentKey);
  if (
    bar?.kind !== "promo_bar" ||
    !bar.enabled ||
    !bar.ctaLabel ||
    !bar.ctaHref ||
    experiment?.status !== "draft" ||
    experiment.surface !== PROMO_IMPRESSION_SURFACE ||
    !experiment.variants.some((v) => !v.isHoldout && v.weight > 0)
  ) {
    throw new Error("expected_draft_promo_bar");
  }

  if (!Hostname.safeParse(scope.storefrontHost).success) {
    throw new Error("expected_public_catalog_destination");
  }
  const origin = `https://${scope.storefrontHost}`;
  const destination = bar.ctaHref.startsWith("/") ? origin + bar.ctaHref : bar.ctaHref;
  const target = new URL(destination);
  if (
    target.origin !== origin ||
    destination !== origin + target.pathname ||
    !/^\/(?:products|collections)\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(target.pathname)
  ) {
    throw new Error("expected_public_catalog_destination");
  }

  const link = await reserve({
    source: "convert",
    workspaceId: scope.workspaceId,
    draftId: createHash("sha256")
      .update(JSON.stringify([bar.key, destination]))
      .digest("hex"),
    slot: bar.key,
    destination,
  });
  if (link.active !== false || link.track !== false || !validShortUrl(link.shortUrl)) {
    throw new Error("invalid_draft_link");
  }
  return { link, preview: { ...bar, ctaHref: link.shortUrl } };
}
