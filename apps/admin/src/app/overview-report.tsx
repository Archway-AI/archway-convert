import { Badge, Card } from "@archwayai/ui/ui";
import {
  Banknote,
  ChartNoAxesCombined,
  FlaskConical,
  MessageSquareText,
  ShoppingBag,
} from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import type { LiveOverviewResponse } from "../live-data";
import { formatMinorUnitsMoney } from "../money";
import {
  ciBar,
  formatGuardrail,
  formatP,
  formatWinProbability,
  Metric,
  SrmCallout,
  type compare,
} from "../overview";
import { PageHeader } from "../page-header";
import { Sep } from "../sep";
import { DateWindow } from "./date-window";
import { PromoteWinner } from "./promote-winner";
import { SampleSizeCalculator } from "./sample-size-calculator";
import { WorkspaceLink } from "./workspace";

type LiveExperiment = LiveOverviewResponse["experiments"][number];

/** One variant compared with its holdout. */
export interface OverviewRow {
  readonly key: string;
  readonly name: string;
  readonly surface: string;
  readonly status: string;
  readonly controlKey: string;
  readonly treatmentKey: string;
  readonly hasSample: boolean;
  readonly srmWarning: boolean;
  readonly aovLiftCents: number | null;
  readonly result: Omit<ReturnType<typeof compare>, "status"> & { readonly status: string };
  /** What promoting a winner is based on. Sample rows have none. */
  readonly decision: LiveExperiment | null;
}

export const reportRows = (report: LiveOverviewResponse): readonly OverviewRow[] =>
  report.experiments.map((e) => ({
    key: e.experimentKey,
    name: e.name,
    surface: e.surface,
    status: e.status,
    controlKey: e.controlVariantKey,
    treatmentKey: e.treatmentVariantKey,
    hasSample: e.controlExposures > 0 && e.treatmentExposures > 0,
    srmWarning: e.srmWarning,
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
    decision: e,
  }));

const count = new Intl.NumberFormat("en-US");
const points = (value: number) => (value > 0 ? "+" : "") + value.toFixed(1);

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
  status,
  windowDays,
  blocked,
  ...binding
}: {
  decision: LiveExperiment;
  status: string;
  windowDays: number;
  blocked: string | undefined;
} & Pick<
  ComponentProps<typeof PromoteWinner>,
  "expectedTenantId" | "expectedVersion" | "expectedDigest" | "storeLabel"
>) {
  const profit = e.profit && (
    <>
      <p className="muted">
        {e.profit.incrementalCents === null
          ? "Profit unavailable. Review order costs and refunds."
          : `Estimated profit lift after refunds and costs ${formatMinorUnitsMoney(e.profit.incrementalCents, e.profit.currencyCode, true)}`}
      </p>
      {e.profit.probability !== null && (
        <p className="muted">{formatWinProbability(e.profit.probability)} on profit</p>
      )}
    </>
  );
  // Refunds can change the reported outcome after a winner has been promoted.
  if (status === "concluded")
    return (
      <>
        <div>Concluded</div>
        {e.profit && e.profit.incrementalCents !== null && e.profit.incrementalCents < 0 && (
          <Badge tone="warn">Profit below control</Badge>
        )}
        {profit}
        {e.profit &&
          e.guardrailReasons
            .filter((reason) => reason.startsWith("profit_"))
            .map((reason) => <p key={reason}>{formatGuardrail(reason)}</p>)}
      </>
    );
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
      {profit ?? <p className="muted">Promotion checks conversion only.</p>}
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
      {ready &&
        ["running", "paused"].includes(status) &&
        (blocked === undefined ? (
          <PromoteWinner
            experimentKey={e.experimentKey}
            winnerVariantKey={e.treatmentVariantKey}
            experimentName={e.name}
            surface={e.surface}
            {...binding}
          />
        ) : (
          <p className="muted">{blocked}</p>
        ))}
    </>
  );
}

const UNVERIFIED = "Load the store configuration to promote a winner.";

