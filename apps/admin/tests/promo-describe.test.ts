import { expect, it } from "vitest";
import { countdownSummary, triggerLabel } from "../src/app/promos/describe";

it.each([
  [172800, "48 hours"],
  [5400, "1 hour 30 minutes"],
  [1800, "30 minutes"],
  [45, "45 seconds"],
  [1, "1 second"],
])("writes %d seconds as %s", (durationSeconds, words) => {
  expect(countdownSummary({ mode: "evergreen", durationSeconds, startedAtMs: 0 }, 0)).toBe(
    `Evergreen, ${words}, active`,
  );
});

it("prints fixed deadlines as the UTC day, whatever the time zone", () => {
  const timer = { mode: "fixed", endsAtIso: "2027-01-10T20:00:00-08:00" } as const;
  const endsAt = Date.parse(timer.endsAtIso);
  expect(countdownSummary(timer, endsAt - 1)).toBe("Fixed, active until Jan 11, 2027");
  expect(countdownSummary(timer, endsAt)).toBe("Fixed, ended Jan 11, 2027");
});

it("names triggers in plain words, with amounts in the given currency", () => {
  expect(triggerLabel({ type: "dwell_seconds", minSeconds: 15 })).toBe("After 15 seconds on page");
  expect(triggerLabel({ type: "dwell_seconds", minSeconds: 1 })).toBe("After 1 second on page");
  expect(triggerLabel({ type: "cart_value", minCents: 5000 }, "USD")).toBe(
    "Cart value at least $50.00",
  );
  expect(triggerLabel({ type: "cart_value", maxCents: 5000 }, "JPY")).toBe(
    "Cart value at most ¥5,000",
  );
});

it("keeps amounts in minor units when no valid currency is given", () => {
  expect(triggerLabel({ type: "cart_value", minCents: 5000 })).toBe(
    "Cart value at least 5,000 minor units",
  );
  expect(triggerLabel({ type: "cart_value", minCents: 1, maxCents: 5000 }, "dollars")).toBe(
    "Cart value at least 1 minor unit and at most 5,000 minor units",
  );
});

it("reports a malformed fixed deadline instead of throwing", () => {
  expect(countdownSummary({ mode: "fixed", endsAtIso: "next Friday" }, 0)).toBe(
    "Fixed, invalid deadline",
  );
});
