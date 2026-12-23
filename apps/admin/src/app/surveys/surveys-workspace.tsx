"use client";
import type { ConvertProfile } from "@archwayai/convert-config";
import { Badge, Button } from "@archwayai/ui/ui";
import { useState } from "react";
import { PageHeader } from "../../page-header";
import { Sep } from "../../sep";
import { objects, str, type Json } from "../config/promo-builder";
import { duplicateSurvey } from "../config/survey-builder";
import { DateWindow } from "../date-window";
import {
  applyStagedDraft,
  createEdit,
  findSurvey,
  stagedDomainEdit,
  stageDomainEdit,
  surveysOf,
  unstageDomainEdit,
  useWorkspaceDraft,
} from "../draft-store";
import { Navigate } from "../promos/navigate";
import { WorkspaceLink } from "../workspace";
import { editHref, readSurvey } from "./describe";
import { SurveyEditor } from "./survey-editor";
import { SurveyPanels, type SurveySummary } from "./survey-panels";

export interface SurveysWorkspaceProps {
  readonly source: "live" | "sample";
  readonly version: number;
  readonly digest: string;
  readonly profile: ConvertProfile;
  readonly applyEnabled: boolean;
  readonly tenantId?: string | undefined;
  readonly initialEditKey?: string | undefined;
  readonly initialNew: boolean;
  /** Live response analytics for `days`. Absent while editing, or when no report is connected. */
  readonly summaries?: readonly SurveySummary[] | undefined;
  readonly days?: number;
  /** Synthetic responses per saved option, then Other. Preview only. */
  readonly counts?: readonly number[] | undefined;
}

const optionKeys = (entry: Json) => objects(entry["options"]).map((option) => str(option["key"]));

/** Follows each saved option by key, so a drafted reorder or removal keeps the right numbers. */
function previewCounts(survey: Json, saved: Json, counts: readonly number[]) {
  const before = [...optionKeys(saved), "other"];
  return [...optionKeys(survey), "other"].map((key) => counts[before.indexOf(key)] ?? 0);
}

export function SurveysWorkspace({
  profile,
  initialEditKey,
  initialNew,
  summaries,
  days = 30,
  counts,
  ...loaded
}: SurveysWorkspaceProps) {
  const { shopDomain } = profile.host;
  const live = loaded.source === "live";
  const workspace = useWorkspaceDraft({ ...loaded, profile, shopDomain }, true);
  const { baseline, draft, update } = workspace;
  const [target, setTarget] = useState<string | null>(null);

  const editing = initialEditKey !== undefined || initialNew;
  // This component outlives the editor, so a followed target would reopen it from the list.
  if (editing && target !== null) setTarget(null);

  if (editing)
    return (
      <SurveyEditor
        key={initialEditKey ?? ""}
        editKey={initialNew ? undefined : initialEditKey}
        workspace={workspace}
        sample={!live}
        shopDomain={shopDomain}
      />
    );

  const entries = surveysOf(applyStagedDraft(baseline.profile, draft));
  const taken = entries.map((entry) => str(entry["key"]));
  const reports = new Map(summaries?.map((summary) => [summary.surveyKey, summary]));
  const unlisted = summaries?.filter(({ surveyKey }) => !taken.includes(surveyKey)) ?? [];
  const duplicate = (entry: Json) => {
    const copy = duplicateSurvey(entry, taken);
    update((current) => stageDomainEdit(current, "surveys", baseline, createEdit(copy, null)));
    setTarget(editHref(str(copy["key"])));
  };

  return (
    <>
      {target && <Navigate href={target} />}
      <PageHeader title="Surveys" sample={!live} shopDomain={shopDomain}>
        {live ? (
          summaries && <DateWindow basePath="/surveys" days={days} />
        ) : (
          <Badge>Last 30 days</Badge>
        )}
        {live && <Badge>Version {baseline.version}</Badge>}
        <WorkspaceLink className="btn-primary" href="/surveys?new=1">
          + New survey
        </WorkspaceLink>
      </PageHeader>
      {!live && (
        <p className="muted">
          Thank-you page
          <Sep />
          First-order attribution
        </p>
      )}
      {live && entries.length > 0 && (
        <p className="muted">
          A survey shows in your store after you place its block.{" "}
          <WorkspaceLink href="/blocks">Get the workspace ID and placement slot</WorkspaceLink>
        </p>
      )}
      {entries.length + unlisted.length === 0 && <p>No surveys for this workspace.</p>}
      {entries.map((entry) => {
        const key = str(entry["key"]);
        const edit = stagedDomainEdit(draft, "surveys", key);
        const survey = readSurvey(entry, edit?.entry);
        if (!survey) return null;
        const saved = findSurvey(baseline.profile, key);
        return (
          <SurveyPanels
            key={key}
            survey={survey}
            summary={reports.get(key)}
            counts={counts && saved && previewCounts(entry, saved, counts)}
            days={days}
            emptyNote={live && !summaries ? "Response analytics unavailable" : "No responses yet"}
            staged={edit !== undefined}
            actions={
              <div className="actions promo-actions">
                <WorkspaceLink
                  className="btn-secondary"
                  href={editHref(key)}
                  aria-label={`Edit ${key}`}
                >
                  Edit
                </WorkspaceLink>
                <Button
                  variant="secondary"
                  aria-label={`Duplicate ${key}`}
                  disabled={!workspace.ready}
                  onClick={() => duplicate(edit?.entry ?? entry)}
                >
                  Duplicate
                </Button>
                {edit && (
                  <Button
                    variant="secondary"
                    aria-label={`Remove draft of ${key}`}
                    onClick={() => update((current) => unstageDomainEdit(current, "surveys", key))}
                  >
                    Remove draft
                  </Button>
                )}
              </div>
            }
          />
        );
      })}
      {unlisted.map((summary) => (
        <SurveyPanels key={summary.surveyKey} summary={summary} days={days} />
      ))}
    </>
  );
}
