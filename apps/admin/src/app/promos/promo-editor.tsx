"use client";
import { Badge, Button } from "@archwayai/ui/ui";
import { ArrowLeft } from "lucide-react";
import { useState } from "react";
import { PageHeader } from "../../page-header";
import { Choice, placementKinds, PromoFields, Text, Toggle } from "../config/form-fields";
import {
  advancedSettings,
  buildPromoEntry,
  objects,
  promoDefaults,
  promoFormFromEntry,
  uniqueKey,
  type Json,
  type PromoForm,
} from "../config/promo-builder";
import {
  createEdit,
  findPromo,
  promosOf,
  sameJson,
  stagedEdit,
  stagedEdits,
  stageEdit,
  type useWorkspaceDraft,
} from "../draft-store";
import { FocusModeSync, WorkspaceLink } from "../workspace";
import { PromoPreview } from "./promo-preview";
import { editHref, Navigate } from "./navigate";

type Workspace = ReturnType<typeof useWorkspaceDraft>;

/** What the form edits, fixed when editing starts so a refresh cannot swap it mid-edit. */
interface Source {
  /** The staged or saved promo the form was filled from. Undefined for a new promo. */
  readonly current: Json | undefined;
  /** The published promo the edit is compared with, or null when there is none. */
  readonly base: Json | null;
  readonly version: number;
  readonly digest: string;
}

interface Session {
  readonly source: Source;
  readonly initial: PromoForm;
  readonly form: PromoForm;
  /** The last placement the form could build, so the preview survives a half-typed value. */
  readonly preview: Json;
}

function sourceFor({ baseline, draft }: Workspace, key: string | undefined): Source | null {
  const { version, digest, profile } = baseline;
  if (key === undefined) return { current: undefined, base: null, version, digest };
  const staged = stagedEdit(draft, key);
  const live = findPromo(profile, key);
  if (staged) return { current: staged.entry, base: staged.baseEntry, version, digest };
  return live ? { current: live, base: live, version, digest } : null;
}

function startSession(source: Source, takenKeys: readonly string[]): Session {
  const initial = source.current
    ? promoFormFromEntry(source.current)
    : { ...promoDefaults, key: uniqueKey(promoDefaults.key, takenKeys) };
  const built = buildPromoEntry(source.current, initial);
  return {
    source,
    initial,
    form: initial,
    preview: source.current ?? (built.ok ? built.entry : {}),
  };
}

function BackLink() {
  return (
    <WorkspaceLink className="back-link" href="/promos">
      <ArrowLeft size={17} aria-hidden="true" />
      Promos
    </WorkspaceLink>
  );
}

function EditorForm({
  editKey,
  source,
  workspace,
  now,
}: {
  editKey: string | undefined;
  source: Source;
  workspace: Workspace;
  now: number;
}) {
  const { baseline, draft, update } = workspace;
  const takenKeys = [
    ...promosOf(baseline.profile).map((promo) => String(promo["key"])),
    ...stagedEdits(draft).map(({ key }) => key),
  ];
  const [session, setSession] = useState(() => startSession(source, takenKeys));
  const [target, setTarget] = useState<string | null>(null);
  const { form, initial } = session;
  const creating = editKey === undefined;
  const dirty = !sameJson(form, initial);

  // Follow a staged, published or refreshed promo, but never replace what someone is typing.
  if (
    !creating &&
    !dirty &&
    !(
      sameJson(source.current, session.source.current) && sameJson(source.base, session.source.base)
    )
  )
    setSession(startSession(source, takenKeys));

  const built = buildPromoEntry(session.source.current, form);
  const problem =
    creating && !target && takenKeys.includes(form.key)
      ? `Key ${form.key} already exists. Choose another key.`
      : built.ok
        ? null
        : built.message;

  const set =
    <K extends keyof PromoForm>(field: K) =>
    (value: PromoForm[K]) =>
      setSession((current) => {
        const next: PromoForm = {
          ...current.form,
          [field]: value,
          ...((field === "leadCapture" || field === "email" || field === "sms") && !value
            ? { twoStepCapture: false }
            : {}),
        };
        const result = buildPromoEntry(current.source.current, next);
        return { ...current, form: next, preview: result.ok ? result.entry : current.preview };
      });

  function stage() {
    if (!built.ok || problem) return;
    const { base } = session.source;
    // An edit started on an older copy of this promo keeps that version, so publishing rechecks it.
    const { version, digest } = sameJson(base, source.base) ? source : session.source;
    const edit = createEdit(built.entry, base);
    update((current) => stageEdit(current, { version, digest }, edit));
    if (creating) setTarget(editHref(form.key));
    else setSession(startSession({ ...session.source, current: built.entry }, takenKeys));
  }

  const advanced = session.source.current ? advancedSettings(session.source.current) : [];
  const [trigger] = objects(session.source.current?.["triggers"]);
  return (
    <div className="promo-editor">
      {target && <Navigate href={target} replace />}
      <section className="panel" aria-label="Promo settings">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            stage();
          }}
        >
          <div className="row">
            {creating && (
              <>
                <Choice
                  label="Placement"
                  value={form.kind}
                  options={placementKinds}
                  onChange={set("kind")}
                />
                <Text label="Placement key" value={form.key} onChange={set("key")} />
              </>
            )}
            <Toggle label="Enabled" checked={form.enabled ?? true} onChange={set("enabled")} />
          </div>
          <PromoFields form={form} set={set} cartTrigger={trigger?.["type"] === "cart_value"} />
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
              : creating || !stagedEdit(draft, form.key)
                ? "Save your changes to a draft, then review and publish."
                : "Saved to your draft. Review and publish when ready."}
          </p>
        </form>
      </section>
      <PromoPreview entry={session.preview} now={now} />
    </div>
  );
}

/** The focused editor for one promo. A missing `editKey` starts a new one. */
export function PromoEditor({
  editKey,
  workspace,
  sample,
  shopDomain,
  now,
}: {
  editKey: string | undefined;
  workspace: Workspace;
  sample: boolean;
  shopDomain?: string | undefined;
  now: number;
}) {
  const source = sourceFor(workspace, editKey);
  const staged = editKey !== undefined && stagedEdit(workspace.draft, editKey) !== undefined;
  // Staged edits and the browser's time zone are only known in the browser.
  const { ready } = workspace;
  return (
    <>
      <FocusModeSync active />
      <BackLink />
      <PageHeader
        title={editKey === undefined ? "New promo" : "Edit promo"}
        sample={sample}
        shopDomain={shopDomain}
      >
        {staged && <Badge tone="warn">Draft changes</Badge>}
        {editKey !== undefined && <code>{editKey}</code>}
      </PageHeader>
      {!ready ? (
        <p role="status">Loading editor...</p>
      ) : source ? (
        <EditorForm editKey={editKey} source={source} workspace={workspace} now={now} />
      ) : (
        <div className="warning" role="status">
          <span>
            No promo uses the key <code>{editKey}</code>. It may have been removed or renamed.
          </span>
          <WorkspaceLink href="/promos">View all promos</WorkspaceLink>
        </div>
      )}
    </>
  );
}
