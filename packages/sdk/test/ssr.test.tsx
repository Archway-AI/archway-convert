import { renderToString } from "react-dom/server";
import { expect, it, vi } from "vitest";
import {
  AddonToggle,
  ConvertProvider,
  ProgressBar,
  SubscriptionToggle,
} from "@archway/convert-sdk/react";

it("renders the published React entry in Node without a browser", () => {
  expect(typeof window).toBe("undefined");
  const line = { lineId: "l", variantId: "v", productId: "p", quantity: 1, unitPriceCents: 500 };
  const mutate = vi.fn();
  const html = renderToString(
    <ConvertProvider
      cart={{ lines: [line], subtotalCents: 500, currencyCode: "USD" }}
      onCartLinesAdd={mutate}
      onCartLinesRemove={mutate}
      onCartLinesUpdate={mutate}
    >
      <ProgressBar
        label="Shipping"
        config={{ tiers: [{ thresholdCents: 1000, rewardType: "free_shipping" }] }}
      />
      <AddonToggle label="Wrap" config={{ variantId: "wrap" }} />
      <SubscriptionToggle
        label="Subscribe"
        line={line}
        sellingPlans={[{ sellingPlanId: "monthly", discountPercent: 10 }]}
      />
    </ConvertProvider>,
  );
  expect(html).toContain('aria-valuenow="50"');
  expect(html.match(/role="switch"/g)).toHaveLength(2);
  expect(mutate).not.toHaveBeenCalled();
});

import * as sdk from "@archway/convert-sdk";
import * as reactKit from "@archway/convert-sdk/react";
import * as core from "@archway/convert-sdk/core";

it("shares the published provider and components across the package and React entries", () => {
  for (const key of [
    "SmartCartDrawer",
    "AnnouncementBar",
    "CountdownTimer",
    "TrustSignals",
    "CartNoteInput",
    "GiftOptionsPanel",
    "DiscountCodeInput",
    "WelcomeBackBanner",
    "BundleBuilder",
    "QuantityBreakSelector",
    "useFlowBinding",
    "useCrossSellOfferAction",
    "useQuantityBreaks",
  ] as const) {
    expect(sdk[key]).toBeTypeOf("function");
    expect(sdk[key]).toBe(reactKit[key]);
  }
  expect(sdk.resolveOfferAction).toBe(core.resolveOfferAction);
  const mutate = vi.fn();
  const html = renderToString(
    <reactKit.ConvertProvider
      onCartLinesAdd={mutate}
      onCartLinesRemove={mutate}
      onCartLinesUpdate={mutate}
      cart={{ lines: [], subtotalCents: 0, currencyCode: "USD" }}
    >
      <sdk.SmartCartDrawer open onClose={mutate}>
        <sdk.CountdownTimer config={{ mode: "fixed", deadlineMs: 65000 }} nowMs={0} />
        <sdk.QuantityBreakSelector
          config={{ tiers: [{ minQuantity: 2, reward: { type: "percent_off", percent: 10 } }] }}
          input={{ variantId: "v", unitPriceCents: 100 }}
        />
      </sdk.SmartCartDrawer>
    </reactKit.ConvertProvider>,
  );
  expect(html).toContain("01:05");
  expect(html).toContain("$1.80");
  expect(mutate).not.toHaveBeenCalled();
});
