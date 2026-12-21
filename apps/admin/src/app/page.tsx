import { Badge, Card } from "@archwayai/ui/ui";
import {
  FlaskConical,
  ShoppingBag,
  ChartNoAxesCombined,
  MessageSquareText,
  Banknote,
} from "lucide-react";
import { headers } from "next/headers";
import type { ComponentProps, ReactNode } from "react";
import { WorkspaceLink } from "./workspace";
import { consoleOidcMode } from "../auth";
import { parseConsoleReturnUrl } from "../chrome";
import { gatewayAuthorization } from "../http";
import { formatMinorUnitsMoney } from "../money";
import { loadReport, type LiveOverviewResponse } from "../live-data";
import { PageHeader } from "../page-header";
import { Sep } from "../sep";
import { ReportError } from "../report-error";
import { parseWindowDays } from "../window";
import { DateWindow } from "./date-window";
import { sample } from "../sample";
import { PromoteWinner } from "./promote-winner";
import { SampleSizeCalculator } from "./sample-size-calculator";
import {
  formatGuardrail,
  formatWinProbability,
  ciBar,
  compare,
  formatP,
  Metric,
  SrmCallout,
} from "../overview";

/** Synthetic completions and exposures per arm: [control, treatment]. */
const telemetry: Record<string, readonly [readonly [number, number], readonly [number, number]]> = {
  "checkout-pair": [
    [3200, 5000],
    [3390, 5000],
  ],
  "cart-pair": [
    [2400, 4000],
    [2432, 4000],
  ],
  "studio-edit": [
    [1350, 3000],
    [1140, 2400],
  ],
};
const count = new Intl.NumberFormat("en-US");
const points = (value: number) => (value > 0 ? "+" : "") + value.toFixed(1);

export const dynamic = "force-dynamic";
function previewRows() {
  return sample.experiments
    .filter((e) => e.status === "running" && telemetry[e.key])
    .map((e) => {
      const control = e.variants.find((v) => v.isHoldout)!;
      const treatment = e.variants.find((v) => !v.isHoldout)!;
      const [a, b] = telemetry[e.key]!;
      const result = compare(a, b, [control.weight, treatment.weight]);
      return {
        decision: null,
        experiment: e,
        control,
        treatment,
        result,
        srmWarning: result.status === "Traffic mismatch",
        aovLiftCents: null,
      };
    });
}

function Interval({ low, lift, high }: { low: number; lift: number; high: number }) {
  const bar = ciBar(low, lift, high);
  return (
    <>
      <span className="range">
        {points(low)} to {points(high)} pts
      </span>
      <div className="plot" aria-hidden>
        <i style={{ left: bar.left + "%", width: bar.width + "%" }} />
        <b style={{ left: bar.marker + "%" }} />
      </div>
    </>
  );
}

function Decision({
  decision: e,
  windowDays,
  ...binding
}: { decision: LiveOverviewResponse["experiments"][number]; windowDays: number } & Pick<
  ComponentProps<typeof PromoteWinner>,
  "expectedTenantId" | "expectedVersion" | "expectedDigest" | "storeLabel"
>) {
  if (e.status === "concluded") return <div>Concluded</div>;
  const samples = (
    <>
      <p>Control visitors: {count.format(e.controlExposures)}</p>
      <p>Variant visitors: {count.format(e.treatmentExposures)}</p>
    </>
  );
  // Picking the window that happens to pass is how false winners get promoted.
  if (windowDays !== 30)
    return (
      <>
        <p className="muted">Promotion checks use the 30-day window.</p>
        <WorkspaceLink href="/">Switch to 30 days</WorkspaceLink>
        <details className="guardrails">
          <summary>View visitor counts</summary>
          {samples}
        </details>
      </>
    );
  const ready = e.guardrailsPassed && !e.srmWarning;
  const pending = e.guardrailReasons.length;
  return (
    <>
      <Badge tone={ready ? "ok" : "warn"}>
        {ready
          ? "Ready to promote"
          : pending
            ? `Waiting on ${pending} ${pending === 1 ? "check" : "checks"}`
            : "Waiting on checks"}
      </Badge>
      <details className="guardrails">
        <summary>View checks</summary>
        {pending ? (
          <ul>
            {e.guardrailReasons.map((reason) => (
              <li key={reason}>{formatGuardrail(reason)}</li>
            ))}
          </ul>
        ) : (
          ready && <p>All checks passed</p>
        )}
        {samples}
      </details>
      {ready && ["running", "paused"].includes(e.status) && (
        <PromoteWinner
          experimentKey={e.experimentKey}
          winnerVariantKey={e.treatmentVariantKey}
          experimentName={e.name}
          surface={e.surface}
          {...binding}
        />
      )}
    </>
  );
}

