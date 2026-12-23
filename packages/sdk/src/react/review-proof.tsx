"use client";
import type { ComponentPropsWithoutRef } from "react";
import {
  formatOfferReviewProof,
  type OfferReviewProof,
  type OfferReviewProofOptions,
} from "../core/review-proof.js";

/**
 * Props for `<OfferReviewBadge>`, the star rating and review count shown on an upsell, cross-sell or bundle. The
 * badge renders nothing when the proof is missing, malformed or below the thresholds.
 */
export type OfferReviewBadgeProps = Omit<ComponentPropsWithoutRef<"div">, "children"> &
  OfferReviewProofOptions & {
    proof: OfferReviewProof | null | undefined;
    /** Show the verified review snippet under the rating. Defaults to true. */
    showSnippet?: boolean | undefined;
  };

export function OfferReviewBadge({
  proof,
  minReviews,
  minRating,
  showSnippet = true,
  ...props
}: OfferReviewBadgeProps) {
  const view = formatOfferReviewProof(proof, { minReviews, minRating });
  if (!view.visible) return null;
  return (
    <div data-convert-review-badge="" {...props}>
      <span role="img" aria-label={view.ariaLabel}>
        {view.starsText}
      </span>{" "}
      <span aria-hidden="true">
        {view.ratingLabel} ({view.countLabel})
      </span>
      {showSnippet && view.snippet ? <q>{view.snippet}</q> : null}
    </div>
  );
}
