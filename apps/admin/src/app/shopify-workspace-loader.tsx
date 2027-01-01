"use client";
import type { ConvertProfile, ProfileDiffPlan } from "@archwayai/convert-config";
import { parseConvertProfile } from "@archwayai/convert-config/schema";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { LiveOverviewResponse, LiveSurveysSummaryResponse } from "../live-data";
import type { ConfigAuditEntry } from "../plan";
import { ReportError } from "../report-error";
import { adminFetch, hasAppBridge } from "./admin-fetch";
import { BlocksWorkspace } from "./blocks/blocks-workspace";
import { ConfigActivityView, ConfigReviewView } from "./config/config-views";
import { forTenant } from "./config/model";
import { OverviewWorkspace } from "./experiments/overview-workspace";
import { LandingPagesWorkspace } from "./landing-pages/landing-pages-workspace";
import { reportRows } from "./overview-rows";
import { PromosWorkspace } from "./promos/promos-workspace";
import { RulesetsWorkspace } from "./rulesets/rulesets-workspace";
import { SurveysWorkspace } from "./surveys/surveys-workspace";
import { WorkspaceLoading } from "./workspace-loading";
import { PageHeader } from "../page-header";
import { WorkspaceReload, WorkspaceLink, PageTitle } from "./workspace";

export type ShopifyWorkspacePage =
  | "overview"
  | "rulesets"
  | "blocks"
  | "promos"
  | "surveys"
  | "landing-pages"
  | "config"
  | "config-activity";

const TITLES = {
  overview: "Overview",
  rulesets: "Offer rules",
  blocks: "Blocks",
  promos: "Promos",
  surveys: "Surveys",
  "landing-pages": "Landing pages",
  config: "Publish",
  "config-activity": "Activity",
} as const satisfies Record<ShopifyWorkspacePage, string>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface LiveBaseline {
  readonly source: "live";
  readonly version: number;
  readonly digest: string;
  readonly profile: ConvertProfile;
  readonly applyEnabled: boolean;
  readonly tenantId: string;
}

type Failure = { readonly status?: number | undefined; readonly error?: string | undefined };

type Loaded = {
  readonly baseline: LiveBaseline;
  readonly overview?: LiveOverviewResponse | undefined;
  readonly surveys?: LiveSurveysSummaryResponse | undefined;
  readonly timeZone?: string | undefined;
  readonly audit?: readonly ConfigAuditEntry[] | undefined;
  readonly baselinePlan?: ProfileDiffPlan | undefined;
  /** The server's canonical Source JSON for the baseline profile, byte for byte. */
  readonly canonicalProfile?: string | undefined;
};

type LoadState =
  | { readonly kind: "failed"; readonly failure: Failure }
  | { readonly kind: "ready"; readonly loaded: Loaded };

export interface ShopifyWorkspaceLoaderProps {
  readonly page: ShopifyWorkspacePage;
  readonly initialEditKey?: string | undefined;
  readonly reportKey?: string | undefined;
  readonly plannedVisitors?: string | undefined;
  readonly initialNew?: boolean | undefined;
  /** The reporting window for Overview and Surveys. */
  readonly days?: number | undefined;
  readonly configView?: "review" | "source" | "transfer" | undefined;
}

class LoadFailure extends Error {
  readonly failure: Failure;
  constructor(failure: Failure) {
    super(failure.error ?? "load_failed");
    this.failure = failure;
  }
}

async function getJson(
  path: string,
  signal: AbortSignal,
  init: RequestInit = {},
): Promise<Record<string, unknown>> {
  const response = await adminFetch(path, { cache: "no-store", ...init, signal });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // A non-JSON answer is treated like any other failure below.
  }
  const record =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  if (!response.ok || !record) {
    const error = record?.["error"];
    throw new LoadFailure({
      status: response.ok ? 502 : response.status,
      error: typeof error === "string" ? error : "api_unavailable",
    });
  }
  return record;
}

