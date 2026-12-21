"use client";
import { Badge, Button } from "@archwayai/ui/ui";
import { ArrowLeft } from "lucide-react";
import { useState } from "react";
import { PageHeader } from "../../page-header";
import { Choice, OptionRows, Text, Toggle, type SetField } from "../config/form-fields";
import { str, uniqueKey, type Json } from "../config/promo-builder";
import {
  buildSurveyEntry,
  isChoice,
  questionTypes,
  surveyAdvancedSettings,
  surveyDefaults,
  surveyFormFromEntry,
  surveySlots,
  type SurveyForm,
} from "../config/survey-builder";
import {
  createEdit,
  findSurvey,
  sameJson,
  stagedDomainEdit,
  stagedDomainEdits,
  stageDomainEdit,
  surveysOf,
  type useWorkspaceDraft,
} from "../draft-store";
import { Navigate } from "../promos/navigate";
import { FocusModeSync, WorkspaceLink } from "../workspace";
import { editHref } from "./describe";
import { SurveyPreview } from "./survey-preview";

type Workspace = ReturnType<typeof useWorkspaceDraft>;

const newSurvey: SurveyForm = {
  ...surveyDefaults,
  enabled: true,
  slot: "thank_you_after_details",
  optionRows: surveyDefaults.options.split(", ").map((label) => ({ label })),
  allowOther: true,
  otherLabel: "",
  randomizeOptions: true,
  skipReturningCustomers: true,
  maxSelections: "",
  incentiveLabel: "",
};

/** What the form edits, fixed when editing starts so a refresh cannot swap it mid-edit. */
interface Source {
  /** The staged or saved survey the form was filled from. Undefined for a new survey. */
  readonly current: Json | undefined;
  /** The published survey the edit is compared with, or null when there is none. */
  readonly base: Json | null;
  readonly version: number;
  readonly digest: string;
}

interface Session {
  readonly source: Source;
  readonly initial: SurveyForm;
  readonly form: SurveyForm;
  /** The last survey the form could build, so the preview survives a half-typed value. */
  readonly preview: Json;
}

function sourceFor({ baseline, draft }: Workspace, key: string | undefined): Source | null {
  const { version, digest, profile } = baseline;
  if (key === undefined) return { current: undefined, base: null, version, digest };
  const staged = stagedDomainEdit(draft, "surveys", key);
  const live = findSurvey(profile, key);
  if (staged) return { current: staged.entry, base: staged.baseEntry, version, digest };
  return live ? { current: live, base: live, version, digest } : null;
}

function startSession(source: Source, takenKeys: readonly string[]): Session {
  const initial = source.current
    ? surveyFormFromEntry(source.current)
    : { ...newSurvey, key: uniqueKey(newSurvey.key, takenKeys) };
  const built = buildSurveyEntry(source.current, initial);
  return {
    source,
    initial,
    form: initial,
    preview: source.current ?? (built.ok ? built.entry : {}),
  };
}

function BackLink() {
  return (
    <WorkspaceLink className="back-link" href="/surveys">
      <ArrowLeft size={17} aria-hidden="true" />
      Surveys
    </WorkspaceLink>
  );
}

function SurveyFields({
  form,
  set,
  creating,
}: {
  form: SurveyForm;
  set: SetField<SurveyForm>;
  creating: boolean;
}) {
  const choice = isChoice(form.questionType);
  return (
    <>
      <div className="row">
        <Toggle label="Enabled" checked={form.enabled ?? true} onChange={set("enabled")} />
        {creating && <Text label="Survey key" value={form.key} onChange={set("key")} />}
        <Choice
          label="Placement slot"
          value={form.slot ?? "thank_you_after_details"}
          options={surveySlots}
          onChange={set("slot")}
        />
        <Text label="Prompt" value={form.prompt} onChange={set("prompt")} />
        <Choice
          label="Question type"
          value={form.questionType}
          options={questionTypes}
          onChange={set("questionType")}
        />
      </div>
      {choice && (
        <>
          <OptionRows rows={form.optionRows ?? []} onChange={set("optionRows")} />
          <div className="row">
            <Toggle
              label={'Allow "Other"'}
              checked={form.allowOther ?? true}
              onChange={set("allowOther")}
            />
            {form.allowOther !== false && (
              <Text
                label="Other label (optional)"
                placeholder="Other"
                value={form.otherLabel ?? ""}
                onChange={set("otherLabel")}
              />
            )}
            <Toggle
              label="Randomize options"
              checked={form.randomizeOptions ?? true}
              onChange={set("randomizeOptions")}
            />
            {form.questionType === "multi_response" && (
              <Text
                label="Max selections (optional)"
                type="number"
                value={form.maxSelections ?? ""}
                onChange={set("maxSelections")}
              />
            )}
          </div>
        </>
      )}
      <div className="row">
        <Toggle
          label="Skip returning customers"
          checked={form.skipReturningCustomers ?? true}
          onChange={set("skipReturningCustomers")}
        />
        <Text
          label="Incentive coupon code (optional)"
          value={form.couponCode}
          onChange={set("couponCode")}
        />
        {form.couponCode.trim() && (
          <Text
            label="Incentive label (optional)"
            placeholder="10% off your next order"
            value={form.incentiveLabel ?? ""}
            onChange={set("incentiveLabel")}
          />
        )}
      </div>
    </>
  );
}

