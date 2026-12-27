"use client";
import { WorkspaceLoading } from "../workspace-loading";
import { useUnsavedEdits } from "../leave";
import { Button, Disclosure } from "@archwayai/ui/ui";
import { EditorExtrasTarget } from "../editor-extras";
import { useId, useState } from "react";
import { PageHeader } from "../../page-header";
import {
  Choice,
  OptionRows,
  SurveyAnswerKeys,
  Text,
  Toggle,
  type SetField,
} from "../config/form-fields";
import { str, uniqueKey, type Json } from "../config/promo-builder";
import {
  buildSurveyEntry,
  isChoice,
  questionTypes,
  ANSWER_LENGTH,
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

function SurveyFields({ form, set }: { form: SurveyForm; set: SetField<SurveyForm> }) {
  const choice = isChoice(form.questionType);
  return (
    <>
      <div className="between editor-card-title">
        <h2>Survey</h2>
        <Toggle
          label={(form.enabled ?? true) ? "On" : "Off"}
          checked={form.enabled ?? true}
          onChange={set("enabled")}
        />
      </div>
      <Text label="Question" value={form.prompt} onChange={set("prompt")} />
      <div className="row">
        <Choice
          label="Kind"
          value={form.questionType}
          options={questionTypes}
          onChange={set("questionType")}
        />
        <Choice
          label="Placement"
          value={form.slot ?? "thank_you_after_details"}
          options={surveySlots}
          onChange={set("slot")}
        />
      </div>
      {choice && (
        <>
          {isChoice(form.questionType) && (
            <p className="muted">
              Commerce allows 200 characters per question and up to 20 answers of 100 characters
              each. This editor limits answers to {ANSWER_LENGTH} characters. Commerce skips answers
              with links or markup.
            </p>
          )}
          <OptionRows rows={form.optionRows ?? []} onChange={set("optionRows")} showKeys={false} />
          {form.questionType === "multi_response" && (
            <Text
              label="Most answers a shopper can choose"
              type="number"
              value={form.maxSelections ?? ""}
              onChange={set("maxSelections")}
            />
          )}
          <div className="survey-switches">
            <Toggle
              label={'Allow "Other"'}
              checked={form.allowOther ?? true}
              onChange={set("allowOther")}
            />
            {form.allowOther !== false && (
              <Text
                label="Label for “Other”"
                placeholder="Other"
                value={form.otherLabel ?? ""}
                onChange={set("otherLabel")}
              />
            )}
            <Toggle
              label="Mix the order of answers"
              checked={form.randomizeOptions ?? true}
              onChange={set("randomizeOptions")}
            />
          </div>
        </>
      )}
      <div className="survey-switches">
        <Toggle
          label="Skip returning customers"
          checked={form.skipReturningCustomers ?? true}
          onChange={set("skipReturningCustomers")}
        />
      </div>
      <div className="incentive-fields">
        <Text
          label="Thank-you code (optional)"
          value={form.couponCode}
          onChange={set("couponCode")}
        />
        {
          <Text
            label="Code label"
            placeholder="10% off your next order"
            value={form.incentiveLabel ?? ""}
            onChange={set("incentiveLabel")}
          />
        }
      </div>
    </>
  );
}

function EditorForm({
  editKey,
  source,
  workspace,
  sample,
  shopDomain,
}: {
  editKey: string | undefined;
  source: Source;
  workspace: Workspace;
  sample: boolean;
  shopDomain?: string | undefined;
}) {
  const { baseline, draft, update } = workspace;
  const takenKeys = [
    ...surveysOf(baseline.profile).map((survey) => str(survey["key"])),
    ...stagedDomainEdits(draft, "surveys").map(({ key }) => key),
  ];
  const formId = useId();
  const [session, setSession] = useState(() => startSession(source, takenKeys));
  const [extras, setExtras] = useState<HTMLDivElement | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const { form, initial } = session;
  const creating = editKey === undefined;
  const dirty = !sameJson(form, initial);
  useUnsavedEdits(dirty && !target);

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
    <>
      <PageHeader
        editorDirty={dirty}
        title={creating ? "New survey" : session.initial.prompt || "Edit survey"}
        sample={sample}
        shopDomain={shopDomain}
        back={{ label: "Surveys", href: "/surveys" }}
      >
        {creating ? (
          <WorkspaceLink href={"/surveys"} className="btn-secondary">
            Cancel
          </WorkspaceLink>
        ) : (
          <Button
            variant="secondary"
            disabled={!dirty}
            onClick={() => setSession(startSession(session.source, takenKeys))}
          >
            Discard
          </Button>
        )}
        <Button
          type="submit"
          form={formId}
          variant="primary"
          disabled={problem !== null || (!creating && !dirty)}
        >
          Save draft
        </Button>
      </PageHeader>
      <div className="promo-editor focused-form">
        {target && <Navigate href={target} replace />}
        <section className="survey-settings" aria-label="Survey settings">
          <form
            id={formId}
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              stage();
            }}
          >
            <div className="panel">
              <SurveyFields form={form} set={set} />
            </div>
            {problem && (
              <p className="warning" role="alert">
                {problem}
              </p>
            )}
            <Disclosure
              summary="For developers"
              className="technical"
              open={creating || undefined}
              openOnError
            >
              {creating && <Text label="Survey ID" value={form.key} onChange={set("key")} />}
              <div className="editor-extras" ref={setExtras} />
              <SurveyAnswerKeys rows={form.optionRows ?? []} />
              {editKey && (
                <p>
                  Survey ID <code>{editKey}</code>
                </p>
              )}
              {advanced.length > 0 && (
                <p className="muted">Unchanged advanced settings: {advanced.join(", ")}.</p>
              )}
            </Disclosure>
          </form>
        </section>
        <EditorExtrasTarget.Provider value={extras}>
          <SurveyPreview entry={session.preview} />
        </EditorExtrasTarget.Provider>
      </div>
    </>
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
  const { ready } = workspace;
  if (ready && source)
    return (
      <>
        <FocusModeSync active />
        <EditorForm
          editKey={editKey}
          source={source}
          workspace={workspace}
          sample={sample}
          shopDomain={shopDomain}
        />
      </>
    );
  return (
    <>
      <PageHeader
        title={ready ? "Surveys" : editKey === undefined ? "New survey" : "Edit survey"}
        sample={sample}
        shopDomain={shopDomain}
        back={{ label: "Surveys", href: "/surveys" }}
      />
      {!ready ? (
        <WorkspaceLoading title="Surveys" />
      ) : (
        <div className="warning" role="status">
          <span>This survey may have been removed or renamed.</span>
          <WorkspaceLink href="/surveys">View all surveys</WorkspaceLink>
          <Disclosure className="technical" summary="For developers">
            Survey ID: <code>{editKey}</code>
          </Disclosure>
        </div>
      )}
    </>
  );
}