function readBaseline(data: Record<string, unknown>): LiveBaseline {
  const { source, version, digest, profile, applyEnabled, tenantId } = data;
  const parsed = parseConvertProfile(profile);
  if (
    source !== "live" ||
    !Number.isSafeInteger(version) ||
    typeof digest !== "string" ||
    typeof applyEnabled !== "boolean" ||
    typeof tenantId !== "string" ||
    !UUID.test(tenantId) ||
    !parsed.ok
  ) {
    throw new LoadFailure({ status: 502, error: "api_unavailable" });
  }
  return {
    source: "live",
    version: version as number,
    digest,
    profile: parsed.value,
    applyEnabled,
    tenantId,
  };
}

/** Each answer must be about the store the baseline loaded, or the page shows nothing from it. */
function sameStore<T>(baseline: LiveBaseline, data: Record<string, unknown>): T {
  if (data["tenantId"] !== baseline.tenantId) {
    throw new LoadFailure({ status: 502, error: "tenant_mismatch" });
  }
  return data as T;
}

async function load(props: ShopifyWorkspaceLoaderProps, signal: AbortSignal): Promise<Loaded> {
  if (!hasAppBridge()) throw new LoadFailure({ error: "app_bridge_unavailable" });
  const editing = props.initialEditKey !== undefined || props.initialNew === true;
  const days = new URLSearchParams({ days: String(props.days ?? 30) });
  const companion =
    props.page === "overview" && !editing
      ? getJson(`/api/analytics/overview?${days}`, signal)
      : props.page === "surveys" && !editing
        ? getJson(`/api/surveys/summary?${days}`, signal)
        : props.page === "config-activity"
          ? getJson("/api/config/audit", signal)
          : undefined;
  const [rawBaseline, rawCompanion] = await Promise.all([
    getJson("/api/config/baseline", signal),
    companion,
  ]);
  const baseline = readBaseline(rawBaseline);
  if (props.page === "config") {
    // Source JSON must be the server's canonical text; a client re-serialization would differ.
    const canonicalProfile = rawBaseline["canonicalProfile"];
    if (typeof canonicalProfile !== "string")
      throw new LoadFailure({ status: 502, error: "api_unavailable" });
    // The plan is pinned to the store just loaded. Its body is compact JSON: the indented canonical
    // text of a profile near the request limit could exceed it while the profile itself fits.
    const plan = await getJson(forTenant("/api/config/plan", baseline.tenantId), signal, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(baseline.profile),
    });
    if (plan["valid"] !== true || plan["hasChanges"] !== false || !Array.isArray(plan["changes"]))
      throw new LoadFailure({ status: 502, error: "api_unavailable" });
    return { baseline, baselinePlan: plan as unknown as ProfileDiffPlan, canonicalProfile };
  }
  if (props.page === "promos") {
    const metadata = await getJson(
      `${forTenant("/api/config/audit", baseline.tenantId)}&limit=1`,
      signal,
    ).catch(() => undefined);
    if (
      metadata &&
      metadata["tenantId"] === baseline.tenantId &&
      typeof metadata["timeZone"] === "string"
    )
      return { baseline, timeZone: metadata["timeZone"] };
  }
  if (rawCompanion === undefined) return { baseline };
  if (props.page === "overview")
    return { baseline, overview: sameStore<LiveOverviewResponse>(baseline, rawCompanion) };
  if (props.page === "surveys")
    return { baseline, surveys: sameStore<LiveSurveysSummaryResponse>(baseline, rawCompanion) };
  const { entries, timeZone } = sameStore<{ entries: unknown; timeZone?: string }>(
    baseline,
    rawCompanion,
  );
  if (!Array.isArray(entries)) throw new LoadFailure({ status: 502, error: "api_unavailable" });
  return { baseline, timeZone, audit: entries as ConfigAuditEntry[] };
}

