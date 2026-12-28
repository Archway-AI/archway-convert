// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import {
  AnnouncementBar,
  PromoCountdownBar,
  PromoOverlay,
  TrustBadgeStrip,
} from "../src/react/promo-kit.js";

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
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const context = { pathname: "/offers" };
it("announces the remaining spend and dismisses only the current announcement", () => {
  const onDismiss = vi.fn();
  const show = (key: string, subtotalCents = 0) =>
    act(() =>
      root.render(
        <AnnouncementBar
          config={{
            key,
            enabled: true,
            messages: ["Spend {remaining} more"],
            freeShippingThresholdCents: 1000,
            dismissible: true,
            ctaLabel: "Shop",
            ctaHref: "/shop",
          }}
          input={{
            context,
            cart: {
              currencyCode: "USD",
              subtotalCents,
              lines: subtotalCents
                ? [
                    {
                      lineId: "1",
                      productId: "p",
                      variantId: "v",
                      quantity: 1,
                      unitPriceCents: subtotalCents,
                    },
                  ]
                : [],
            },
          }}
          onDismiss={onDismiss}
        />,
      ),
    );
  show("shipping");
  expect(container.querySelector('[role="status"]')?.textContent).toContain("Spend $10.00 more");
  expect(container.querySelector("progress")?.value).toBe(0);
  expect(container.querySelector("a")?.getAttribute("href")).toBe("/shop");
  act(() => container.querySelector("button")!.click());
  expect(onDismiss).toHaveBeenCalledWith("shipping");
  expect(container.textContent).toBe("");
  show("new", 1000);
  expect(container.querySelector("progress")).toBeNull();
  expect(container.textContent).toContain("Shop");
});

it("keeps ticking after an unchanged clock reading and stops on expiry", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  const config = {
    mode: "evergreen",
    durationSeconds: 1,
    startedAtMs: 0,
    expiredMessage: "Offer ended",
  } as const;
  act(() =>
    root.render(
      <PromoCountdownBar config={{ ...config, onExpire: "show_expired_message" }} nowMs={999} />,
    ),
  );
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(container.querySelector('[role="timer"]')?.textContent).toContain("00:00:00:01");
  now.mockReturnValue(1);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(container.textContent).toBe("Offer ended");
  expect(vi.getTimerCount()).toBe(0);
  act(() => root.render(<PromoCountdownBar config={config} nowMs={999} />));
  expect(container.textContent).toBe("");
});

it("renders only validated trust icons and copy", () => {
  act(() =>
    root.render(
      <TrustBadgeStrip
        items={[
          { id: "returns", label: "Returns", sublabel: "30 days", iconUrl: "/returns.svg" },
          { id: "bad", label: "Hidden", iconUrl: "//invalid" },
        ]}
      />,
    ),
  );
  expect(container.querySelectorAll('ul[role="list"] li')).toHaveLength(1);
  expect(container.querySelector("img")?.getAttribute("src")).toBe("/returns.svg");
  expect(container.textContent).toBe("Returns 30 days");
});

