import type { ConvertProfile } from "@archwayai/convert-config";
import { Badge, Card } from "@archwayai/ui/ui";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { WorkspaceLink } from "../workspace";
import { parseConsoleReturnUrl } from "../../chrome";
import { gatewayAuthorization } from "../../http";
import { PageHeader } from "../../page-header";
import { hasLiveConfigSource, loadWorkspaceProfile } from "../../plan";
import { formatMinorUnitsMoney } from "../../money";
import { ReportError } from "../../report-error";
import { Sep } from "../../sep";

export const dynamic = "force-dynamic";

type Placement = NonNullable<ConvertProfile["promoPlacements"]>[number];
type Countdown = NonNullable<Extract<Placement, { kind: "promo_bar" }>["countdown"]>;

function cents(amount: number) {
  return `${amount} ${amount === 1 ? "cent" : "cents"}`;
}

function triggerLabel(trigger: Extract<Placement, { kind: "promo_overlay" }>["triggers"][number]) {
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
function targetingSummary(promo: Placement) {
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

const channelLabels = { email: "Email", sms: "SMS" };

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <p>
      {label}
      <Sep />
      {children}
    </p>
  );
}

function countdownSummary(timer: Countdown, now: number) {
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

export default async function Promos() {
  const requestHeaders = hasLiveConfigSource() ? await headers() : undefined;
  const authorization = requestHeaders ? gatewayAuthorization(requestHeaders) : null;
  const workspace = await loadWorkspaceProfile(authorization, requestHeaders);
  if (workspace.source === "error")
    return (
      <ReportError
        title="Promos"
        error={workspace.error}
        status={workspace.status}
        consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
      />
    );
  const { promoPlacements = [], experiments } = workspace.profile;
  const now = Date.now();

  return (
    <>
      <PageHeader
        title="Promos"
        sample={workspace.source === "preview"}
        shopDomain={workspace.profile.host.shopDomain}
      >
        {workspace.source === "live" && <Badge>Version {workspace.version}</Badge>}
      </PageHeader>
      <p className="muted">
        Saved settings and countdowns at page load. Storefront delivery depends on targeting,
        triggers and experiment assignments.
      </p>
      {promoPlacements.length === 0 && <p>No promos configured for this workspace.</p>}
      <div className="columns">
        {promoPlacements.map((promo) => {
          const experiment = experiments.find((item) => item.key === promo.experimentKey);
          const targeting = targetingSummary(promo);
          const bar = promo.kind === "promo_bar" ? promo : null;
          const overlay = promo.kind === "promo_overlay" ? promo : null;
          const more = bar ? bar.messages.length - 1 : 0;
          return (
            <Card className="panel" key={promo.key}>
              <h2>{bar ? bar.messages[0] : overlay?.heading}</h2>
              <p className="row muted">
                <span>{bar ? "Smart Bar" : "Overlay"}</span>
                <Badge tone={promo.enabled ? "ok" : "neutral"}>
                  {promo.enabled ? "Enabled" : "Disabled"}
                </Badge>
                <code>{promo.key}</code>
              </p>
              {more > 0 && (
                <p className="muted">
                  +{more} more {more === 1 ? "message" : "messages"}
                </p>
              )}
              {targeting && <Detail label="Targeting">{targeting}</Detail>}
              {bar?.freeShippingThresholdCents !== undefined && (
                <Detail label="Free shipping threshold">
                  {formatMinorUnitsMoney(bar.freeShippingThresholdCents, bar.currencyCode ?? "USD")}
                </Detail>
              )}
              {bar?.completedMessage && (
                <Detail label="When unlocked">{bar.completedMessage}</Detail>
              )}
              {bar?.countdown && (
                <Detail label="Countdown">{countdownSummary(bar.countdown, now)}</Detail>
              )}
              {overlay?.leadCapture && (
                <Detail label="Lead capture">
                  {overlay.leadCapture.channels.map((c) => channelLabels[c]).join(", ")}
                </Detail>
              )}
              {overlay && (
                <Detail label="Triggers">{overlay.triggers.map(triggerLabel).join(", ")}</Detail>
              )}
              {experiment && (
                <Detail label="Experiment">
                  <code>{experiment.key}</code>
                  <Sep />
                  {experiment.status}
                </Detail>
              )}
              <p>
                <WorkspaceLink href="/config">Edit in configuration</WorkspaceLink>
              </p>
            </Card>
          );
        })}
      </div>
    </>
  );
}
