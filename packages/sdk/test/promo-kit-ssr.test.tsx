import { renderToString } from "react-dom/server";
import { expect, it } from "vitest";
import {
  AnnouncementBar,
  PromoCountdownBar,
  PromoOverlay,
  TrustBadgeStrip,
} from "../src/react/promo-kit.js";

it("renders all promo components without browser APIs or disclosing a gated coupon", () => {
  expect(typeof window).toBe("undefined");
  const context = { pathname: "/" };
  const html = renderToString(
    <>
      <AnnouncementBar>Original announcement</AnnouncementBar>
      <AnnouncementBar
        config={{ key: "shipping", enabled: true, messages: ["Free delivery"] }}
        input={{ context }}
      />
      <PromoCountdownBar config={{ mode: "fixed", endsAtIso: "1970-01-01T00:01:02Z" }} nowMs={0} />
      <TrustBadgeStrip items={[{ id: "secure", label: "Secure payment" }]} />
      <PromoOverlay
        open
        config={{
          key: "offers",
          enabled: true,
          triggers: [{ type: "exit_intent" }],
          heading: "Signup",
          leadCapture: { channels: ["email"], consentRequired: true, consentText: "Accept offers" },
          incentive: { couponCode: "SECRET" },
        }}
        input={{ context, nowMs: 0, exitIntent: true }}
        onDismiss={() => {}}
      />
    </>,
  );
  for (const expected of [
    "Original announcement",
    "Free delivery",
    "00:00:01:02",
    "Secure payment",
    "<dialog",
    "Accept offers",
  ])
    expect(html).toContain(expected);
  expect(html).not.toContain("SECRET");
});

it("M-5.2 renders every promo link with rel=noopener noreferrer", () => {
  const context = { pathname: "/" };
  const html = renderToString(
    <>
      <AnnouncementBar
        config={{
          key: "shipping",
          enabled: true,
          messages: ["Free delivery"],
          ctaHref: "https://example.org/shop",
          ctaLabel: "Shop now",
        }}
        input={{ context }}
      />
      <PromoOverlay
        open
        config={{
          key: "offers",
          enabled: true,
          triggers: [{ type: "exit_intent" }],
          heading: "Signup",
          ctaHref: "https://example.org/offers",
          ctaLabel: "See offers",
          leadCapture: {
            channels: ["email"],
            consentRequired: true,
            consentText: "Accept offers",
            privacyPolicyHref: "https://example.org/privacy",
          },
        }}
        input={{ context, nowMs: 0, exitIntent: true }}
        onDismiss={() => {}}
      />
    </>,
  );
  const anchors = html.match(/<a\b[^>]*>/g) ?? [];
  expect(anchors).toHaveLength(3);
  for (const anchor of anchors) expect(anchor).toContain('rel="noopener noreferrer"');
});

it("M-5.2 keeps relative storefront links free of noreferrer so internal attribution survives", () => {
  const context = { pathname: "/" };
  const html = renderToString(
    <>
      <AnnouncementBar
        config={{
          key: "shipping",
          enabled: true,
          messages: ["Free delivery"],
          ctaHref: "/collections/sale",
          ctaLabel: "Shop now",
        }}
        input={{ context }}
      />
      <PromoOverlay
        open
        config={{
          key: "offers",
          enabled: true,
          triggers: [{ type: "exit_intent" }],
          heading: "Signup",
          ctaHref: "/collections/offers",
          ctaLabel: "See offers",
          leadCapture: {
            channels: ["email"],
            consentRequired: true,
            consentText: "Accept offers",
            privacyPolicyHref: "/privacy",
          },
        }}
        input={{ context, nowMs: 0, exitIntent: true }}
        onDismiss={() => {}}
      />
    </>,
  );
  const anchors = html.match(/<a\b[^>]*>/g) ?? [];
  expect(anchors).toHaveLength(3);
  for (const anchor of anchors) {
    expect(anchor).not.toContain("noreferrer");
    expect(anchor).not.toContain("rel=");
  }
});
