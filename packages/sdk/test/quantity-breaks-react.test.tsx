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
  expect(renderToString(tree)).toContain(">Quantity</strong>");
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
  expect(container.querySelector<HTMLInputElement>("input[type=number]")?.value).toBe("1");
  expect(container.querySelector("output")?.textContent).toContain("Total$1.00");
});

it.each([
  ["USD", "$0.80", "$3.20"],
  ["JPY", "¥80", "¥320"],
  ["KWD", "KWD 0.080", "KWD 0.320"],
])(
  "prices entered quantities in %s and submits the same units",
  async (currencyCode, savings, total) => {
    act(() =>
      root.render(
        <ConvertProvider {...props} cart={{ ...cart, currencyCode }}>
          <QuantityBreakSelector config={config} input={input} />
        </ConvertProvider>,
      ),
    );
    expect(container.querySelectorAll("li")).toHaveLength(2);
    const field = container.querySelector<HTMLInputElement>("input[type=number]")!;
    function enter(value: string) {
      act(() => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(
          field,
          value,
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    enter("");
    expect(container.querySelector("button")!.disabled).toBe(true);
    enter("4");
    expect(container.querySelector("output")?.textContent).toContain("Savings" + savings);
    expect(container.querySelector("output")?.textContent).toContain("Total" + total);
    await act(async () => container.querySelector("button")!.click());
    expect(props.onCartLinesAdd).toHaveBeenCalledExactlyOnceWith([
      { merchandiseId: "a", quantity: 4, attributes: [] },
    ]);
  },
);
it("allows store wording for a single item without changing the quantity", () => {
  const tree = (
    <ConvertProvider {...props}>
      <QuantityBreakSelector
        config={config}
        input={input}
        label="Chalk mug"
        singleItemLabel="One mug"
      />
    </ConvertProvider>
  );
  act(() => root.render(tree));
  expect(container.querySelector("li")?.textContent).toContain("One mug");
  expect(container.querySelector<HTMLInputElement>("input[type=number]")?.value).toBe("1");
});
it("keeps fixed slot quantities and prices through a failed bundle add and retry", async () => {
  const add = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValueOnce(true);
  act(() =>
    root.render(
      <ConvertProvider {...props} onCartLinesAdd={add}>
        <BundleBuilder
          config={{
            requiredCount: 3,
            bundleKey: "dinner",
            reward: { type: "percent_off", percent: 10 },
            slots: [
              { key: "bowl", min: 1, max: 1 },
              { key: "mug", min: 2, max: 2 },
            ],
          }}
          items={[
            { label: "Bowl", variantId: "b", slotKey: "bowl", unitPriceCents: 9200 },
            { label: "Mug", variantId: "m", slotKey: "mug", unitPriceCents: 2500 },
          ]}
        />
      </ConvertProvider>,
    ),
  );
  expect(container.querySelector("h2")?.textContent).toBe("Build a box");
  const boxes = container.querySelectorAll<HTMLInputElement>("input[type=checkbox]");
  expect(boxes).toHaveLength(2);
  act(() => boxes[0]!.click());
  expect(container.querySelector("button")!.disabled).toBe(true);
  act(() => boxes[1]!.click());
  expect(container.textContent).toContain("$14.20");
  expect(container.textContent).toContain("$127.80");
  await act(async () => container.querySelector("button")!.click());
  expect(container.querySelector("button")!.textContent).toBe("Try again");
  await act(async () => container.querySelector("button")!.click());
  expect(add.mock.calls[1]).toEqual(add.mock.calls[0]);
  expect(add.mock.calls[1]![0]).toEqual([
    expect.objectContaining({ quantity: 1 }),
    expect.objectContaining({ quantity: 2 }),
  ]);
});
