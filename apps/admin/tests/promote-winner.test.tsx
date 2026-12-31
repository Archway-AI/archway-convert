// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PromoteWinner } from "../src/app/promote-winner";

const digest = "a".repeat(64);
const tenantId = "2addbd77-1599-4bd3-953b-24a2e136b818";
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <PromoteWinner
        provenLift
        experimentKey="pair"
        winnerVariantKey="variant"
        experimentName="Checkout test"
        surface="thank_you"
        expectedTenantId={tenantId}
        expectedVersion={7}
        expectedDigest={digest}
        storeLabel="live-merchant.myshopify.com"
      />,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
const button = (name: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent === name)!;
const press = (name: string) => act(async () => button(name).click());

it("shows what a promotion does and keeps Cancel secondary", async () => {
  expect(button("Promote winner").dataset["variant"]).toBe("primary");
  await press("Promote winner");
  for (const text of [
    "variant",
    "Checkout test",
    "This ends the test right away and publishes the winning version to your store.",
  ])
    expect(document.body.textContent).toContain(text);
  const facts = [...document.querySelectorAll(".promotion-facts dt")].map((label) => [
    label.textContent,
    label.nextElementSibling?.textContent,
  ]);
  expect(facts).toContainEqual(["Location", "Thank-you page"]);
  expect(facts).toContainEqual(["Store", "live-merchant.myshopify.com"]);
  expect(button("Confirm promote").dataset["variant"]).toBe("primary");
  expect(button("Cancel").dataset["variant"]).toBe("secondary");
  await press("Cancel");
  expect(button("Promote winner").disabled).toBe(false);
});

it.each([
  [
    409,
    "tenant_mismatch",
    "The active store changed. Refresh to verify the store before promoting.",
    true,
  ],
  [
    409,
    "promotion_failed",
    "The experiment or store settings changed. Reload results to review before promoting.",
    true,
  ],
  [403, "store_selection_required", "Select a store in Archway Console before promoting.", false],
  [403, "promotion_failed", "Promotion failed. Try again.", false],
  [502, "api_unavailable", "Promotion failed. Try again.", false],
])("explains %s %s", async (status, error, message, blocked) => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error }, { status }));
  vi.stubGlobal("fetch", send);
  await press("Promote winner");
  await press("Confirm promote");
  expect(JSON.parse(String(send.mock.calls[0]![1]?.body))).toEqual({
    experimentKey: "pair",
    winnerVariantKey: "variant",
    expectedTenantId: tenantId,
    expectedVersion: 7,
    expectedDigest: digest,
  });
  expect(container.querySelector("[role=alert]")?.textContent).toBe(message);
  expect(button("Promote winner").disabled).toBe(blocked);
});
