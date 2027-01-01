"use client";
import { TableName } from "./table-name";
import { experimentEditHref, versionName } from "./experiments/describe";
import {
  Badge,
  Button,
  Card,
  DataTable,
  Disclosure,
  EmptyState,
  FilterChips,
  ListControls,
  SelectField,
  MetricStrip,
} from "@archwayai/ui/ui";
import { useContext, useEffect, useState } from "react";
import { Search, TrendingUp, TriangleAlert } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { locationLabel, statusLabel, statusTone } from "./experiments/describe";
import type { ComponentProps, ReactNode } from "react";
import type { LiveOverviewResponse } from "../live-data";
import { formatMinorUnitsMoney } from "../money";
import {
  ExperimentInterval,
  formatGuardrail,
  formatP,
  formatWinProbability,
  SrmCallout,
} from "../overview";
import { PageHeader } from "../page-header";

import { DateWindow } from "./date-window";
import { PromoteWinner } from "./promote-winner";
import { SampleSizeCalculator } from "./sample-size-calculator";
import {
  DraftSlotContext,
  FrameTitleContext,
  PromotionCountContext,
  WorkspaceReload,
  WorkspaceLink,
} from "./workspace";

import type { LiveExperiment, OverviewRow } from "./overview-rows";

const count = new Intl.NumberFormat("en-US");
const points = (value: number) => (value > 0 ? "+" : "") + value.toFixed(1);

const intervalClass = (variant: OverviewRow) =>
  !variant.srmWarning && variant.decision?.significant && variant.result.low > 0
    ? undefined
    : "muted-interval";

function pendingComparison({ status, decision }: OverviewRow) {
  if (status === "draft") return "Not started";
  return decision && !decision.controlExposures && decision.treatmentExposures > 0
    ? "Comparison unavailable"
    : "Waiting for visitors";
}

function checksPassed(e: LiveExperiment) {
  return e.guardrailsPassed && !e.srmWarning && e.controlExposures > 0 && e.treatmentExposures > 0;
}

