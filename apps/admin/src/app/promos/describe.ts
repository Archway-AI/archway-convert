import type { ConvertProfile } from "@archwayai/convert-config";

export type Placement = NonNullable<ConvertProfile["promoPlacements"]>[number];
type Countdown = NonNullable<Extract<Placement, { kind: "promo_bar" }>["countdown"]>;

function cents(amount: number) {
  return `${amount} ${amount === 1 ? "cent" : "cents"}`;
}

export function triggerLabel(
  trigger: Extract<Placement, { kind: "promo_overlay" }>["triggers"][number],
) {
  switch (trigger.type) {
    case "exit_intent":
      return "Exit intent";
    case "scroll_percent":
      return `Scroll to ${trigger.minPercent}%`;
    case "dwell_seconds":
      return `Dwell for ${trigger.minSeconds} s`;
    case "cart_value": {
      const bounds = [];
      if (trigger.minCents !== undefined) bounds.push(`at least ${cents(trigger.minCents)}`);
      if (trigger.maxCents !== undefined) bounds.push(`at most ${cents(trigger.maxCents)}`);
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
    const state = Date.parse(timer.endsAtIso) <= now ? "Ended" : "Active";
    return `Fixed (${state}), deadline ${timer.endsAtIso}`;
  }
  const { startedAtMs, durationSeconds } = timer;
  const duration = `Evergreen, ${durationSeconds} s`;
  if (startedAtMs === undefined) return `${duration} (start time unavailable)`;
  const state =
    now < startedAtMs
      ? "Scheduled"
      : now < startedAtMs + durationSeconds * 1000
        ? "Active"
        : "Ended";
  return `${duration} (${state})`;
}
