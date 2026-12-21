import type { ConvertProfile } from "@archwayai/convert-config";
import { formatMinorUnitsMoney } from "../../money";

export type Placement = NonNullable<ConvertProfile["promoPlacements"]>[number];
type Countdown = NonNullable<Extract<Placement, { kind: "promo_bar" }>["countdown"]>;

const counted = (value: number, unit: string) => `${value} ${unit}${value === 1 ? "" : "s"}`;

/** 172800 -> "48 hours", 5400 -> "1 hour 30 minutes". */
function duration(seconds: number) {
  const parts = [
    [Math.floor(seconds / 3600), "hour"],
    [Math.floor((seconds % 3600) / 60), "minute"],
    [seconds % 60, "second"],
  ] as const;
  return parts.flatMap(([value, unit]) => (value ? [counted(value, unit)] : [])).join(" ");
}

/** Fixed to UTC so the server and the browser print the same day. */
const day = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

const count = new Intl.NumberFormat("en-US");

/** Overlays have no currency setting, so an amount without one stays in minor units. */
const amount = (minor: number, currency?: string) =>
  currency && /^[A-Z]{3}$/.test(currency)
    ? formatMinorUnitsMoney(minor, currency)
    : `${count.format(minor)} minor ${minor === 1 ? "unit" : "units"}`;

export function triggerLabel(
  trigger: Extract<Placement, { kind: "promo_overlay" }>["triggers"][number],
  currency?: string,
) {
  switch (trigger.type) {
    case "exit_intent":
      return "Exit intent";
    case "scroll_percent":
      return `Scroll to ${trigger.minPercent}%`;
    case "dwell_seconds":
      return `After ${counted(trigger.minSeconds, "second")} on page`;
    case "cart_value": {
      const bounds = [];
      if (trigger.minCents !== undefined)
        bounds.push(`at least ${amount(trigger.minCents, currency)}`);
      if (trigger.maxCents !== undefined)
        bounds.push(`at most ${amount(trigger.maxCents, currency)}`);
      return `Cart value ${bounds.join(" and ")}`;
    }
  }
}

const LISTED = 3;
function listed(values: readonly string[]) {
  const rest = values.length - LISTED;
  return values.slice(0, LISTED).join(", ") + (rest > 0 ? ` and ${rest} more` : "");
}

/** Who sees the promo, or null when it has no targeting rules. */
export function targetingSummary(promo: Placement) {
  const { targeting } = promo;
  if (!targeting) return null;
  const paths =
    "pathPrefixes" in targeting
      ? targeting.pathPrefixes
      : "includePathPrefixes" in targeting
        ? targeting.includePathPrefixes
        : undefined;
  const utm = Object.entries(targeting.utm ?? {}).map(([key, value]) => `${key}=${value}`);
  const parts = (
    [
      ["Paths", paths],
      ["Hidden on", targeting.suppressOnPaths],
      ["Countries", targeting.countries],
      ["Devices", targeting.devices],
      ["UTM", utm],
    ] as const
  ).flatMap(([label, values]) => (values?.length ? [`${label}: ${listed(values)}`] : []));
  return parts.length ? parts.join("; ") : null;
}

export function countdownSummary(timer: Countdown, now: number) {
  if (timer.mode === "fixed") {
    const endsAt = Date.parse(timer.endsAtIso);
    if (Number.isNaN(endsAt)) return "Fixed, invalid deadline";
    return `Fixed, ${endsAt <= now ? "ended" : "active until"} ${day.format(endsAt)}`;
  }
  const { startedAtMs, durationSeconds } = timer;
  const state =
    startedAtMs === undefined
      ? "start time not set"
      : now < startedAtMs
        ? "scheduled"
        : now < startedAtMs + durationSeconds * 1000
          ? "active"
          : "ended";
  return `Evergreen, ${duration(durationSeconds)}, ${state}`;
}
