// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { ConvertProvider } from "../src/react/hooks.js";
import { QuantityBreakSelector, BundleBuilder } from "../src/react/quantity-breaks.js";

const cart = { currencyCode: "USD", subtotalCents: 0, lines: [] };
const props = {
  cart,
  onCartLinesAdd: vi.fn(),
  onCartLinesRemove: vi.fn(),
  onCartLinesUpdate: vi.fn(),
  onLaunchConfigurator: vi.fn(),
  telemetry: vi.fn(),
};
const input = { variantId: "a", unitPriceCents: 100 };
const config = {
  tiers: [
    { minQuantity: 1, reward: { type: "percent_off", percent: 0 } },
    { minQuantity: 3, reward: { type: "percent_off", percent: 20 }, badge: "Value" },
  ],
  sellingPlanId: "monthly",
  addons: [{ variantId: "b", label: "Extra", unitPriceCents: 50 }],
} as const;
const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
it("groups native radio buttons and submits selected extras and plan once", async () => {
  const tree = (
    <ConvertProvider {...props}>
      <QuantityBreakSelector config={config} input={input} />
    </ConvertProvider>
  );
  expect(renderToString(tree)).toContain("<legend>Quantity</legend>");
  act(() => root.render(tree));
  const radios = container.querySelectorAll<HTMLInputElement>("input[type=radio]");
  expect(radios[0]?.checked).toBe(true);
  expect(radios[1]?.name).toBe(radios[0]?.name);
  act(() => radios[1]!.click());
  for (const box of container.querySelectorAll<HTMLInputElement>("input[type=checkbox]"))
    act(() => box.click());
  expect(container.querySelector("output")?.textContent).toContain("$2.90");
  await act(async () => {
    container.querySelector("button")!.click();
    container.querySelector("button")!.click();
  });
  expect(props.onCartLinesAdd).toHaveBeenCalledExactlyOnceWith([
    { merchandiseId: "a", quantity: 3, attributes: [], sellingPlanId: "monthly" },
    { merchandiseId: "b", quantity: 1, attributes: [] },
  ]);
});
it("routes configured packs without adding incomplete lines", async () => {
  act(() =>
    root.render(
      <ConvertProvider {...props}>
        <QuantityBreakSelector
          config={{
            ...config,
            bundleKey: "pack",
            attributeBinding: { mode: "requires_configuration", configuratorFlowKey: "setup" },
          }}
          input={{ ...input, quantity: 3 }}
        />
      </ConvertProvider>,
    ),
  );
  await act(async () => container.querySelector("button")!.click());
  expect(props.onLaunchConfigurator).toHaveBeenCalledWith(
    expect.objectContaining({ bundleKey: "pack", quantity: 3 }),
  );
  expect(props.onCartLinesAdd).not.toHaveBeenCalled();
  expect(props.telemetry).toHaveBeenCalledWith({
    event: "configurator_started",
    variantId: "a",
    bundleKey: "pack",
    configuratorFlowKey: "setup",
  });
});
it("enables bundle submission only at the required size", async () => {
  act(() =>
    root.render(
      <ConvertProvider {...props}>
        <BundleBuilder
          config={{ requiredCount: 2, bundleKey: "set" }}
          items={[{ ...input, label: "First" }]}
        />
      </ConvertProvider>,
    ),
  );
  const button = container.querySelector("button")!;
  const number = container.querySelector("input")!;
  expect(button.disabled).toBe(true);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(number, "2");
    number.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  expect(props.onCartLinesAdd).toHaveBeenCalledExactlyOnceWith([
    { merchandiseId: "a", quantity: 2, attributes: [{ key: "_bundle_key", value: "set" }] },
  ]);
});

it("allows choosing a smaller pack when the initial quantity falls between tiers", () => {
  act(() =>
    root.render(
      <ConvertProvider {...props}>
        <QuantityBreakSelector config={config} input={{ ...input, quantity: 2 }} />
      </ConvertProvider>,
    ),
  );
  const radio = container.querySelector<HTMLInputElement>("input[type=radio]")!;
  expect(radio.checked).toBe(false);
  act(() => radio.click());
  expect(container.querySelector("output")?.textContent).toContain("1 ×");
});