function EditorForm({
  editKey,
  source,
  workspace,
}: {
  editKey: string | undefined;
  source: Source;
  workspace: Workspace;
}) {
  const { baseline, draft, update } = workspace;
  const takenKeys = [
    ...surveysOf(baseline.profile).map((survey) => str(survey["key"])),
    ...stagedDomainEdits(draft, "surveys").map(({ key }) => key),
  ];
  const [session, setSession] = useState(() => startSession(source, takenKeys));
  const [target, setTarget] = useState<string | null>(null);
  const { form, initial } = session;
  const creating = editKey === undefined;
  const dirty = !sameJson(form, initial);

  // Follow a staged, published or refreshed survey, but never replace what someone is typing.
  if (
    !creating &&
    !dirty &&
    !(
      sameJson(source.current, session.source.current) && sameJson(source.base, session.source.base)
    )
  )
    setSession(startSession(source, takenKeys));

  const built = buildSurveyEntry(session.source.current, form);
  const problem =
    creating && !target && takenKeys.includes(form.key)
      ? `Key ${form.key} already exists. Choose another key.`
      : built.ok
        ? null
        : built.message;

  const set: SetField<SurveyForm> = (field) => (value) =>
    setSession((current) => {
      const next = { ...current.form, [field]: value };
      const result = buildSurveyEntry(current.source.current, next);
      return { ...current, form: next, preview: result.ok ? result.entry : current.preview };
    });

  function stage() {
    if (!built.ok || problem) return;
    const { base } = session.source;
    // An edit started on an older copy of this survey keeps that version, so publishing rechecks it.
    const { version, digest } = sameJson(base, source.base) ? source : session.source;
    const edit = createEdit(built.entry, base);
    update((current) => stageDomainEdit(current, "surveys", { version, digest }, edit));
    if (creating) setTarget(editHref(form.key));
    else setSession(startSession({ ...session.source, current: built.entry }, takenKeys));
  }

  const advanced = session.source.current ? surveyAdvancedSettings(session.source.current) : [];
  return (
    <div className="promo-editor">
      {target && <Navigate href={target} replace />}
      <section className="panel" aria-label="Survey settings">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            stage();
          }}
        >
          <SurveyFields form={form} set={set} creating={creating} />
          {advanced.length > 0 && (
            <p className="muted">Unchanged advanced settings: {advanced.join(", ")}.</p>
          )}
          {problem && (
            <p className="warning" role="alert">
              {problem}
            </p>
          )}
          <div className="actions">
            <Button
              type="submit"
              variant="primary"
              disabled={problem !== null || (!creating && !dirty)}
            >
              Save draft
            </Button>
            <Button
              variant="secondary"
              disabled={!dirty}
              onClick={() => setSession(startSession(session.source, takenKeys))}
            >
              Reset edits
            </Button>
            <WorkspaceLink className="btn-secondary" href="/config?view=source">
              Open in Source JSON
            </WorkspaceLink>
          </div>
          <p className="muted" role="status">
            {dirty
              ? "Changes are not saved to your draft yet."
              : creating || !stagedDomainEdit(draft, "surveys", form.key)
                ? "Save your changes to a draft, then review and publish."
                : "Saved to your draft. Review and publish when ready."}
          </p>
        </form>
      </section>
      <SurveyPreview entry={session.preview} />
    </div>
  );
}

/** The focused editor for one survey. A missing `editKey` starts a new one. */
export function SurveyEditor({
  editKey,
  workspace,
  sample,
  shopDomain,
}: {
  editKey: string | undefined;
  workspace: Workspace;
  sample: boolean;
  shopDomain?: string | undefined;
}) {
  const source = sourceFor(workspace, editKey);
  const staged =
    editKey !== undefined && stagedDomainEdit(workspace.draft, "surveys", editKey) !== undefined;
  // Staged edits are only known in the browser.
  const { ready } = workspace;
  return (
    <>
      <FocusModeSync active />
      <BackLink />
      <PageHeader
        title={editKey === undefined ? "New survey" : "Edit survey"}
        sample={sample}
        shopDomain={shopDomain}
      >
        {staged && <Badge tone="warn">Draft changes</Badge>}
        {editKey !== undefined && <code>{editKey}</code>}
      </PageHeader>
      {!ready ? (
        <p role="status">Loading editor...</p>
      ) : source ? (
        <EditorForm editKey={editKey} source={source} workspace={workspace} />
      ) : (
        <div className="warning" role="status">
          <span>
            No survey uses the key <code>{editKey}</code>. It may have been removed or renamed.
          </span>
          <WorkspaceLink href="/surveys">View all surveys</WorkspaceLink>
        </div>
      )}
    </>
  );
}
