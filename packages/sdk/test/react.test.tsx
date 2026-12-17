/// <reference lib="es2024.promise" />
// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import {
  ConvertProvider,
  useConvertContext,
  useCartAddon,
  useAddon,
  useCrossSell,
  useCrossSellOfferAction,
  useSubscriptionUpgrade,
  useProgressBar,
  ProgressBar,
  AddonToggle,
  SubscriptionToggle,
} from "../src/react/index.js";
const line = { lineId: "l", variantId: "v", quantity: 1, unitPriceCents: 500, productId: "p" };
const cart = { currencyCode: "USD", subtotalCents: 500, lines: [line] };
const config = { tiers: [{ thresholdCents: 1000, rewardType: "free_shipping" }] } as const;
const addon = { variantId: "wrap" };
const plans = [{ sellingPlanId: "monthly", discountPercent: 10 }];
const candidate = {
  variantId: "extra",
  actionType: "static_variants",
  sourceRuleId: "r",
  score: 1,
  customAttributes: [],
} as const;
const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;
function callbacks() {
  return {
    cart: { ...cart, lines: [line] },
    onCartLinesAdd: vi.fn(),
    onCartLinesRemove: vi.fn(),
    onCartLinesUpdate: vi.fn(),
    telemetry: vi.fn(),
  };
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
function Outside() {
  useConvertContext();
  return null;
}
it("requires a provider", () => {
  expect(() => renderToString(<Outside />)).toThrow(/ConvertProvider/);
});
it("renders accessible progress and switches with custom content", () => {
  const props = callbacks();
  act(() =>
    root.render(
      <ConvertProvider {...props}>
        <ProgressBar config={config} label="Rewards">
          {(state) => state.remainingCents}
        </ProgressBar>
        <AddonToggle
          config={addon}
          label="Wrap"
          render={(state) => (state.enabled ? "Remove" : "Add")}
        />
        <SubscriptionToggle line={line} sellingPlans={plans} label="Subscribe" />
      </ConvertProvider>,
    ),
  );
  const bar = container.querySelector("[role=progressbar]")!;
  expect(
    ["aria-valuemin", "aria-valuenow", "aria-valuemax", "aria-label"].map((key) =>
      bar.getAttribute(key),
    ),
  ).toEqual(["0", "50", "100", "Rewards"]);
  expect(bar.textContent).toBe("500");
  const switches = container.querySelectorAll("button[role=switch]");
  expect(switches.length).toBe(2);
  expect(switches[0]?.textContent).toBe("Add");
  for (const button of switches) {
    expect(button.getAttribute("aria-checked")).toBe("false");
    expect(button.getAttribute("aria-busy")).toBe("false");
  }
});
it("guards same-tick clicks, shows optimistic state and rolls back on rejection", async () => {
  const props = callbacks();
  const deferred = Promise.withResolvers<void>();
  props.onCartLinesAdd.mockReturnValueOnce(deferred.promise);
  let state: ReturnType<typeof useCartAddon>;
  function Probe() {
    state = useCartAddon(addon);
    return null;
  }
  act(() =>
    root.render(
      <ConvertProvider {...props}>
        <Probe />
      </ConvertProvider>,
    ),
  );
  act(() => {
    void state.toggle();
    void state.toggle();
  });
  expect(props.onCartLinesAdd).toHaveBeenCalledExactlyOnceWith([
    { merchandiseId: "wrap", quantity: 1, attributes: [] },
  ]);
  expect(state!).toMatchObject({ enabled: true, loading: true });
  await act(async () => deferred.reject(new Error("offline")));
  expect(state!).toMatchObject({
    enabled: false,
    loading: false,
    error: expect.objectContaining({ message: "offline" }),
  });
  expect(props.telemetry).not.toHaveBeenCalled();
  await act(async () => {
    await state.toggle();
  });
  expect(state!.error).toBeNull();
  expect(props.telemetry).toHaveBeenCalledWith({
    event: "cart_addon_toggled",
    variantId: "wrap",
    enabled: true,
  });
});
it("uses cart state and emits successful cross-sell and subscription changes", async () => {
  const props = callbacks();
  let sell: ReturnType<typeof useCrossSell>;
  let subscription: ReturnType<typeof useSubscriptionUpgrade>;
  function Cart() {
    sell = useCrossSell({ candidates: [candidate] });
    subscription = useSubscriptionUpgrade(line, plans);
    return useProgressBar(config).overallProgressPercent;
  }
  act(() =>
    root.render(
      <ConvertProvider {...props}>
        <Cart />
      </ConvertProvider>,
    ),
  );
  expect(container.textContent).toBe("50");
  await act(async () => {
    await sell.add(sell.offers[0]!, 2, "monthly");
    await subscription.switchTo("monthly");
  });
  expect(props.onCartLinesAdd).toHaveBeenCalledWith([
    { merchandiseId: "extra", quantity: 2, attributes: [], sellingPlanId: "monthly" },
  ]);
  expect(props.onCartLinesUpdate).toHaveBeenCalledWith([{ id: "l", sellingPlanId: "monthly" }]);
  expect(props.telemetry.mock.calls).toEqual([
    [
      {
        event: "cart_cross_sell_added",
        variantId: "extra",
        quantity: 2,
        sourceRuleId: "r",
        sellingPlanId: "monthly",
      },
    ],
    [{ event: "subscription_switch_toggled", lineId: "l", sellingPlanId: "monthly" }],
  ]);
});
it("shows pending removal and switches back to one-time", async () => {
  const props = callbacks();
  props.cart.lines.push({ ...line, variantId: "wrap", lineId: "w" });
  const pending = Promise.withResolvers<void>();
  props.onCartLinesRemove.mockReturnValue(pending.promise);
  act(() =>
    root.render(
      <ConvertProvider {...props}>
        <AddonToggle config={addon} label="Wrap" />
        <SubscriptionToggle
          line={{ ...line, sellingPlanId: "monthly" }}
          sellingPlans={plans}
          label="Monthly"
        />
      </ConvertProvider>,
    ),
  );
  const [wrap, monthly] = container.querySelectorAll("button");
  expect(wrap!.getAttribute("aria-checked")).toBe("true");
  act(() => wrap!.click());
  expect(wrap!.dataset).toMatchObject({ state: "unchecked", busy: "true" });
  expect(wrap!.disabled).toBe(true);
  expect(wrap!.getAttribute("aria-busy")).toBe("true");
  expect(wrap!.getAttribute("aria-checked")).toBe("false");
  expect(props.onCartLinesRemove).toHaveBeenCalledWith(["w"]);
  await act(async () => {
    pending.resolve();
    monthly!.click();
  });
  expect(props.telemetry).toHaveBeenCalledWith({
    event: "cart_addon_toggled",
    variantId: "wrap",
    enabled: false,
    lineIds: ["w"],
  });
  expect(props.onCartLinesUpdate).toHaveBeenCalledWith([{ id: "l", sellingPlanId: null }]);
});
it("blocks ineligible plans before submitting a cart update", async () => {
  const props = callbacks();
  let subscription: ReturnType<typeof useSubscriptionUpgrade>;
  function Probe() {
    subscription = useSubscriptionUpgrade(line, plans);
    return null;
  }
  act(() =>
    root.render(
      <ConvertProvider {...props}>
        <Probe />
      </ConvertProvider>,
    ),
  );
  await act(async () => {
    await subscription.switchTo("unavailable");
  });
  expect(props.onCartLinesUpdate).not.toHaveBeenCalled();
  expect(subscription!.error).toBeInstanceOf(RangeError);
  expect(props.telemetry).not.toHaveBeenCalled();
});

it("forwards HTML and ARIA props and distinguishes empty progress from fractional progress", () => {
  act(() =>
    root.render(
      <ConvertProvider {...callbacks()}>
        <ProgressBar
          id="bar"
          style={{ color: "red" }}
          config={{ tiers: [{ thresholdCents: 1500, rewardType: "free_shipping" }] }}
          aria-valuetext="One third"
          aria-label="Shipping"
        />
        <ProgressBar id="empty" config={{ tiers: [] }}>
          No rewards
        </ProgressBar>
        <AddonToggle config={addon} className="wrap" aria-describedby="terms" disabled>
          Wrap
        </AddonToggle>
        <SubscriptionToggle
          line={{ ...line, sellingPlanId: "monthly" }}
          sellingPlans={plans}
          data-testid="monthly"
          disabled
          render={() => "Subscribe"}
        />
      </ConvertProvider>,
    ),
  );
  const bar = container.querySelector<HTMLElement>("#bar")!;
  expect(bar.style.color).toBe("red");
  expect(bar.getAttribute("aria-valuenow")).toBe("33");
  expect(bar.getAttribute("aria-valuetext")).toBe("One third");
  expect(bar.getAttribute("aria-label")).toBe("Shipping");
  expect(container.querySelector("#empty")!.hasAttribute("aria-valuenow")).toBe(false);
  const wrap = container.querySelector<HTMLButtonElement>(".wrap")!;
  expect(wrap.getAttribute("aria-describedby")).toBe("terms");
  expect(wrap.disabled).toBe(true);
  const monthly = container.querySelector<HTMLButtonElement>("[data-testid=monthly]")!;
  expect(monthly.disabled).toBe(true);
  expect(monthly.dataset).toMatchObject({ state: "checked", busy: "false" });
  expect(monthly.hasAttribute("aria-label")).toBe(false);
});

it("excludes cart variants by default, supports opting out and checks cart currency", () => {
  const candidates = [{ ...candidate, variantId: "v" }, candidate];
  function Probe() {
    const filtered = useCrossSell({ candidates, maxItems: 1 });
    const all = useCrossSell({ candidates, excludeInCart: false });
    const progress = useProgressBar({ ...config, currencyCode: "EUR" });
    return [filtered.offers[0]?.variantId, all.offers.length, progress.currencyMismatch].join("/");
  }
  act(() =>
    root.render(
      <ConvertProvider {...callbacks()}>
        <Probe />
      </ConvertProvider>,
    ),
  );
  expect(container.textContent).toBe("extra/2/true");
});

it("keeps the cart usable with malformed local rules", () => {
  const ruleset = { id: "r", name: "Invalid", version: 1, enabled: true, rules: [null] };
  function Probe() {
    // @ts-expect-error A malformed ruleset can arrive from JSON.
    return useCrossSell({ ruleset }).offers.length;
  }
  act(() =>
    root.render(
      <ConvertProvider {...callbacks()}>
        <Probe />
      </ConvertProvider>,
    ),
  );
  expect(container.textContent).toBe("0");
});

it("isolates concurrent add-ons and clears only the current variant's error", async () => {
  const props = callbacks();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  props.onCartLinesAdd.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  let state: ReturnType<typeof useCartAddon>;
  function Probe({ variantId }: { variantId: string }) {
    state = useCartAddon({ variantId });
    return null;
  }
  function show(id: string) {
    act(() =>
      root.render(
        <ConvertProvider {...props}>
          <Probe variantId={id} />
        </ConvertProvider>,
      ),
    );
  }
  show("a");
  act(() => {
    void state.toggle();
  });
  show("b");
  expect(state!).toMatchObject({ loading: false, enabled: false, error: null });
  act(() => {
    void state.toggle();
  });
  show("a");
  expect(state!.loading).toBe(true);
  act(() => {
    void state.toggle();
  });
  expect(props.onCartLinesAdd).toHaveBeenCalledTimes(2);
  await act(async () => first.reject(new Error("a failed")));
  expect(state!.error?.message).toBe("a failed");
  show("b");
  expect(state!).toMatchObject({ loading: true, enabled: true, error: null });
  await act(async () => second.resolve());
  show("a");
  act(() => state.clearError());
  expect(state!.error).toBeNull();
});

it("isolates pending plan changes by line and skips unchanged selling plans", async () => {
  const props = callbacks();
  const deferred = Promise.withResolvers<void>();
  let state: ReturnType<typeof useSubscriptionUpgrade>;
  function Probe({ id }: { id: string }) {
    state = useSubscriptionUpgrade({ ...line, lineId: id, sellingPlanId: "monthly" }, plans);
    return null;
  }
  function show(id: string) {
    act(() =>
      root.render(
        <ConvertProvider {...props}>
          <Probe id={id} />
        </ConvertProvider>,
      ),
    );
  }
  show("a");
  await act(async () => {
    await state.switchTo("monthly");
  });
  expect(props.onCartLinesUpdate).not.toHaveBeenCalled();
  expect(props.telemetry).not.toHaveBeenCalled();
  props.onCartLinesUpdate.mockReturnValueOnce(deferred.promise);
  act(() => {
    void state.switchTo(null);
  });
  show("b");
  expect(state!).toMatchObject({ activeSellingPlanId: "monthly", loading: false });
  await act(async () => {
    await state.switchTo(null);
  });
  expect(props.onCartLinesUpdate).toHaveBeenLastCalledWith([{ id: "b", sellingPlanId: null }]);
  await act(async () => deferred.reject(new Error("a failed")));
  expect(state!.error).toBeNull();
  show("a");
  expect(state!.error?.message).toBe("a failed");
});

it("preserves stable context and uses the latest callbacks across renders", async () => {
  let state: ReturnType<typeof useCartAddon>;
  const contexts = new Set();
  function Probe() {
    contexts.add(useConvertContext());
    state = useCartAddon(addon);
    return null;
  }
  function show(props: ReturnType<typeof callbacks>) {
    act(() =>
      root.render(
        <ConvertProvider {...props}>
          <Probe />
        </ConvertProvider>,
      ),
    );
  }
  const initial = callbacks();
  show(initial);
  const toggle = state!.toggle;
  show(initial);
  expect(contexts.size).toBe(1);
  const next = callbacks();
  const deferred = Promise.withResolvers<void>();
  next.onCartLinesAdd.mockReturnValueOnce(deferred.promise);
  show(next);
  act(() => {
    void toggle();
  });
  expect(next.onCartLinesAdd).toHaveBeenCalledOnce();
  const latest = callbacks();
  show(latest);
  await act(async () => deferred.resolve());
  expect(next.telemetry).not.toHaveBeenCalled();
  expect(latest.telemetry).toHaveBeenCalledOnce();
});

it("preserves provider pricing and plans gifts from explicit lines without submitting changes", () => {
  const props = callbacks();
  const giftConfig = {
    giftMarkerAttributeKey: "reward",
    excludedVariantIds: ["wrap"],
    tiers: [{ thresholdCents: 500, rewardType: "free_gift", giftVariantId: "gift" }],
  } as const;
  const gift = {
    ...line,
    lineId: "g",
    variantId: "gift",
    attributes: [{ key: "reward", value: "true" }],
  };
  const wrap = { ...line, lineId: "w", variantId: "wrap" };
  function Probe() {
    const legacy = useProgressBar(config);
    const progress = useProgressBar(giftConfig, [line, wrap]);
    const dropped = useProgressBar(giftConfig);
    expect(legacy.remainingCents).toBe(750);
    expect(progress).toMatchObject({
      eligibleSubtotalCents: 500,
      excludedSubtotalCents: 500,
      freeGiftMutations: [
        { action: "add", line: { merchandiseId: "gift", attributes: gift.attributes } },
      ],
    });
    expect(dropped).toMatchObject({
      eligibleSubtotalCents: 0,
      freeGiftMutations: [{ action: "remove", lineIds: ["g"] }],
    });
    return null;
  }
  renderToString(
    <ConvertProvider {...props} cart={{ ...cart, subtotalCents: 250, lines: [gift, wrap] }}>
      <Probe />
    </ConvertProvider>,
  );
  expect(props.onCartLinesAdd).not.toHaveBeenCalled();
  expect(props.onCartLinesRemove).not.toHaveBeenCalled();
});

it("offers paired add-ons only with their anchor and exposes orphan plans on removal", async () => {
  const props = callbacks();
  const paired = { ...addon, requiredProductIds: ["p"] };
  const wrap = { ...line, lineId: "w", variantId: "wrap", productId: "wrap" };
  const other = { ...line, productId: "other" };
  let state: ReturnType<typeof useAddon>;
  function Probe() {
    state = useAddon(paired);
    const onlyAddons = useCartAddon(addon, [wrap, other], ["wrap", "v"]);
    expect(onlyAddons.eligible).toBe(false);
    return <AddonToggle config={paired} label="Wrap" />;
  }
  function show(lines: typeof cart.lines) {
    act(() =>
      root.render(
        <ConvertProvider {...props} cart={{ ...cart, lines }}>
          <Probe />
        </ConvertProvider>,
      ),
    );
  }
  show([other]);
  expect(container.querySelector("button")).toBeNull();
  expect(await state!.toggle()).toBe(false);
  expect(props.onCartLinesAdd).not.toHaveBeenCalled();
  show([line]);
  expect(container.textContent).toBe("Wrap");
  expect(state!).toMatchObject({ eligible: true, orphanRemoval: null });
  show([other, wrap]);
  expect(state!).toMatchObject({
    eligible: false,
    orphanRemoval: { action: "remove", lineIds: ["w"] },
  });
  expect(props.onCartLinesRemove).not.toHaveBeenCalled();
});

it("keeps gift thresholds on the same pricing basis before and after a gift arrives", () => {
  const props = callbacks();
  const rules = {
    tiers: [{ thresholdCents: 500, rewardType: "free_gift", giftVariantId: "gift" }],
  } as const;
  const gift = {
    ...line,
    variantId: "gift",
    lineId: "g",
    attributes: [{ key: "_archway_convert_gift", value: "true" }],
  };
  function Probe() {
    return useProgressBar(rules)
      .freeGiftMutations.map((mutation) => mutation.action)
      .join();
  }
  for (const [lines, expected] of [
    [[line], "add"],
    [[line, gift], ""],
  ] as const) {
    act(() =>
      root.render(
        <ConvertProvider {...props} cart={{ ...cart, lines, subtotalCents: 400 }}>
          <Probe />
        </ConvertProvider>,
      ),
    );
    expect(container.textContent).toBe(expected);
  }
});

it("ignores sibling add-ons when displaying the toggle", () => {
  act(() =>
    root.render(
      <ConvertProvider {...callbacks()}>
        <AddonToggle config={addon} label="Wrap" allAddonVariantIds={["v", "wrap"]} />
      </ConvertProvider>,
    ),
  );
  expect(container.querySelector("button")).toBeNull();
});

it("routes cross-sells and add-ons through the provider without issuing direct mutations", async () => {
  const props = { ...callbacks(), onLaunchConfigurator: vi.fn() };
  const attributeBinding = {
    mode: "requires_configuration",
    configuratorFlowKey: "setup",
    prefillAttributes: [{ key: "note", value: "private" }],
  } as const;
  const offer = { ...candidate, attributeBinding };
  let sell: ReturnType<typeof useCrossSell>;
  let extra: ReturnType<typeof useCartAddon>;
  let action: ReturnType<typeof useCrossSellOfferAction>;
  function Probe() {
    sell = useCrossSell({ candidates: [offer] });
    extra = useCartAddon({ ...addon, attributeBinding });
    action = useCrossSellOfferAction(offer);
    return action.action.kind;
  }
  act(() =>
    root.render(
      <ConvertProvider {...props}>
        <Probe />
      </ConvertProvider>,
    ),
  );
  expect(container.textContent).toBe("launch_configurator");
  await act(async () => {
    await sell.add(sell.offers[0]!, 2);
    await extra.toggle();
    await action.execute();
  });
  expect(props.onCartLinesAdd).not.toHaveBeenCalled();
  expect(props.onLaunchConfigurator).toHaveBeenCalledTimes(3);
  expect(props.onLaunchConfigurator.mock.calls[0]?.[0]).toMatchObject({ quantity: 2 });
  expect(props.telemetry).toHaveBeenCalledTimes(3);
  expect(props.telemetry.mock.calls[1]?.[0]).toEqual({
    event: "configurator_started",
    variantId: "wrap",
    configuratorFlowKey: "setup",
  });
});

it("guards a raw candidate against bypassing the binding and ignores declined launches", async () => {
  const props = { ...callbacks(), onLaunchConfigurator: vi.fn(() => false) };
  let sell: ReturnType<typeof useCrossSell>;
  function Probe() {
    sell = useCrossSell({
      candidates: [candidate],
      attributeBindings: {
        extra: { mode: "requires_configuration", configuratorFlowKey: "setup" },
      },
    });
    const progress = useProgressBar({
      mode: "quantity",
      tiers: [{ thresholdQuantity: 2, rewardType: "free_shipping" }],
    });
    return progress.remainingQuantity;
  }
  act(() =>
    root.render(
      <ConvertProvider {...props} cart={{ ...cart, subtotalCents: 1000 }}>
        <Probe />
      </ConvertProvider>,
    ),
  );
  expect(container.textContent).toBe("1");
  await act(async () => {
    expect(await sell.add(candidate)).toBe(false);
  });
  expect(props.onLaunchConfigurator).toHaveBeenCalledOnce();
  expect(props.onCartLinesAdd).not.toHaveBeenCalled();
  expect(props.telemetry).not.toHaveBeenCalled();
});

it("respects a configuration requirement supplied when adding an unbound offer", async () => {
  const props = { ...callbacks(), onLaunchConfigurator: vi.fn() };
  let sell: ReturnType<typeof useCrossSell>;
  function Probe() {
    sell = useCrossSell({ candidates: [candidate] });
    return null;
  }
  act(() =>
    root.render(
      <ConvertProvider {...props}>
        <Probe />
      </ConvertProvider>,
    ),
  );
  await act(async () => {
    await sell.add({
      ...candidate,
      attributeBinding: { mode: "requires_configuration", configuratorFlowKey: "setup" },
    });
  });
  expect(props.onLaunchConfigurator).toHaveBeenCalledOnce();
  expect(props.onCartLinesAdd).not.toHaveBeenCalled();
});
