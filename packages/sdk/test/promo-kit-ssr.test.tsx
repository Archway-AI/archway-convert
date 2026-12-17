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
