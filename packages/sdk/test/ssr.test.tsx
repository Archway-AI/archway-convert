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
