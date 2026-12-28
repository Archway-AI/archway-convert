// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import {
  CartNoteInput,
  CountdownTimer,
  DiscountCodeInput,
  GiftOptionsPanel,
  SmartCartDrawer,
  TrustSignals,
  WelcomeBackBanner,
} from "../src/react/drawer.js";

const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it("advances the initial clock and stops ticking on expiry", () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  act(() =>
    root.render(<CountdownTimer nowMs={100} config={{ mode: "fixed", deadlineMs: 2100 }} />),
  );
  expect(container.querySelector('[role="timer"]')?.textContent).toBe("00:02");
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(container.textContent).toBe("00:01");
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(container.textContent).toBe("");
  expect(vi.getTimerCount()).toBe(0);
});
it("opens a labeled dialog with composed controls, previews a code and handles cancel", () => {
  const onApply = vi.fn();
  const onChange = vi.fn();
  const onClose = vi.fn();
  act(() =>
    root.render(
      <SmartCartDrawer open onClose={onClose}>
        <WelcomeBackBanner isReturningVisitor savedCartItems={2} />
        <TrustSignals signals={[{ iconKey: "box", label: "Delivery", sublabel: "Tracked" }]} />
        <CartNoteInput value="Order" onChange={onChange} />
        <GiftOptionsPanel
          message="Hello"
          deliveryDate="2028-06-15"
          deliveryConfig={{ todayIso: "2028-06-16" }}
          onMessageChange={onChange}
          onDeliveryDateChange={onChange}
        />
        <DiscountCodeInput
          value=" offer "
          onChange={onChange}
          unlockedCodes={["OFFER"]}
          onApply={onApply}
        />
      </SmartCartDrawer>,
    ),
  );
  const dialog = container.querySelector("dialog")!;
  expect(dialog.open).toBe(true);
  expect(dialog.getAttribute("aria-label")).toBe("Cart");
  expect(dialog.textContent).toContain("Welcome back");
  expect(dialog.textContent).toContain("Tracked");
  expect(dialog.querySelector("textarea")?.value).toBe("Order");
  const date = dialog.querySelector<HTMLInputElement>("input[placeholder='DD MMM YYYY']")!;
  expect(date.value).toBe("15 Jun 2028");
  expect(date.getAttribute("aria-invalid")).toBe("true");
  expect(dialog.textContent).not.toContain("Unlocked");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      date,
      "25 Dec 2028",
    );
    date.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(onChange).toHaveBeenCalledWith("2028-12-25");
  act(() => dialog.querySelectorAll("button")[1]!.click());
  expect(onApply).toHaveBeenCalledWith("offer");
  act(() => {
    dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
  });
  expect(onClose).toHaveBeenCalledOnce();
});
it("only shows the empty drawer when the host confirms it and returns to shopping", () => {
  const onClose = vi.fn();
  act(() =>
    root.render(
      <SmartCartDrawer open onClose={onClose}>
        {null}
      </SmartCartDrawer>,
    ),
  );
  expect(container.textContent).not.toContain("Your cart is empty");
  act(() =>
    root.render(
      <SmartCartDrawer open empty onClose={onClose}>
        {null}
      </SmartCartDrawer>,
    ),
  );
  expect(container.textContent).toContain("Your cart is empty");
  act(() =>
    [...container.querySelectorAll("button")]
      .find((b) => b.textContent === "Continue shopping")!
      .click(),
  );
  expect(onClose).toHaveBeenCalledOnce();
});