const overlay = {
  config: {
    key: "signup",
    enabled: true,
    heading: "Get offers",
    triggers: [{ type: "exit_intent" }],
    leadCapture: {
      channels: ["email", "sms"],
      consentRequired: true,
      consentText: "I agree to receive offers",
    },
    incentive: { couponCode: "CONFIG" },
  },
  input: { context, nowMs: 0, exitIntent: true },
  open: true,
  onDismiss: vi.fn(),
} as const;
type Reward = { incentive: { couponCode: string } } | void;
function renderOverlay(onLeadCaptured: () => Promise<Reward>) {
  act(() =>
    root.render(<PromoOverlay {...overlay} bridge={{ tenantId: "store", onLeadCaptured }} />),
  );
}
const submit = () => container.querySelector<HTMLButtonElement>("button[type=submit]")!;
const consent = () => container.querySelector<HTMLInputElement>("input[type=checkbox]")!;
it("requires consent, prevents duplicate submissions and reveals the bridge's coupon after delivery", async () => {
  let resolve!: (reward: Reward) => void;
  const promise = new Promise<Reward>((done) => {
    resolve = done;
  });
  const captured = vi.fn(() => promise);
  renderOverlay(captured);
  expect(container.querySelector("dialog")?.open).toBe(true);
  container.querySelector<HTMLInputElement>("input[type=email]")!.value = "visitor@example.org";
  expect(submit().disabled).toBe(true);
  act(() => {
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(captured).not.toHaveBeenCalled();
  act(() => consent().click());
  expect(submit().disabled).toBe(false);
  act(() => submit().click());
  expect(submit().disabled).toBe(true);
  act(() => submit().click());
  expect(captured).toHaveBeenCalledOnce();
  expect(captured).toHaveBeenCalledWith(
    expect.objectContaining({
      email: "visitor@example.org",
      consentGranted: true,
      overlayKey: "signup",
      pagePath: "/offers",
    }),
  );
  expect(container.textContent).not.toContain("SAVE");
  await act(async () => resolve({ incentive: { couponCode: "SAVE" } }));
  expect(container.querySelector("code")?.textContent).toBe("SAVE");
  expect(container.textContent).not.toContain("CONFIG");
  const copy = vi.fn();
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  await act(async () => container.querySelector<HTMLButtonElement>("code + button")!.click());
  expect(copy).toHaveBeenCalledWith("SAVE");
});
it("never reveals a gated overlay's configured coupon when the bridge issues none", async () => {
  const captured = vi.fn(async () => {});
  renderOverlay(captured);
  container.querySelector<HTMLInputElement>("input[type=email]")!.value = "visitor@example.org";
  act(() => consent().click());
  await act(async () => submit().click());
  expect(captured).toHaveBeenCalledOnce();
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Thank you");
  expect(container.querySelector("code")).toBeNull();
  expect(container.textContent).not.toContain("CONFIG");
});
it("resets consent on channel changes and keeps the incentive hidden on failure", async () => {
  const captured = vi.fn(async () => {
    throw new Error("offline");
  });
  renderOverlay(captured);
  act(() => consent().click());
  act(() => container.querySelectorAll<HTMLInputElement>("input[type=radio]")[1]!.click());
  expect(consent().checked).toBe(false);
  container.querySelector<HTMLInputElement>("input[type=tel]")!.value = "+12025550123";
  act(() => consent().click());
  await act(async () => submit().click());
  expect(captured).toHaveBeenCalledWith(
    expect.objectContaining({ channel: "sms", phone: "+12025550123" }),
  );
  expect(container.querySelector('[role="alert"]')).toBeTruthy();
  expect(container.textContent).not.toContain("CONFIG");
  expect(submit().disabled).toBe(false);
});
it("requests dismissal on Escape and backdrop clicks, leaving inner clicks alone", () => {
  renderOverlay(vi.fn());
  const dialog = container.querySelector("dialog")!;
  act(() => dialog.querySelector("h2")!.click());
  expect(overlay.onDismiss).not.toHaveBeenCalled();
  act(() => {
    dialog.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  act(() => dialog.click());
  expect(overlay.onDismiss).toHaveBeenCalledTimes(2);
});

const unsupported = () => {
  throw new Error("unsupported");
};
it("suppresses checkout and falls back to a focused dialog when modal methods throw", () => {
  vi.spyOn(HTMLDialogElement.prototype, "showModal").mockImplementation(unsupported);
  vi.spyOn(HTMLDialogElement.prototype, "close").mockImplementation(unsupported);
  const { heading, key, enabled, triggers, incentive } = overlay.config;
  const config = { heading, key, enabled, triggers, incentive };
  act(() =>
    root.render(
      <PromoOverlay
        {...overlay}
        config={config}
        input={{ ...overlay.input, context: { pathname: "/checkout" } }}
      />,
    ),
  );
  expect(container.querySelector("dialog")).toBeNull();
  act(() => root.render(<PromoOverlay {...overlay} config={config} />));
  expect(container.querySelector("dialog")?.open).toBe(true);
  expect(document.activeElement).toBe(container.querySelector("button"));
  expect(container.querySelector("code")?.textContent).toBe("CONFIG");
  act(() => root.render(<PromoOverlay {...overlay} config={config} open={false} />));
  expect(container.querySelector("dialog")).toBeNull();
});

it("keeps ticking countdown quiet for screen readers, omits empty TrustBadgeStrip, and avoids nested status roles", async () => {
  act(() =>
    root.render(
      <PromoCountdownBar
        config={{ mode: "evergreen", durationSeconds: 60, startedAtMs: 0 }}
        nowMs={0}
      />,
    ),
  );
  const timer = container.querySelector('[role="timer"]')!;
  expect(timer.getAttribute("aria-live")).toBe("off");
  expect(timer.getAttribute("aria-label")).toBe("Offer countdown");

  act(() => root.render(<TrustBadgeStrip items={[{ id: "bad", label: "X", iconUrl: "//x" }]} />));
  expect(container.querySelector("ul")).toBeNull();

  const captured = vi.fn(async () => {});
  renderOverlay(captured);
  container.querySelector<HTMLInputElement>("input[type=email]")!.value = "a@example.org";
  act(() => consent().click());
  await act(async () => submit().click());
  expect(container.querySelector('[role="status"] [role="status"]')).toBeNull();
  expect(document.activeElement).toBe(container.querySelector('p[role="status"]'));
});
it("offers a teaser only to eligible visitors and lets the host reopen the offer", () => {
  const onOpen = vi.fn();
  const config = { ...overlay.config, teaserLabel: "Get 10% off", frequency: { cooldownHours: 4 } };
  const render = (pathname: string, dismissed = false) =>
    act(() =>
      root.render(
        <PromoOverlay
          {...overlay}
          open={false}
          config={config}
          onOpen={onOpen}
          input={{
            nowMs: 5000,
            context: { pathname },
            state: {
              impressions: {},
              lastDismissedAtMs: dismissed ? { signup: 4500 } : {},
              convertedKeys: [],
            },
          }}
        />,
      ),
    );
  render("/");
  expect(container.textContent).toBe("Get 10% off");
  container.querySelector("button")!.click();
  expect(onOpen).toHaveBeenCalledOnce();
  render("/checkout");
  expect(container.childElementCount).toBe(0);
  render("/", true);
  expect(container.childElementCount).toBe(0);
});