function render(props: ShopifyWorkspaceLoaderProps, loaded: Loaded): ReactNode {
  const { baseline } = loaded;
  const editor = {
    plannedVisitors: props.plannedVisitors,
    initialEditKey: props.initialEditKey,
    initialNew: props.initialNew === true,
  };
  switch (props.page) {
    case "overview":
      return loaded.overview ? (
        <OverviewWorkspace
          {...baseline}
          {...editor}
          rows={reportRows(loaded.overview)}
          report={loaded.overview}
        />
      ) : (
        <OverviewWorkspace {...baseline} {...editor} rows={[]} />
      );
    case "surveys":
      return loaded.surveys ? (
        <SurveysWorkspace
          {...baseline}
          {...editor}
          reportKey={props.reportKey}
          summaries={loaded.surveys.surveys}
          days={loaded.surveys.days}
        />
      ) : (
        <SurveysWorkspace {...baseline} {...editor} reportKey={props.reportKey} />
      );
    case "rulesets":
      return <RulesetsWorkspace {...baseline} {...editor} />;
    case "blocks":
      return <BlocksWorkspace {...baseline} {...editor} />;
    case "promos":
      return (
        <PromosWorkspace timeZone={loaded.timeZone} {...baseline} {...editor} now={Date.now()} />
      );
    case "landing-pages":
      return <LandingPagesWorkspace {...baseline} {...editor} />;
    case "config":
      return (
        <ConfigReviewView
          baseline={baseline}
          initialProfile={loaded.canonicalProfile!}
          baselinePlan={loaded.baselinePlan!}
          initialView={props.configView ?? "review"}
        />
      );
    case "config-activity":
      return (
        <ConfigActivityView
          baseline={baseline}
          audit={{ source: "live", entries: loaded.audit ?? [], timeZone: loaded.timeZone }}
          shopDomain={baseline.profile.host.shopDomain}
        />
      );
  }
}

/** Identifies the data a selection needs; each selection gets its own loader instance. */
function loadKey(props: ShopifyWorkspaceLoaderProps): string {
  return JSON.stringify([
    props.page,
    props.days ?? null,
    props.initialEditKey ?? null,
    props.initialNew === true,
    props.plannedVisitors ?? null,
    props.configView ?? null,
  ]);
}

/**
 * The first document load inside Shopify Admin carries no `Authorization` header, so the server cannot
 * render live data. This loader fetches it in the browser with an App Bridge session token, then renders
 * the same workspace the server would. Any failure, including a page opened outside Shopify Admin, shows
 * an error and never sample data.
 */
export function ShopifyWorkspaceLoader(props: ShopifyWorkspaceLoaderProps) {
  // A new selection remounts the loader, so it starts loading and never shows another selection's data,
  // even when navigation returns to an earlier selection while a later one is still pending.
  return <ShopifyWorkspaceLoaderInner key={loadKey(props)} {...props} />;
}

function ShopifyWorkspaceLoaderInner(props: ShopifyWorkspaceLoaderProps) {
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt((previous) => previous + 1), []);
  const [state, setState] = useState<LoadState | undefined>(undefined);
  const { page, initialEditKey, initialNew, days, configView } = props;

  useEffect(() => {
    const controller = new AbortController();
    load({ page, initialEditKey, initialNew, days, configView }, controller.signal).then(
      (loaded) => {
        if (!controller.signal.aborted) setState({ kind: "ready", loaded });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          kind: "failed",
          failure: error instanceof LoadFailure ? error.failure : { error: "api_unavailable" },
        });
      },
    );
    return () => controller.abort();
  }, [page, initialEditKey, initialNew, days, configView, attempt]);

  if (state?.kind === "ready")
    return (
      <WorkspaceReload.Provider value={reload}>
        {render(props, state.loaded)}
      </WorkspaceReload.Provider>
    );
  if (state?.kind === "failed")
    return (
      <WorkspaceReload.Provider
        value={state.failure.error === "app_bridge_unavailable" ? undefined : reload}
      >
        <ReportError
          title={TITLES[page]}
          error={state.failure.error}
          status={state.failure.status}
          surface="shopify"
        />
      </WorkspaceReload.Provider>
    );
  return (
    <>
      {page === "blocks" ? (
        <PageHeader title="Blocks" sample={false} pending>
          <WorkspaceLink className="btn-primary" href="/blocks?new=1">
            New block
          </WorkspaceLink>
        </PageHeader>
      ) : (
        <PageTitle>{TITLES[page]}</PageTitle>
      )}
      <span className="sr-only" role="status">
        Loading store workspace...
      </span>
      <WorkspaceLoading title={TITLES[page]} />
    </>
  );
}