type DashboardProps = {
  searchParams?: Promise<{ days?: string | string[] | undefined }>;
};

// Next rejects a page whose props argument may be undefined, so "no props" is a separate overload.
export default async function Dashboard(): Promise<ReactNode>;
export default async function Dashboard(props: DashboardProps): Promise<ReactNode>;
export default async function Dashboard(props?: DashboardProps) {
  const days = parseWindowDays((await props?.searchParams)?.days);
  const requestHeaders =
    process.env.CONVERT_API_URL || consoleOidcMode() !== "off" ? await headers() : undefined;
  const authorization = requestHeaders ? gatewayAuthorization(requestHeaders) : null;
  const report = await loadReport("analytics/overview", authorization, requestHeaders, days);
  if (report.source === "error")
    return (
      <ReportError
        title="Overview"
        error={report.error}
        status={report.status}
        consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
      />
    );
  const live = report.source === "live" ? report.data : null;
  const rows = live
    ? live.experiments.map((e) => ({
        decision: e,
        experiment: { key: e.experimentKey, name: e.name, surface: e.surface, status: e.status },
        control: { variantKey: e.controlVariantKey },
        treatment: { variantKey: e.treatmentVariantKey },
        srmWarning: e.srmWarning,
        hasSample: e.controlExposures > 0 && e.treatmentExposures > 0,
        aovLiftCents: e.aovLiftCents,
        result: {
          controlRate: e.controlRatePct,
          treatmentRate: e.treatmentRatePct,
          lift: e.liftPp,
          low: e.ciLowPp,
          high: e.ciHighPp,
          pValue: e.pValue,
          status: e.statusLabel,
        },
      }))
    : previewRows().map((r) => ({ ...r, hasSample: true }));
  const running = rows.filter(
    (r) => r.experiment.surface === "checkout" && r.experiment.status === "running",
  );
  const checkout = running.find((r) => r.aovLiftCents !== null) ?? running[0];
  const currency = live?.currencyCode ?? "USD";
  const money = (minor: number, signed = false) => formatMinorUnitsMoney(minor, currency, signed);
  const aov = checkout?.aovLiftCents;
  const checkoutScope = checkout ? (
    <>
      {checkout.experiment.name}
      <Sep />
      {checkout.treatment.variantKey}
    </>
  ) : (
    "No checkout test"
  );
  const metrics = [
    [
      "Active experiments",
      String(live?.activeExperimentsCount ?? rows.length),
      FlaskConical,
      undefined,
      undefined,
    ],
    [
      "Checkout completion lift",
      checkout && checkout.hasSample ? points(checkout.result.lift) + " pts" : null,
      ShoppingBag,
      checkoutScope,
      undefined,
    ],
    [
      "Average order value lift",
      aov == null ? null : money(aov, true),
      ChartNoAxesCombined,
      checkoutScope,
      undefined,
    ],
    [
      "Incremental revenue",
      live ? money(live.incrementalRevenueCents) : "$12,480",
      Banknote,
      undefined,
      undefined,
    ],
    [
      "Survey response rate",
      live && live.surveyImpressions > 0 && live.surveyResponseRate !== null
        ? (live.surveyResponseRate * 100).toFixed(1) + "%"
        : null,
      MessageSquareText,
      undefined,
      {
        href: live && live.days !== 30 ? `/surveys?days=${live.days}` : "/surveys",
        label: "View surveys",
      },
    ],
  ] as const;
  return (
    <>
      <PageHeader title="Overview" sample={!live} shopDomain={live?.shopDomain}>
        {live ? <DateWindow basePath="/" days={live.days} /> : <Badge>Last 30 days</Badge>}
      </PageHeader>
      <p className="muted">Experiment performance in {currency}</p>
      <div className="metrics">
        {metrics.map(([label, value, Icon, scope, emptyAction]) => (
          <Card key={label}>
            <Icon size={19} />
            <p>{label}</p>
            <Metric value={value} {...(emptyAction ? { emptyAction } : {})} />
            {scope && <span className="kpi-scope">{scope}</span>}
          </Card>
        ))}
      </div>
      <Card className="panel experiments">
        <div className="between">
          <h2>{live ? "Experiments" : "Active experiments"}</h2>
          <WorkspaceLink href="/rulesets">Inspect offers</WorkspaceLink>
        </div>
        <p className="muted">Conversion rate compared against the holdout group.</p>
        <table>
          <thead>
            <tr>
              {["Experiment", "Control", "Variant", "Lift", "95% range", "p-value", "Status"].map(
                (h) => (
                  <th key={h}>{h}</th>
                ),
              )}
            </tr>
          </thead>
          <tbody>
            {!rows.length && (
              <tr>
                <td colSpan={7}>No experiments to compare for this period.</td>
              </tr>
            )}
            {rows.map(
              ({
                decision,
                experiment,
                control,
                treatment,
                result,
                srmWarning,
                hasSample,
                aovLiftCents,
              }) => (
                <tr key={JSON.stringify([experiment.key, treatment.variantKey])}>
                  <th scope="row">
                    {experiment.name}
                    {aovLiftCents !== null && (
                      <div className="muted">
                        Average order value lift {money(aovLiftCents, true)}
                      </div>
                    )}
                  </th>
                  {(
                    [
                      ["Control", control.variantKey, result.controlRate],
                      ["Variant", treatment.variantKey, result.treatmentRate],
                    ] as const
                  ).map(([label, variantKey, rate]) => (
                    <td key={label} data-label={label} className="variant-cell">
                      <span className="rate">{hasSample ? rate.toFixed(1) + "%" : "-"}</span>
                      <code className="variant-key">{variantKey}</code>
                    </td>
                  ))}
                  <td data-label="Lift">{hasSample ? points(result.lift) + " pts" : "-"}</td>
                  <td data-label="95% range">{hasSample ? <Interval {...result} /> : "-"}</td>
                  <td data-label="p-value">{hasSample ? formatP(result.pValue) : "-"}</td>
                  <td data-label="Status">
                    <div className="result">
                      {!hasSample && <Badge>Awaiting traffic</Badge>}
                      {(hasSample || srmWarning) && (
                        <Badge
                          tone={
                            srmWarning ? "warn" : result.status === "Significant" ? "ok" : "neutral"
                          }
                        >
                          {srmWarning ? "Traffic mismatch" : result.status}
                        </Badge>
                      )}
                      {decision && hasSample && (
                        <div>{formatWinProbability(decision.bayesianWinProbability)}</div>
                      )}
                      {live && decision && (
                        <Decision
                          decision={decision}
                          windowDays={live.days}
                          expectedTenantId={live.tenantId}
                          expectedVersion={live.configVersion}
                          expectedDigest={live.configDigest}
                          storeLabel={live.shopDomain}
                        />
                      )}
                    </div>
                  </td>
                </tr>
              ),
            )}
          </tbody>
        </table>
        <SrmCallout
          names={[
            ...new Set(rows.filter((row) => row.srmWarning).map((row) => row.experiment.name)),
          ]}
        />
        <details className="technical">
          <summary>How results are calculated</summary>
          <p>
            Conversion lift is measured in percentage points (pts). It uses Wilson/Newcombe 95%
            confidence intervals and a pooled z-test.
          </p>
          <p>
            Average order value lift uses a Welch t-test once order revenue variance is recorded.
          </p>
          <p>Survey response rate requires recorded impressions.</p>
        </details>
      </Card>
      <Card className="panel">
        <details className="plan-experiment">
          <summary>Plan experiment</summary>
          <SampleSizeCalculator />
        </details>
      </Card>
    </>
  );
}
