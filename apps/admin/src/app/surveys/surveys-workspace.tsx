"use client";
import { TriangleAlert, MessageSquare } from "lucide-react";
import { TableName } from "../table-name";
import type { ConvertProfile } from "@archwayai/convert-config";
import { Badge, Card, DataTable, EmptyState } from "@archwayai/ui/ui";
import { useState } from "react";
import { PageHeader } from "../../page-header";
import { formatSlot } from "../../slots";
import { objects, str, type Json } from "../config/promo-builder";
import { duplicateSurvey, questionTypeLabel } from "../config/survey-builder";
import { DateWindow } from "../date-window";
import {
  applyStagedDraft,
  blocksOf,
  createEdit,
  findSurvey,
  stagedDomainEdit,
  stageDomainEdit,
  surveysOf,
  unstageDomainEdit,
  useWorkspaceDraft,
} from "../draft-store";
import { EntryActions } from "../entry-editor";
import { Navigate } from "../promos/navigate";
import { RetryRead, WorkspaceLink } from "../workspace";
import { editHref, readSurvey } from "./describe";
import { SurveyEditor } from "./survey-editor";
import { SurveyPanels, previewChannels, type SurveySummary } from "./survey-panels";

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
  readonly reportKey?: string | undefined;
  readonly reportError?: string | undefined;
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
  reportKey,
  reportError,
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

  const candidate = applyStagedDraft(baseline.profile, draft);
  const entries = surveysOf(candidate);
  const taken = entries.map((entry) => str(entry["key"]));
  const reports = new Map(summaries?.map((summary) => [summary.surveyKey, summary]));
  const unlisted = summaries?.filter(({ surveyKey }) => !taken.includes(surveyKey)) ?? [];
  const duplicate = (entry: Json) => {
    const copy = duplicateSurvey(entry, taken);
    update((current) => stageDomainEdit(current, "surveys", baseline, createEdit(copy, null)));
    setTarget(editHref(str(copy["key"])));
  };

  const records = entries.flatMap((entry) => {
    const key = str(entry["key"]);
    const edit = stagedDomainEdit(draft, "surveys", key);
    const survey = readSurvey(entry, edit?.entry);
    if (!survey) return [];
    const saved = findSurvey(baseline.profile, key);
    return [
      {
        key,
        editable: {
          entry,
          edit,
          survey,
          counts: counts && saved ? previewCounts(entry, saved, counts) : undefined,
        },
        summary: reports.get(key),
        settings: survey,
      },
    ];
  });
  const rows = [
    ...records,
    ...unlisted.map((summary) => ({
      key: summary.surveyKey,
      editable: null,
      summary,
      settings: summary,
    })),
  ];
  const listHref = days === 30 ? "/surveys" : `/surveys?days=${days}`;
  const reportHref = (key: string, includeWindow = true) =>
    `/surveys?report=${encodeURIComponent(key)}${includeWindow && days !== 30 ? `&days=${days}` : ""}`;
  const noResponses = live && !summaries ? "Response analytics unavailable" : "No responses yet";
  const date = live ? (
    (summaries || reportError) && (
      <DateWindow basePath={reportKey ? reportHref(reportKey, false) : "/surveys"} days={days} />
    )
  ) : (
    <Badge>Last 30 days</Badge>
  );

  if (reportKey) {
    const row = rows.find(({ key }) => key === reportKey);
    const edit = row?.editable;
    const firstResponse = !!(
      edit &&
      row?.summary &&
      row.summary.responses === 0 &&
      row.summary.impressions === 0
    );
    return (
      <>
        <PageHeader
          title={row?.settings.prompt ?? "Survey unavailable"}
          sample={!live}
          shopDomain={shopDomain}
          back={{ label: "Surveys", href: listHref }}
        >
          {!firstResponse && date}
          {edit && !firstResponse && (
            <WorkspaceLink className="btn-secondary" href={editHref(reportKey)}>
              Edit survey
            </WorkspaceLink>
          )}
        </PageHeader>
        {reportError && (
          <p className="warning" role="alert">
            {reportError} <RetryRead />
          </p>
        )}
        {firstResponse ? (
          <EmptyState
            className="convert-list-empty"
            icon={<MessageSquare />}
            title="No answers yet"
            description={
              edit.survey.enabled
                ? "Answers will appear here after someone responds."
                : "This survey is off. Turn it on to collect answers."
            }
          >
            <WorkspaceLink className="btn-primary" href={editHref(reportKey)}>
              Edit survey
            </WorkspaceLink>
          </EmptyState>
        ) : edit ? (
          <SurveyPanels
            survey={edit.survey}
            summary={row?.summary}
            counts={edit.counts}
            days={days}
            emptyNote={noResponses}
            staged={edit.edit !== undefined}
          />
        ) : row?.summary ? (
          <SurveyPanels summary={row.summary} days={days} />
        ) : (
          <EmptyState
            title="Survey unavailable"
            description="This survey may have been removed or renamed."
          >
            <WorkspaceLink href={listHref}>Back to surveys</WorkspaceLink>
          </EmptyState>
        )}
      </>
    );
  }

  const create = (
    <WorkspaceLink className="btn-primary" href="/surveys?new=1">
      New survey
    </WorkspaceLink>
  );
  return (
    <>
      {target && <Navigate href={target} />}
      <PageHeader title="Surveys" sample={!live} shopDomain={shopDomain}>
        {rows.length > 0 && date}

        {rows.length > 0 && create}
      </PageHeader>
      {reportError && (
        <div className="panel publish-notice between survey-failure" role="alert">
          <span className="row">
            <TriangleAlert size={16} aria-hidden="true" /> Survey reports could not load. You can
            still edit surveys.{" "}
            {reportError.startsWith("Could not reach Convert right now.") ? null : reportError}
          </span>
          <WorkspaceLink
            className="btn-secondary"
            href={listHref}
            onClick={(event) => {
              event.preventDefault();
              window.location.reload();
            }}
          >
            Try again
          </WorkspaceLink>
        </div>
      )}
      {live &&
        entries.length > 0 &&
        !blocksOf(candidate).some((block) => block["blockType"] === "survey_card") && (
          <p className="muted">
            A survey shows in your store after you place its block.{" "}
            <WorkspaceLink href="/blocks">Go to Blocks</WorkspaceLink>
          </p>
        )}
      {!rows.length ? (
        <EmptyState
          icon={<MessageSquare />}
          title="No surveys yet"
          className="convert-list-empty"
          description="Create a survey to collect feedback."
        >
          {create}
        </EmptyState>
      ) : (
        <div className="collection">
          <Card>
            <DataTable
              label="Surveys"
              rows={rows}
              rowId={(row) => row.key}
              columns={[
                {
                  id: "survey",
                  width: "22%",
                  label: "Survey",
                  phone: "primary",
                  cell: (row) => (
                    <WorkspaceLink
                      href={reportHref(row.key)}
                      aria-label={`Open answers for ${row.settings.prompt}`}
                    >
                      <TableName name={row.settings.prompt} linked />
                    </WorkspaceLink>
                  ),
                  detail: (row) =>
                    row.settings.questionType === "nps"
                      ? "Score 0 to 10"
                      : row.settings.questionType === "open_ended"
                        ? "Open answer"
                        : questionTypeLabel(row.settings.questionType ?? "single_choice"),
                },
                {
                  id: "where",
                  width: "15%",
                  label: "Where",
                  phone: "secondary",
                  cell: (row) => formatSlot(row.settings.slot),
                },
                {
                  id: "shown",
                  width: "7%",
                  label: "Shown",
                  phone: "extra",
                  align: "right",
                  cell: (row) => row.summary?.impressions?.toLocaleString("en-US") ?? "-",
                },
                {
                  id: "answers",
                  width: "7%",
                  label: "Answers",
                  phone: "value",
                  align: "right",
                  cell: ({ summary, editable }) =>
                    summary?.responses.toLocaleString("en-US") ??
                    (editable?.counts
                      ? previewChannels(editable.survey, editable.counts).reduce(
                          (total, option) => total + option.count,
                          0,
                        )
                      : "-"),
                },
                {
                  id: "rate",
                  width: "11%",
                  label: "Response rate",
                  phone: "extra",
                  align: "right",
                  cell: ({ summary }) =>
                    summary?.impressions && summary.responseRatePct !== null
                      ? summary.responseRatePct.toFixed(1) + "%"
                      : "-",
                },
                {
                  id: "subtotal",
                  width: "13%",
                  label: "Order subtotal",
                  phone: "extra",
                  align: "right",
                  cell: () => "-",
                },
                {
                  id: "status",
                  label: "Status",
                  phone: "state",
                  cell: (row) => (
                    <>
                      <Badge tone={row.settings.enabled ? "ok" : "idle"}>
                        {row.settings.enabled ? "On" : "Off"}
                      </Badge>
                      {row.editable?.edit && <Badge tone="warn">Draft changes</Badge>}
                      {!row.editable && <Badge>Historical</Badge>}
                    </>
                  ),
                },
              ]}
              rowActions={({ key, editable }) =>
                editable && (
                  <EntryActions
                    entryKey={key}
                    href={editHref(key)}
                    ready={workspace.ready}
                    staged={editable.edit !== undefined}
                    onDuplicate={() => duplicate(editable.edit?.entry ?? editable.entry)}
                    onRemoveDraft={() =>
                      update((current) => unstageDomainEdit(current, "surveys", key))
                    }
                  />
                )
              }
            />
          </Card>
        </div>
      )}
      {rows.length > 0 && (
        <p className="muted">
          Answer subtotals can overlap when shoppers pick more than one answer.
        </p>
      )}
      {live && !summaries && !reportError && rows.length > 0 && (
        <p className="muted">{noResponses}</p>
      )}
    </>
  );
}