function ExperimentVersions({ variant }: { variant: OverviewRow }) {
  const { decision, result, hasSample } = variant;
  const versions = [
    {
      name: "Comparison group",
      visitors: decision?.controlExposures,
      orders: decision?.controlConversions,
      rate: result.controlRate,
    },
    {
      name: versionName(variant.treatmentKey),
      visitors: decision?.treatmentExposures,
      orders: decision?.treatmentConversions,
      rate: result.treatmentRate,
    },
  ];
  const range = `${points(result.low)} to ${points(result.high)} pts`;
  const columns = ["Visitors", "Orders", "Conversion", "Lift", "95% range"];
  return (
    <table className="experiment-versions" aria-label="Results by version" role="table">
      <thead role="rowgroup">
        <tr role="row">
          <th scope="col" role="columnheader">
            Version
          </th>
          {columns.map((label) => (
            <th key={label} scope="col" role="columnheader">
              {label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody role="rowgroup">
        {versions.map(({ name, visitors, orders, rate }, index) => {
          const values = [
            visitors === undefined ? "-" : count.format(visitors),
            orders === undefined || !visitors ? "-" : count.format(orders),
            hasSample || visitors ? rate.toFixed(1) + "%" : "-",
            index === 1 && hasSample ? points(result.lift) + " pts" : "-",
            index === 1 && hasSample ? range : "-",
          ];
          return (
            <tr key={index} role="row">
              <th scope="row" role="rowheader">
                {name}
              </th>
              {columns.map((label, column) => (
                <td key={label} role="cell">
                  <span className="experiment-version-label" aria-hidden="true">
                    {label}
                  </span>
                  {values[column]}
                </td>
              ))}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function PromotionAction({
  decision: e,
  ...binding
}: {
  decision: LiveExperiment;
} & Pick<
  ComponentProps<typeof PromoteWinner>,
  "expectedTenantId" | "expectedVersion" | "expectedDigest" | "storeLabel" | "onResult"
>) {
  return (
    <PromoteWinner
      key={binding.expectedVersion}
      provenLift={e.significant && e.ciLowPp > 0 && e.liftPp > 0}
      experimentKey={e.experimentKey}
      winnerVariantKey={e.treatmentVariantKey}
      experimentName={e.name}
      surface={e.surface}
      summary={[
        { label: "Conversion lift", value: `${points(e.liftPp)} points · ${e.statusLabel}` },
        { label: "95% range", value: `${points(e.ciLowPp)} to ${points(e.ciHighPp)} points` },
        { label: "Visitors", value: count.format(e.controlExposures + e.treatmentExposures) },
        { label: "Comparison group", value: `${count.format(e.controlExposures)} visitors` },
        {
          label: versionName(e.treatmentVariantKey),
          value: `${count.format(e.treatmentExposures)} visitors`,
        },
      ]}
      {...binding}
    />
  );
}

function RefreshResults() {
  const reload = useContext(WorkspaceReload);
  const router = useRouter();
  useEffect(() => (reload ? reload() : router.refresh()), [router, reload]);
  return null;
}

const UNVERIFIED = "Load the store configuration to promote a winner.";

/** The Overview numbers. Editing is layered on top, so this also works without a configuration. */
export function OverviewReport({
  sample = false,
  preview = false,
  shopDomain,
  report,
  rows,
  publishedRows = rows,
  activeCount,
  headerActions,
  rowExtras,
  promotionBlock,
  configUnavailable = false,
  others = [],
  blockedDrafts,
}: {
  sample?: boolean;
  preview?: boolean;
  shopDomain: string | undefined;
  /** The live report. Absent on sample pages and when no reporting is connected. */
  report?: LiveOverviewResponse | undefined;
  rows: readonly OverviewRow[];
  /** The rows as reported. The numbers describe these, so they never take a drafted name. */
  publishedRows?: readonly OverviewRow[];
  activeCount: number;
  headerActions?: ReactNode;
  /** Shown once per experiment, below its name. */
  rowExtras?: (row: OverviewRow, promotion: ReactNode, statusShown: boolean) => ReactNode;
  /**
   * Why the winner of an experiment cannot be promoted right now. Without this nothing can be
   * promoted, because only a loaded workspace knows about draft changes.
   */
  promotionBlock?: (key: string) => string | undefined;
  configUnavailable?: boolean;
  blockedDrafts?: readonly Pick<OverviewRow, "key" | "name">[] | undefined;
  others?: readonly {
    key: string;
    name: string;
    surface: string;
    status: string;
    extras: ReactNode;
    description: string;
  }[];
}) {
  const running = publishedRows.filter(
    (row) => row.surface === "checkout" && row.status === "running",
  );
  const checkout = running.find((row) => row.aovLiftCents !== null) ?? running[0];
  const currency = report?.currencyCode ?? "USD";
  const money = (minor: number, signed = false) => formatMinorUnitsMoney(minor, currency, signed);
  const aov = checkout?.aovLiftCents;
  const revenue = report?.incrementalRevenueCents ?? null;
  const list = usePathname() === "/experiments";
  const draftSlot = useContext(DraftSlotContext);
  const reviewInNotice = !!useContext(FrameTitleContext) && list && !!blockedDrafts?.length;
  const [refreshCount, setRefreshCount] = useState(0);
  const [promotionNotice, setPromotionNotice] = useState<{
    message: string;
    tone: "ok" | "err";
  } | null>(null);
  const [staleKey, setStaleKey] = useState<string>();
  const [showTools, setShowTools] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [location, setLocation] = useState("all");
  function promotionActions(variants: readonly OverviewRow[]) {
    if (report?.days !== 30 || !promotionBlock) return undefined;
    const actions = variants.flatMap(({ decision, status }) =>
      decision &&
      decision.experimentKey !== staleKey &&
      checksPassed(decision) &&
      ["running", "paused"].includes(status) &&
      !promotionBlock(decision.experimentKey)
        ? [
            <PromotionAction
              key={decision.experimentKey + ":" + decision.treatmentVariantKey}
              decision={decision}
              expectedTenantId={report.tenantId}
              expectedVersion={report.configVersion}
              expectedDigest={report.configDigest}
              storeLabel={report.shopDomain}
              onResult={({ message, tone, refresh }) => {
                setPromotionNotice({ message, tone });
                if (refresh && tone === "err") setStaleKey(decision.experimentKey);
                if (refresh) setRefreshCount((previous) => previous + 1);
              }}
            />,
          ]
        : [],
    );
    return actions.length ? actions : undefined;
  }
  const groups = new Map<string, OverviewRow[]>();
  for (const row of rows) {
    const variants = groups.get(row.key) ?? [];
    variants.push(row);
    groups.set(row.key, variants);
  }
  function resultBadge(row: Pick<OverviewRow, "key" | "status">, variants: readonly OverviewRow[]) {
    if (staleKey === row.key || blockedDrafts?.some(({ key }) => key === row.key))
      return <Badge tone="warn">Promotion blocked</Badge>;
    if (variants.some((variant) => variant.srmWarning))
      return <Badge tone="warn">{list ? "Check traffic split" : "Traffic mismatch"}</Badge>;
    if (row.status === "concluded") return <Badge tone="idle">Finished</Badge>;
    if (
      report?.days === 30 &&
      ["running", "paused"].includes(row.status) &&
      variants.some(({ decision }) => decision && checksPassed(decision))
    )
      return <Badge tone="ok">{configUnavailable ? "Checks passed" : "Ready to promote"}</Badge>;
    if (variants.length && variants.every((variant) => !variant.hasSample))
      return <Badge tone="idle">Awaiting traffic</Badge>;
    return null;
  }
  const records = [
    ...Array.from(groups.values(), (variants) => {
      const row = variants[0]!;
      const badge = resultBadge(row, variants);
      return {
        ...row,
        variants,
        resultBadge: badge,
        extras: rowExtras?.(row, list ? promotionActions(variants) : undefined, badge === null),
      };
    }),
    ...others.map((item) => ({
      ...item,
      variants: [] as OverviewRow[],
      resultBadge: resultBadge(item, []),
    })),
  ].toSorted((a, b) => Number(a.status === "concluded") - Number(b.status === "concluded"));
  const mismatches = records.filter((row) => row.variants.some((v) => v.srmWarning));
  const splitWarning = (
    <SrmCallout
      splitHref={
        mismatches.length === 1 && mismatches[0]?.extras
          ? experimentEditHref(mismatches[0].key)
          : undefined
      }
      names={[...new Set(publishedRows.filter((row) => row.srmWarning).map((row) => row.name))]}
    />
  );
  const visitors = (row: (typeof records)[number]) =>
    row.variants[0]?.exposures !== undefined
      ? count.format(row.variants[0].exposures)
      : row.variants[0]?.decision
        ? count.format(
            row.variants[0].decision.controlExposures +
              row.variants.reduce((total, v) => total + (v.decision?.treatmentExposures ?? 0), 0),
          )
        : "-";
  const options = [
    ["all", "All"],
    ["running", "Running"],
    ["draft", "Draft"],
    ["paused", "Paused"],
    ["concluded", "Finished"],
    ["archived", "Archived"],
  ]
    .map(([value, label]) => ({
      value: value!,
      label,
      count:
        value === "all" ? records.length : records.filter((row) => row.status === value).length,
    }))
    .filter((item) => item.count || !["paused", "archived"].includes(item.value));
  const term = query.trim().toLocaleLowerCase();
  const visible = list
    ? records.filter(
        (row) =>
          (filter === "all" || row.status === filter) &&
          (location === "all" || row.surface === location) &&
          [row.name, locationLabel(row.surface)].some((text) =>
            text.toLocaleLowerCase().includes(term),
          ),
      )
    : records;
  const firstDay = list && records.length === 0 && headerActions != null;
  const locations = [...new Set(records.map((row) => row.surface))];
  const rangeExtent = rows.reduce(
    (extent, row) =>
      row.hasSample
        ? Math.max(extent, Math.abs(row.result.low), Math.abs(row.result.high))
        : extent,
    8,
  );
  const interval = (result: OverviewRow["result"]) => (
    <ExperimentInterval {...result} extent={rangeExtent} />
  );
  const resultDetails = (row: (typeof records)[number]) => (
    <div className="experiment-result-details">
      {row.variants.map((variant) => {
        if (list && report && report.days !== 30 && variant.decision)
          return (
            <div key={variant.treatmentKey}>
              <div className="between">
                <span>Comparison group</span>
                <span>{count.format(variant.decision.controlExposures)} visitors</span>
              </div>
              <div className="between">
                <span>{versionName(variant.treatmentKey)}</span>
                <span>{count.format(variant.decision.treatmentExposures)} visitors</span>
              </div>
            </div>
          );
        const check = variant.decision;
        if (list && report && check) {
          const minimum = variant.minimumOrders;
          const shortfalls = [
            "insufficient_control_conversions",
            "insufficient_treatment_conversions",
          ];
          const bothShort =
            minimum !== undefined &&
            check.controlConversions < minimum &&
            check.treatmentConversions < minimum &&
            shortfalls.every((reason) => check.guardrailReasons.includes(reason));
          const reasons = check.guardrailReasons.filter(
            (reason) =>
              (!check.srmWarning || reason !== "srm_detected") &&
              !(bothShort && shortfalls.includes(reason)),
          );
          return (
            <div key={variant.treatmentKey}>
              <ExperimentVersions variant={variant} />
              {checksPassed(check) && (
                <Disclosure summary="View checks">
                  <p>
                    Expected split {check.expectedWeights.join(" / ")} ·{" "}
                    {formatWinProbability(check.bayesianWinProbability)}
                  </p>
                </Disclosure>
              )}
              <p className="muted">
                {checksPassed(check) && <span className="sr-only">{variant.result.status}. </span>}
                {!check.controlExposures &&
                  check.treatmentExposures > 0 &&
                  "The comparison result is missing. "}
                {check.srmWarning
                  ? `Recorded exposures were ${count.format(check.controlExposures)} and ${count.format(check.treatmentExposures)}. Expected split is ${check.expectedWeights.join(" / ")}.`
                  : checksPassed(check) && row.status !== "concluded"
                    ? `p ${formatP(variant.result.pValue)} · Promotion checks passed.`
                    : reasons.length || bothShort
                      ? null
                      : variant.result.status}
                {bothShort && (
                  <span>
                    {" "}
                    Each version needs {count.format(minimum)} {minimum === 1 ? "order" : "orders"}{" "}
                    before it can be promoted.
                  </span>
                )}
                {reasons.map((reason) => (
                  <span key={reason}> {formatGuardrail(reason)}.</span>
                ))}
                {checksPassed(check) &&
                  row.status !== "concluded" &&
                  (promotionBlock ? promotionBlock(variant.key) : UNVERIFIED) && (
                    <span> {promotionBlock ? promotionBlock(variant.key) : UNVERIFIED}</span>
                  )}
              </p>
            </div>
          );
        }
        return (
          <div key={variant.treatmentKey}>
            <p>
              Control <code>{versionName(variant.controlKey)}</code>{" "}
              {variant.hasSample ? variant.result.controlRate.toFixed(1) + "%" : "-"}
              {variant.decision && ` · ${count.format(variant.decision.controlExposures)} visitors`}
            </p>
            <p>
              Variant <code>{versionName(variant.treatmentKey)}</code>{" "}
              {variant.hasSample ? variant.result.treatmentRate.toFixed(1) + "%" : "-"}
              {variant.decision &&
                ` · ${count.format(variant.decision.treatmentExposures)} visitors`}
            </p>
            {!variant.hasSample && variant.srmWarning && <p>Awaiting traffic</p>}
            {variant.hasSample && variant.result.status !== "Traffic mismatch" && (
              <p>{variant.result.status}</p>
            )}
            {report &&
              variant.decision &&
              row.status !== "concluded" &&
              (report.days === 30 ? (
                <div className="guardrails">
                  {checksPassed(variant.decision) ? (
                    <p>All checks passed</p>
                  ) : (
                    <p>
                      {variant.decision.guardrailReasons.length === 1
                        ? "Waiting on 1 check"
                        : `Waiting on ${variant.decision.guardrailReasons.length || "promotion"} checks`}
                    </p>
                  )}
                  {variant.decision.guardrailReasons.length > 0 && (
                    <ul className="muted">
                      {variant.decision.guardrailReasons.map((reason) => (
                        <li key={reason}>{formatGuardrail(reason)}</li>
                      ))}
                    </ul>
                  )}
                  <p>Control visitors: {count.format(variant.decision.controlExposures)}</p>
                  <p>Variant visitors: {count.format(variant.decision.treatmentExposures)}</p>
                  {checksPassed(variant.decision) && (
                    <p>{promotionBlock ? promotionBlock(variant.key) : UNVERIFIED}</p>
                  )}
                </div>
              ) : (
                <>
                  {!list && (
                    <p className="muted">
                      Promotion checks use the 30-day window.{" "}
                      <WorkspaceLink href={list ? "/experiments" : "/"}>
                        Switch to 30 days
                      </WorkspaceLink>
                    </p>
                  )}
                  <Disclosure className="guardrails" summary="View visitor counts">
                    <p>Control visitors: {count.format(variant.decision.controlExposures)}</p>
                    <p>Variant visitors: {count.format(variant.decision.treatmentExposures)}</p>
                  </Disclosure>
                </>
              ))}

            <p>p-value {variant.hasSample ? formatP(variant.result.pValue) : "-"}</p>
            {variant.aovLiftCents !== null && (
              <p>Average order value lift {money(variant.aovLiftCents, true)}</p>
            )}
            {variant.decision && variant.hasSample && (
              <p>{formatWinProbability(variant.decision.bayesianWinProbability)}</p>
            )}
          </div>
        );
      })}
    </div>
  );
  const method = (
    <p className="muted">
      Conversion lift uses percentage points, Wilson/Newcombe 95% confidence intervals and a pooled
      z-test. Average order value uses a Welch t-test when revenue variance is recorded. Survey
      response rate requires impressions.
    </p>
  );
  const planAction = (
    <Button variant="secondary" onClick={() => setPlanning(true)}>
      Plan experiment
    </Button>
  );
  const titlePromotions = list ? [] : (promotionActions(rows) ?? []);
  const reportCount = useContext(PromotionCountContext);
  const countReady = promotionActions(rows)?.length ?? 0;
  useEffect(() => {
    reportCount?.(countReady);
    return () => reportCount?.(0);
  }, [countReady, reportCount]);
  return (
    <>
      <PageHeader
        title={list ? "Experiments" : "Overview"}
        draftInNotice={reviewInNotice}
        sample={sample && !preview}
        preview={preview}
        shopDomain={shopDomain}
      >
        {!firstDay && (
          <>
            <div className={list ? "experiment-tools" : "row"}>
              {report && (list || planning || report.days !== 30) && (
                <DateWindow basePath={list ? "/experiments" : "/"} days={report.days} />
              )}
              {sample && list && !report && (
                <Disclosure className="date-window-select" summary="Last 30 days">
                  <div className="date-window sample-window">
                    Only the last 30 days are available in the sample.
                  </div>
                </Disclosure>
              )}
              {preview && <Badge className="font-normal">Preview</Badge>}
              {!planning && planAction}
            </div>
            {configUnavailable && <Button disabled>Promote winner</Button>}
            {titlePromotions.length > 1 ? (
              <Disclosure className="record-actions-menu" summary="Promote a version">
                {titlePromotions}
              </Disclosure>
            ) : (
              titlePromotions
            )}
            {list &&
              (preview ? (
                <Button variant="primary" disabled>
                  New experiment
                </Button>
              ) : (
                headerActions
              ))}
          </>
        )}
      </PageHeader>
      {preview && (
        <div className="panel publish-notice row experiment-notice" role="status">
          <TriangleAlert size={16} />
          Open Convert in Shopify Admin to manage the live store.
        </div>
      )}
      {configUnavailable && (
        <div className="panel publish-notice between experiment-notice" role="alert">
          <span className="row">
            <TriangleAlert size={16} />
            Store settings did not load. Editing and promotion are unavailable.
          </span>
          <Button variant="secondary" onClick={() => setRefreshCount((n) => n + 1)}>
            Try again
          </Button>
        </div>
      )}
      {refreshCount > 0 && <RefreshResults key={refreshCount} />}
      {promotionNotice && (
        <div
          className="panel publish-notice between"
          role={promotionNotice.tone === "err" ? "alert" : "status"}
        >
          <span className="row">
            <TriangleAlert size={16} aria-hidden="true" />
            {promotionNotice.message}
          </span>
          {promotionNotice.tone === "err" && (
            <Button variant="secondary" onClick={() => setRefreshCount((n) => n + 1)}>
              Reload results
            </Button>
          )}
        </div>
      )}
      {list && report && report.days !== 30 && (
        <div className="panel publish-notice between experiment-notice" role="status">
          <span className="row">
            <TriangleAlert size={16} aria-hidden="true" />
            Promotion checks use the 30-day window.
          </span>
          <WorkspaceLink className="btn-secondary" href="/experiments">
            Switch to 30 days
          </WorkspaceLink>
        </div>
      )}
      {blockedDrafts?.[0] && (
        <div className="panel publish-notice between" role="status">
          <span className="row">
            <TriangleAlert size={16} aria-hidden="true" />
            Publish or remove the {blockedDrafts[0].name} draft before promoting.
          </span>
          {reviewInNotice ? (
            <div className="draft-slot" ref={draftSlot} />
          ) : (
            <WorkspaceLink className="btn-secondary" href="/config">
              Review changes
            </WorkspaceLink>
          )}
        </div>
      )}
      {!sample && !report && (
        <p className="muted">
          Results are unavailable because reporting is not connected for this store.
        </p>
      )}
      {planning && (
        <SampleSizeCalculator
          onClose={() => setPlanning(false)}
          canCreate={!preview && !configUnavailable}
        />
      )}
      {firstDay ? (
        <EmptyState
          className="convert-list-empty"
          icon={<TrendingUp />}
          title="No experiments yet"
          description="Test an offer against showing nothing. You see the lift before you keep it."
        >
          <div className="actions">
            {headerActions}
            {planAction}
          </div>
        </EmptyState>
      ) : (
        <div className="collection">
          {list && splitWarning}
          {list ? (
            <div>
              <ListControls
                label="Search experiments"
                placeholder="Search experiments"
                query={query}
                onSearch={setQuery}
                filters={
                  <label className="field">
                    Location
                    <SelectField
                      aria-label="Location"
                      value={location}
                      onValueChange={setLocation}
                      options={[
                        { value: "all", label: "All locations" },
                        ...locations.map((value) => ({ value, label: locationLabel(value) })),
                      ]}
                    />
                  </label>
                }
                appliedFilters={
                  location === "all"
                    ? []
                    : [
                        {
                          id: "location",
                          label: locationLabel(location),
                          onRemove: () => setLocation("all"),
                        },
                      ]
                }
              >
                <FilterChips
                  label="Experiment status"
                  options={options}
                  value={filter}
                  onValueChange={setFilter}
                />
              </ListControls>
            </div>
          ) : (
            <MetricStrip
              className="overview-metrics"
              label={`Experiment performance in ${currency}`}
              items={[
                {
                  label: "Active experiments",
                  value: activeCount,
                  caption: configUnavailable
                    ? "Store settings unavailable"
                    : titlePromotions.length
                      ? `${titlePromotions.length} ready to promote`
                      : undefined,
                },
                {
                  label: "Checkout completion lift",
                  value: checkout?.hasSample ? points(checkout.result.lift) + " pts" : null,
                  caption: checkout ? (
                    <>
                      <span className="kpi-scope sr-only">
                        {checkout.name}
                        <span className="sep"> · </span>
                        {versionName(checkout.treatmentKey)}
                      </span>
                      {checkout.hasSample
                        ? `${points(checkout.result.low)} to ${points(checkout.result.high)} pts`
                        : "Waiting for visitors"}
                    </>
                  ) : (
                    "No checkout test"
                  ),
                },
                {
                  label: "Average order value lift",
                  value: aov == null ? null : money(aov, true),
                  caption: checkout ? (
                    <>
                      <span className="kpi-scope sr-only">
                        {checkout.name}
                        <span className="sep"> · </span>
                        {versionName(checkout.treatmentKey)}
                      </span>
                      {aov == null ? "Not known" : "Range –"}
                    </>
                  ) : (
                    "No checkout test"
                  ),
                },
                {
                  label: "Incremental revenue",
                  value: revenue === null ? null : money(revenue),
                  caption:
                    report && revenue === null
                      ? "Nothing to compare yet"
                      : report
                        ? `Estimate, ${report.days} days`
                        : sample
                          ? "Last 30 days"
                          : undefined,
                },
              ].slice(0, planning ? 2 : 4)}
            />
          )}
          {!list && splitWarning}
          {list && records.length > 0 && visible.length === 0 ? (
            <EmptyState
              className="convert-list-empty"
              icon={<Search />}
              title={
                term
                  ? `No experiment matches “${query.trim()}”`
                  : "No experiments match these filters"
              }
              description="Check the spelling, or look in another tab."
              secondaryLabel={term ? "Clear search" : "Clear filters"}
              onSecondary={() => {
                if (term) setQuery("");
                else {
                  setLocation("all");
                  setFilter("all");
                }
              }}
            />
          ) : (
            <Card className={list ? "experiment-table experiment-list" : "experiment-table"}>
              <DataTable
                label="Experiments"
                rows={visible}
                rowId={(row) => row.key}
                rowLabel={(row) => row.name}
                state={visible.length ? "ready" : "empty"}
                message="No experiments to compare for this period."
                compactColumns={["name", "visitors", "lift", "status"]}
                columns={[
                  {
                    id: "name",
                    width: planning && !list ? "48%" : "22%",
                    label: list ? "Name" : "Experiment",
                    phone: "primary",
                    cell: (row) =>
                      list ? (
                        <TableName name={row.name} linked />
                      ) : (
                        <>
                          <button
                            className="overview-name"
                            type="button"
                            popoverTarget={"result-" + row.key}
                            aria-label={`Results for ${row.name}`}
                          >
                            <TableName name={row.name} linked />
                          </button>
                          <div className="overview-results" id={"result-" + row.key} popover="auto">
                            <div className="between">
                              <h2>{row.name}</h2>
                              <button
                                type="button"
                                popoverTarget={"result-" + row.key}
                                popoverTargetAction="hide"
                              >
                                Close
                              </button>
                            </div>
                            {"description" in row && <p>{row.description}</p>}
                            {resultDetails(row)}
                            {row.extras}
                          </div>
                        </>
                      ),
                    detail: (row) =>
                      blockedDrafts?.some(({ key }) => key === row.key) ? (
                        <Badge tone="warn">Draft changes</Badge>
                      ) : (
                        "Conversion"
                      ),
                  },
                  {
                    id: "where",
                    width: "15%",
                    label: "Where",
                    phone: "secondary",
                    cell: (row) => (
                      <>
                        {locationLabel(row.surface)}
                        {visitors(row) !== "-" && (
                          <span className="phone-visitors">, {visitors(row)} visitors</span>
                        )}
                        {row.status === "draft" && visitors(row) === "-" && (
                          <span className="phone-visitors">, not started</span>
                        )}
                      </>
                    ),
                  },
                  {
                    id: "visitors",
                    width: planning && !list ? "16%" : "11%",
                    label: "Visitors",
                    align: "right",
                    cell: visitors,
                  },
                  {
                    id: "lift",
                    width: planning && !list ? "12%" : "9%",
                    label: "Lift",
                    align: "right",
                    phone: "value",
                    cell: (row) =>
                      row.variants.length
                        ? row.variants.map((v) => (
                            <div key={v.treatmentKey} className={intervalClass(v)}>
                              {row.variants.length > 1 && versionName(v.treatmentKey) + " "}
                              {v.hasSample ? (
                                <>
                                  <span className="phone-lift-note">Lift estimate</span>
                                  {points(v.result.lift)} pts
                                  <span className="phone-lift-note">
                                    95% range{" "}
                                    {Number.isFinite(v.result.low) &&
                                    Number.isFinite(v.result.high) &&
                                    v.result.low <= v.result.high
                                      ? `${points(v.result.low)} to ${points(v.result.high)} pts`
                                      : "unavailable"}
                                  </span>
                                </>
                              ) : (
                                <>
                                  -
                                  <span className="phone-lift-note">{pendingComparison(v)}</span>
                                </>
                              )}
                            </div>
                          ))
                        : "-",
                  },

                  {
                    id: "range",
                    width: "24%",
                    label: `95% range, −${Math.ceil(rangeExtent)} to ${Math.ceil(rangeExtent)} pts`,
                    cell: ({ variants, status }: (typeof records)[number]) =>
                      status === "draft" ? (
                        <span className="pending-range">Not started</span>
                      ) : !variants.length ? (
                        "-"
                      ) : (
                        variants.map((v) =>
                          v.hasSample ? (
                            <div key={v.treatmentKey} className={intervalClass(v)}>
                              {interval(v.result)}
                            </div>
                          ) : (
                            <span className="pending-range" key={v.treatmentKey}>
                              {pendingComparison(v)}
                            </span>
                          ),
                        )
                      ),
                  },
                  {
                    id: "status",
                    label: "Status",
                    phone: "state",
                    width: "9rem",
                    cell: (row) =>
                      row.resultBadge ?? (
                        <Badge tone={statusTone(row.status)}>{statusLabel(row.status)}</Badge>
                      ),
                  },
                ]}
                rowExpansion={(row) =>
                  list
                    ? {
                        content:
                          "description" in row ? <p>{row.description}</p> : resultDetails(row),
                      }
                    : null
                }
                {...(list
                  ? {
                      rowActions: (row: (typeof records)[number]) =>
                        !preview ? (
                          row.extras
                        ) : row.status === "concluded" ? (
                          <Button variant="secondary" disabled>
                            Duplicate
                          </Button>
                        ) : (
                          <div className="row">
                            <Button variant="secondary" disabled>
                              Open
                            </Button>
                            <Button
                              variant="secondary"
                              aria-label={`More actions for ${row.name}`}
                              disabled
                            >
                              •••
                            </Button>
                          </div>
                        ),
                    }
                  : {})}
              />
            </Card>
          )}
          {list && (
            <>
              {report && (
                <p className="muted">
                  Lift compares versions. The 95% range shows how much the estimate could vary.
                </p>
              )}
              <Button
                variant="ghost"
                className="experiment-more"
                aria-expanded={showTools}
                onClick={() => setShowTools(!showTools)}
              >
                More
              </Button>
              {showTools && <div className="experiment-more">{method}</div>}
            </>
          )}
          {!list && (
            <Disclosure className="technical" summary="More">
              <div className="row">
                {!planning && report?.days === 30 && <DateWindow basePath="/" days={report.days} />}
                {sample && <Badge>Last 30 days</Badge>}
                <WorkspaceLink href="/experiments">Experiments</WorkspaceLink>
                <span>
                  Survey response rate{" "}
                  {report && report.surveyImpressions > 0 && report.surveyResponseRate !== null
                    ? (report.surveyResponseRate * 100).toFixed(1) + "%"
                    : "Not known"}
                </span>
                <WorkspaceLink
                  href={report && report.days !== 30 ? `/surveys?days=${report.days}` : "/surveys"}
                >
                  View surveys
                </WorkspaceLink>
              </div>
              {method}
            </Disclosure>
          )}
          {list && (
            <>
              <Disclosure
                className="technical experiment-method"
                summary="How results are calculated"
              >
                {method}
              </Disclosure>
            </>
          )}
        </div>
      )}
    </>
  );
}
