import { it, expect, vi } from "vitest";
import { createTelemetryEmitter } from "../src/core/telemetry.js";
it("delivers to the callback during SSR", () => {
  const onEvent = vi.fn();
  const emit = createTelemetryEmitter({
    onEvent,
    pushToDataLayer: true,
    dispatchCustomEvent: true,
  });
  emit({ event: "checkout_block_viewed", blockId: "b" });
  expect(onEvent).toHaveBeenCalledWith({ event: "checkout_block_viewed", blockId: "b" });
});
it("isolates analytics failures and delivers browser events only when opted in", () => {
  const target = Object.assign(new EventTarget(), { dataLayer: [] });
  const seen = vi.fn();
  target.addEventListener("archway:analytics", seen);
  vi.stubGlobal("window", target);
  try {
    const event = { event: "checkout_block_interacted", blockId: "b" } as const;
    createTelemetryEmitter()(event);
    expect(target.dataLayer).toEqual([]);
    createTelemetryEmitter({
      pushToDataLayer: true,
      dispatchCustomEvent: true,
      onEvent() {
        throw Error();
      },
    })(event);
    expect(target.dataLayer).toEqual([event]);
    expect(seen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ detail: event }));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps data layer mutations out of callback and custom event payloads", () => {
  const target = Object.assign(new EventTarget(), {
    dataLayer: {
      push(payload: Record<string, unknown>) {
        payload.blockId = "changed";
      },
    },
  });
  const seen = vi.fn();
  target.addEventListener("archway:analytics", seen);
  vi.stubGlobal("window", target);
  try {
    const onEvent = vi.fn();
    createTelemetryEmitter({ onEvent, pushToDataLayer: true, dispatchCustomEvent: true })({
      event: "checkout_block_interacted",
      blockId: "b",
      action: "add",
      variantId: "v",
    });
    const expected = {
      event: "checkout_block_interacted",
      blockId: "b",
      action: "add",
      variantId: "v",
    };
    expect(onEvent).toHaveBeenCalledWith(expected);
    expect(seen).toHaveBeenCalledWith(expect.objectContaining({ detail: expected }));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("contains rejected async analytics callbacks", async () => {
  const rejected = vi.fn();
  process.on("unhandledRejection", rejected);
  try {
    const emit = createTelemetryEmitter({
      onEvent: async () => {
        throw Error("offline");
      },
    });
    emit({ event: "checkout_block_viewed", blockId: "b" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(rejected).not.toHaveBeenCalled();
  } finally {
    process.off("unhandledRejection", rejected);
  }
});
