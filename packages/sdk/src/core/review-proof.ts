/** Review social proof attached to a Convert offer by the host's reviews hydrator. */
export interface OfferReviewProof {
  readonly rating: number;
  readonly reviewCount: number;
  readonly verifiedSnippet?: string | undefined;
}

export interface OfferReviewProofOptions {
  /** Fewest reviews that still show the badge. Defaults to 1. */
  readonly minReviews?: number | undefined;
  /** Lowest average rating that still shows the badge. Defaults to 4.0. */
  readonly minRating?: number | undefined;
}

/**
 * What `formatOfferReviewProof` returns: hidden for missing or malformed proof, fewer than `minReviews` (default 1)
 * reviews or a rating below `minRating` (default 4.0). `sanitizeReviewSnippet` reduces the snippet to plain text of
 * at most 140 characters; markup, entities and control characters become spaces.
 */
export type FormattedOfferReviewProof =
  | { readonly visible: false }
  | {
      readonly visible: true;
      /** Five characters of filled and empty stars, rounded to the nearest whole star. */
      readonly starsText: string;
      /** The average rounded to one decimal place, e.g. `4.9`. */
      readonly ratingLabel: string;
      /** e.g. `128 reviews`. */
      readonly countLabel: string;
      /** e.g. `4.9 out of 5 stars from 128 verified reviews`. */
      readonly ariaLabel: string;
      readonly snippet?: string | undefined;
    };

const MARKUP_RE =
  /<(script|style)\b[\s\S]*?<\/\1\s*>|<[^>]*>?|&[#\w]+;|[<>\p{Cc}\p{Cf}\u2028\u2029]/giu;

export function sanitizeReviewSnippet(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const text = raw.slice(0, 4096).replace(MARKUP_RE, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(text);
  if (chars.length > 140) return `${chars.slice(0, 139).join("").trimEnd()}\u2026`;
  return text || undefined;
}

export function formatOfferReviewProof(
  proof: OfferReviewProof | null | undefined,
  { minReviews = 1, minRating = 4.0 }: OfferReviewProofOptions = {},
): FormattedOfferReviewProof {
  const rating = proof?.rating;
  const reviews = proof?.reviewCount;
  if (
    typeof rating !== "number" ||
    !(rating >= 0 && rating <= 5 && rating >= minRating) ||
    !Number.isSafeInteger(reviews) ||
    !((reviews as number) >= Math.max(0, minReviews))
  )
    return { visible: false };
  const ratingLabel = (Math.round(rating * 10) / 10).toFixed(1);
  const filled = Math.round(rating);
  const count = `${(reviews as number).toLocaleString("en-US")} review${reviews === 1 ? "" : "s"}`;
  const snippet = sanitizeReviewSnippet(proof?.verifiedSnippet);
  return {
    visible: true,
    starsText: "\u2605".repeat(filled) + "\u2606".repeat(5 - filled),
    ratingLabel,
    countLabel: count,
    ariaLabel: `${ratingLabel} out of 5 stars from ${count.replace(" ", " verified ")}`,
    ...(snippet === undefined ? {} : { snippet }),
  };
}
