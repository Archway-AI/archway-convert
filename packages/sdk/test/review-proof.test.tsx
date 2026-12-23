import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatOfferReviewProof, sanitizeReviewSnippet } from "../src/core/review-proof.ts";
import { OfferReviewBadge } from "../src/react/review-proof.tsx";

describe("formatOfferReviewProof", () => {
  it("formats a rating, count, stars and accessible label", () => {
    expect(
      formatOfferReviewProof({ rating: 4.87, reviewCount: 128, verifiedSnippet: "Fits well" }),
    ).toEqual({
      visible: true,
      starsText: "★★★★★",
      ratingLabel: "4.9",
      countLabel: "128 reviews",
      ariaLabel: "4.9 out of 5 stars from 128 verified reviews",
      snippet: "Fits well",
    });
  });

  it("uses the singular, groups thousands and rounds stars to the nearest whole", () => {
    const one = formatOfferReviewProof({ rating: 4.4, reviewCount: 1 });
    expect(one).toMatchObject({
      starsText: "★★★★☆",
      ratingLabel: "4.4",
      countLabel: "1 review",
      ariaLabel: "4.4 out of 5 stars from 1 verified review",
    });
    expect(one).not.toHaveProperty("snippet");
    expect(formatOfferReviewProof({ rating: 5, reviewCount: 12_345 })).toMatchObject({
      ratingLabel: "5.0",
      countLabel: "12,345 reviews",
    });
  });

  it("hides below the default 4.0 rating or 1 review", () => {
    expect(formatOfferReviewProof({ rating: 3.99, reviewCount: 900 })).toEqual({ visible: false });
    expect(formatOfferReviewProof({ rating: 5, reviewCount: 0 })).toEqual({ visible: false });
    expect(formatOfferReviewProof({ rating: 4.0, reviewCount: 1 }).visible).toBe(true);
  });

  it("honours custom minReviews and minRating", () => {
    const proof = { rating: 3.6, reviewCount: 8 };
    expect(formatOfferReviewProof(proof, { minRating: 3.5 }).visible).toBe(true);
    expect(formatOfferReviewProof(proof, { minRating: 3.5, minReviews: 10 }).visible).toBe(false);
  });

  it.each([
    null,
    undefined,
    { rating: Number.NaN, reviewCount: 5 },
    { rating: 6, reviewCount: 5 },
    { rating: -1, reviewCount: 5 },
    { rating: 4.5, reviewCount: 2.5 },
    { rating: "4.5", reviewCount: 5 },
  ])("hides malformed proof %j", (proof) => {
    expect(formatOfferReviewProof(proof as never)).toEqual({ visible: false });
  });

  it("strips markup and control characters from the snippet", () => {
    const view = formatOfferReviewProof({
      rating: 4.5,
      reviewCount: 3,
      verifiedSnippet: '<img src=x onerror="alert(1)">So <i>soft</i>\u0007<script>steal()</script>',
    });
    expect(view.visible && view.snippet).toBe("So soft");
    expect(sanitizeReviewSnippet("x".repeat(300))).toHaveLength(140);
    expect(sanitizeReviewSnippet("<br/>")).toBeUndefined();
  });
});

describe("<OfferReviewBadge>", () => {
  it("renders semantic, accessible markup", () => {
    const html = renderToStaticMarkup(
      <OfferReviewBadge
        className="badge"
        proof={{ rating: 4.9, reviewCount: 128, verifiedSnippet: "Best <b>gift</b> ever" }}
      />,
    );
    expect(html).toContain('aria-label="4.9 out of 5 stars from 128 verified reviews"');
    expect(html).toContain('role="img"');
    expect(html).toContain('class="badge"');
    expect(html).toContain("4.9 (128 reviews)");
    expect(html).toContain(">\u2605\u2605\u2605\u2605\u2605</span>");
    expect(html).toContain("<q>Best gift ever</q>");
    expect(html).not.toContain("<b>");
  });

  it("escapes anything left in the snippet and can omit it", () => {
    const html = renderToStaticMarkup(
      <OfferReviewBadge
        proof={{ rating: 4.2, reviewCount: 9, verifiedSnippet: 'say "hi" & bye' }}
      />,
    );
    expect(html).toContain("say &quot;hi&quot; &amp; bye");
    const bare = renderToStaticMarkup(
      <OfferReviewBadge
        showSnippet={false}
        proof={{ rating: 4.2, reviewCount: 9, verifiedSnippet: "x" }}
      />,
    );
    expect(bare).not.toContain("<q");
  });

  it("renders nothing when the proof is ineligible or missing", () => {
    expect(
      renderToStaticMarkup(<OfferReviewBadge proof={{ rating: 3.2, reviewCount: 40 }} />),
    ).toBe("");
    expect(renderToStaticMarkup(<OfferReviewBadge proof={undefined} />)).toBe("");
    expect(
      renderToStaticMarkup(
        <OfferReviewBadge minReviews={50} proof={{ rating: 4.8, reviewCount: 40 }} />,
      ),
    ).toBe("");
  });
});
