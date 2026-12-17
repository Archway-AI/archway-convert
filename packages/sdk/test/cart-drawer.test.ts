import { expect, it } from "vitest";
import {
  evaluateCountdownTimer,
  previewDiscountCode,
  resolveCartLineDisplay,
  shouldShowWelcomeBack,
} from "../src/core/cart-drawer.js";
import { validateDeliveryDate, validateGiftMessage } from "../src/core/gift-options.js";

it("rounds a partial second up and expires exactly at the deadline", () => {
  const timer = { mode: "fixed", deadlineMs: 65_001 } as const;
  expect(evaluateCountdownTimer(timer, 5_000)).toMatchObject({
    remainingMs: 60_001,
    formatted: "01:01",
    hidden: false,
  });
  expect(evaluateCountdownTimer(timer, 65_000).formatted).toBe("00:01");
  expect(evaluateCountdownTimer(timer, 65_001)).toMatchObject({
    remainingMs: 0,
    formatted: "00:00",
    expired: true,
    hidden: true,
  });
  expect(() => evaluateCountdownTimer({ ...timer, deadlineMs: NaN }, 0)).toThrow(RangeError);
});
it("uses the reservation start and keeps the expired label without restarting", () => {
  const timer = {
    mode: "reservation",
    startedAtMs: 10,
    durationMs: 3000,
    expiredPolicy: "reset_label",
    resetLabel: "Released",
  } as const;
  expect(evaluateCountdownTimer(timer, 1010).remainingMs).toBe(2000);
  expect(evaluateCountdownTimer(timer, 5000)).toMatchObject({
    label: "Released",
    hidden: false,
    expired: true,
    remainingMs: 0,
  });
  expect(() => evaluateCountdownTimer({ ...timer, durationMs: -1 }, 0)).toThrow(RangeError);
});
it("marks a gift without restricting a paid line sharing its variant", () => {
  const attributes = [{ key: "gift", value: "true" }];
  const line = { lineId: "l", variantId: "v", productId: "p", quantity: 1, unitPriceCents: 0 };
  const rules = [
    { attributes, hideQuantity: true, disableClick: true },
    { variantIds: ["v"], tags: ["protection"], lockQuantity: true },
    { attributes: [{ key: "parent", value: "l" }], hidden: true },
  ];
  expect(resolveCartLineDisplay(line, rules)).toEqual({
    hideQuantity: false,
    lockQuantity: false,
    disableClick: false,
    hidden: false,
  });
  expect(resolveCartLineDisplay({ ...line, attributes, tags: ["protection"] }, rules)).toEqual({
    hideQuantity: true,
    lockQuantity: true,
    disableClick: true,
    hidden: false,
  });
  expect(
    resolveCartLineDisplay({ ...line, attributes: [{ key: "parent", value: "l" }] }, rules).hidden,
  ).toBe(true);
});
it("validates normalized plain text without silently truncating", () => {
  expect(validateGiftMessage(" Have\n\ta great day! ")).toMatchObject({
    valid: true,
    value: "Have a great day!",
  });
  expect(validateGiftMessage("abc", { maxLength: 2 }).error).toBe("too_long");
  expect(validateGiftMessage("<b>abc</b>").error).toBe("invalid_text");
  expect(() => validateGiftMessage("", { maxLength: -1 })).toThrow(RangeError);
});
it("checks calendar validity, lead time, dates and weekdays independently of local time", () => {
  const config = {
    todayIso: "2028-02-28",
    minLeadTimeDays: 1,
    blackoutDates: ["2028-03-01"],
    blackoutWeekdays: [0],
  };
  expect(validateDeliveryDate("2028-02-29", config)).toMatchObject({
    valid: true,
    minDate: "2028-02-29",
  });
  expect(validateDeliveryDate("2028-02-28", config).error).toBe("too_early");
  for (const day of ["2028-03-01", "2028-03-05"])
    expect(validateDeliveryDate(day, config).error).toBe("blackout");
  for (const day of ["2028-02-30", "2028-2-29", "2029-02-29", ""])
    expect(validateDeliveryDate(day, config).error).toBe("invalid_date");
  expect(() => validateDeliveryDate("", { todayIso: "invalid" })).toThrow(RangeError);
  expect(() => validateDeliveryDate("", { ...config, blackoutWeekdays: [7] })).toThrow(RangeError);
});
it("previews unlocked codes and gates the saved cart notice", () => {
  expect(previewDiscountCode(" save ", ["SAVE"])).toEqual({ code: "save", unlocked: true });
  expect(previewDiscountCode("  ", [""]).unlocked).toBe(false);
  expect(shouldShowWelcomeBack({ isReturningVisitor: true, savedCartItems: 0 })).toBe(false);
  expect(shouldShowWelcomeBack({ isReturningVisitor: false, savedCartItems: 1 })).toBe(false);
  expect(shouldShowWelcomeBack({ isReturningVisitor: true, savedCartItems: 1 })).toBe(true);
});
