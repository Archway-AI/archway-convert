"use client";
import type { ConvertProfile } from "@archwayai/convert-config";
import { Badge, Button, Card } from "@archwayai/ui/ui";
import { useState } from "react";
import type { LiveOverviewResponse } from "../../live-data";
import { canQuickToggleStatus, type ExperimentStatus } from "../config/experiment-builder";
import { str, type Json } from "../config/promo-builder";
import {
  applyStagedDraft,
  createDomainEdit,
  experimentsOf,
  findExperiment,
  hasExperimentChanges,
  stagedDomainEdit,
  stageDomainEdit,
  unstageExperimentEdit,
  useWorkspaceDraft,
} from "../draft-store";
import { EntryActions } from "../entry-editor";
import { OverviewReport, type OverviewRow } from "../overview-report";
import { Navigate } from "../promos/navigate";
import { WorkspaceLink } from "../workspace";
import {
  experimentEditHref,
  placeLabel,
  readExperiment,
  splitSummary,
  statusLabel,
  statusTone,
} from "./describe";
import { ExperimentEditor, stageDuplicate } from "./experiment-editor";

export interface OverviewWorkspaceProps {
  readonly source: "live" | "sample";
  readonly version: number;
  readonly digest: string;
  readonly profile: ConvertProfile;
  readonly applyEnabled: boolean;
  readonly tenantId?: string | undefined;
  readonly initialEditKey?: string | undefined;
  readonly initialNew: boolean;
  /** The experiments with results. Empty while editing, or when no report is connected. */
  readonly rows: readonly OverviewRow[];
  readonly report?: LiveOverviewResponse | undefined;
}

const PROMOTION_BLOCK = "Publish or discard your draft changes before promoting a winner.";

export function OverviewWorkspace({
  profile,
  initialEditKey,
  initialNew,
  rows,
  report,
  ...loaded
}: OverviewWorkspaceProps) {
  const { shopDomain } = profile.host;
  const live = loaded.source === "live";
  const workspace = useWorkspaceDraft({ ...loaded, profile, shopDomain }, true);
  const { baseline, draft, update, ready } = workspace;
  const [target, setTarget] = useState<string | null>(null);

  const editing = initialEditKey !== undefined || initialNew;
  // This component outlives the editor, so a followed target would reopen it from the list.
  if (editing && target !== null) setTarget(null);

  if (editing)
    return (
      <ExperimentEditor
        key={initialEditKey ?? ""}
        editKey={initialNew ? undefined : initialEditKey}
        workspace={workspace}
        sample={!live}
        shopDomain={shopDomain}
      />
    );

  const candidate = applyStagedDraft(baseline.profile, draft);
  // The report and the configuration load separately, so either can be the first to know.
  const isConcluded = (key: string) =>
    findExperiment(baseline.profile, key)?.["status"] === "concluded" ||
    rows.some((row) => row.key === key && (row.decision ?? row).status === "concluded");
  const setStatus = (key: string, status: ExperimentStatus) =>
    update((current) => {
      const staged = stagedDomainEdit(current, "experiments", key);
      const base = staged ? staged.baseEntry : (findExperiment(baseline.profile, key) ?? null);
      const entry = staged?.entry ?? base;
      if (!entry) return current;
      const edit = createDomainEdit("experiments", { ...entry, status }, base);
      return stageDomainEdit(current, "experiments", baseline, edit);
    });

  const actionsFor = (entry: Json) => {
    const key = str(entry["key"]);
    const edit = stagedDomainEdit(draft, "experiments", key);
    // A winner that was promoted while a draft was open still ends the test.
    const concluded = isConcluded(key) || entry["status"] === "concluded";
    const toggle = concluded ? null : canQuickToggleStatus(candidate, entry);
    const label = toggle?.action === "pause" ? "Pause" : "Resume";
    return (
      <EntryActions
        entryKey={key}
        href={concluded ? undefined : experimentEditHref(key)}
        ready={ready}
        staged={edit !== undefined}
        onDuplicate={() => setTarget(stageDuplicate(workspace, edit?.entry ?? entry))}
        onRemoveDraft={() =>
          update((current) => unstageExperimentEdit(current, key, baseline.profile))
        }
      >
        {toggle && (
          <Button
            variant="secondary"
            aria-label={`${label} ${key}`}
            disabled={!ready}
            onClick={() => setStatus(key, toggle.targetStatus)}
          >
            {label}
          </Button>
        )}
      </EntryActions>
    );
  };

  const listed = rows.map((row) => {
    const { name } = findExperiment(candidate, row.key) ?? {};
    return {
      ...row,
      name: str(name) || row.name,
      status: isConcluded(row.key) ? "concluded" : row.status,
    };
  });
  const rowExtras = ({ key, status: reported }: OverviewRow) => {
    const entry = findExperiment(candidate, key);
    if (!entry) return null;
    const status = str(entry["status"]);
    const shown = reported !== "concluded" && (status !== "running" || status !== reported);
    const staged = stagedDomainEdit(draft, "experiments", key) !== undefined;
    return (
      <div className="experiment-actions">
        {(shown || staged) && (
          <div className="row">
            {shown && <Badge tone={statusTone(status)}>{statusLabel(status)}</Badge>}
            {staged && <Badge tone="warn">Draft changes</Badge>}
          </div>
        )}
        {actionsFor(entry)}
      </div>
    );
  };
  const inTable = new Set(rows.map(({ key }) => key));
  const others = experimentsOf(candidate).flatMap((entry) => {
    const key = str(entry["key"]);
    const edit = stagedDomainEdit(draft, "experiments", key);
    const experiment = inTable.has(key) ? null : readExperiment(entry, edit?.entry);
    return experiment ? [{ entry, experiment, staged: edit !== undefined }] : [];
  });
  const running = experimentsOf(baseline.profile).filter(({ status }) => status === "running");

  return (
    <>
      {target && <Navigate href={target} />}
      <OverviewReport
        sample={!live}
        shopDomain={shopDomain}
        report={report}
        rows={listed}
        publishedRows={rows}
        activeCount={report?.activeExperimentsCount ?? (live ? running.length : rows.length)}
        headerActions={
          <>
            {live && <Badge>Version {baseline.version}</Badge>}
            <WorkspaceLink className="btn-primary" href="/?new=1">
              + New experiment
            </WorkspaceLink>
          </>
        }
        rowExtras={rowExtras}
        promotionBlock={(key) =>
          !ready
            ? "Checking for draft changes..."
            : hasExperimentChanges(draft, baseline, key)
              ? PROMOTION_BLOCK
              : undefined
        }
      >
        {others.length > 0 && (
          <Card className="panel">
            <h2>Draft and other experiments</h2>
            {others.map(({ entry, experiment, staged }) => (
              <div className="entry" key={experiment.key}>
                <div className="between">
                  <h3>{experiment.name}</h3>
                  <div className="row">
                    <Badge tone={statusTone(experiment.status)}>
                      {statusLabel(experiment.status)}
                    </Badge>
                    {staged && <Badge tone="warn">Draft changes</Badge>}
                  </div>
                </div>
                <p>{placeLabel(experiment)}</p>
                <p className="muted">Traffic split: {splitSummary(experiment)}</p>
                {actionsFor(entry)}
              </div>
            ))}
          </Card>
        )}
      </OverviewReport>
    </>
  );
}