/** The Overview numbers. Editing is layered on top, so this also works without a configuration. */
export function OverviewReport({
  sample = false,
  shopDomain,
  report,
  rows,
  publishedRows = rows,
  activeCount,
  headerActions,
  rowExtras,
  promotionBlock,
  notice,
  children,
}: {
  sample?: boolean;
  shopDomain: string | undefined;
  /** The live report. Absent on sample pages and when no reporting is connected. */
  report?: LiveOverviewResponse | undefined;
  rows: readonly OverviewRow[];
  /** The rows as reported. The numbers describe these, so they never take a drafted name. */
  publishedRows?: readonly OverviewRow[];
  activeCount: number;
  headerActions?: ReactNode;
  /** Shown once per experiment, below its name. */
  rowExtras?: (row: OverviewRow) => ReactNode;
  /**
   * Why the winner of an experiment cannot be promoted right now. Without this nothing can be
   * promoted, because only a loaded workspace knows about draft changes.
   */
  promotionBlock?: (key: string) => string | undefined;
  notice?: ReactNode;
  children?: ReactNode;
}) {
  const running = publishedRows.filter(
    (row) => row.surface === "checkout" && row.status === "running",
  );
  const checkout = running.find((row) => row.aovLiftCents !== null) ?? running[0];
  const currency = report?.currencyCode ?? "USD";
  const money = (minor: number, signed = false) => formatMinorUnitsMoney(minor, currency, signed);
  const aov = checkout?.aovLiftCents;
  const checkoutScope = checkout ? (
    <>
      {checkout.name}
      <Sep />
      {checkout.treatmentKey}
    </>
  ) : (
    "No checkout test"
  );
  const revenue = report?.incrementalRevenueCents ?? null;
  const metrics = [
    ["Active experiments", String(activeCount), FlaskConical, undefined, undefined],
    [
      "Checkout completion lift",
      checkout?.hasSample ? points(checkout.result.lift) + " pts" : null,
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
      revenue !== null ? money(revenue) : sample ? "$12,480" : null,
      Banknote,
      report && revenue === null ? "Nothing to compare yet" : undefined,
      undefined,
    ],
    [
      "Survey response rate",
      report && report.surveyImpressions > 0 && report.surveyResponseRate !== null
        ? (report.surveyResponseRate * 100).toFixed(1) + "%"
        : null,
      MessageSquareText,
      undefined,
      {
        href: report && report.days !== 30 ? `/surveys?days=${report.days}` : "/surveys",
        label: "View surveys",
      },
    ],
  ] as const;
  const connected = sample || report !== undefined;
  return (
    <>
      <PageHeader title="Overview" sample={sample} shopDomain={shopDomain}>
        {report && <DateWindow basePath="/" days={report.days} />}
        {sample && <Badge>Last 30 days</Badge>}
        {headerActions}
      </PageHeader>
      <p className="muted">
        {connected
          ? `Experiment performance in ${currency}`
          : "Results are unavailable because reporting is not connected for this store."}
      </p>
      {notice}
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
          <h2>{sample ? "Active experiments" : "Experiments"}</h2>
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
                <td colSpan={7}>
                  {connected
                    ? "No experiments to compare for this period."
                    : "Results appear here once reporting is connected."}
                </td>
              </tr>
            )}
            {rows.map((row, index) => {
              const { decision, result, srmWarning, hasSample, aovLiftCents } = row;
              return (
                <tr key={JSON.stringify([row.key, row.treatmentKey])}>
                  <th scope="row">
                    {row.name}
                    {aovLiftCents !== null && (
                      <div className="muted">
                        Average order value lift {money(aovLiftCents, true)}
                      </div>
                    )}
                    {/* A test with several variants has a row for each. */}
                    {rows.findIndex(({ key }) => key === row.key) === index && rowExtras?.(row)}
                  </th>
                  {(
                    [
                      ["Control", row.controlKey, result.controlRate],
                      ["Variant", row.treatmentKey, result.treatmentRate],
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
                        <div>
                          {formatWinProbability(decision.bayesianWinProbability)} on conversion
                        </div>
                      )}
                      {report && decision && (
                        <Decision
                          decision={decision}
                          status={row.status}
                          windowDays={report.days}
                          blocked={promotionBlock ? promotionBlock(row.key) : UNVERIFIED}
                          expectedTenantId={report.tenantId}
                          expectedVersion={report.configVersion}
                          expectedDigest={report.configDigest}
                          storeLabel={report.shopDomain}
                        />
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <SrmCallout
          names={[...new Set(publishedRows.filter((row) => row.srmWarning).map((row) => row.name))]}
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
      {children}
      <Card className="panel">
        <details className="plan-experiment">
          <summary>Plan experiment</summary>
          <SampleSizeCalculator />
        </details>
      </Card>
    </>
  );
}
