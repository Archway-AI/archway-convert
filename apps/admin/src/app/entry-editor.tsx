"use client";
import { Badge, Button } from "@archwayai/ui/ui";
import { ArrowLeft } from "lucide-react";
import { useState, type ReactNode } from "react";
import { PageHeader } from "../page-header";
import type { SetField } from "./config/form-fields";
import type { BlockPatch } from "./config/experiment-builder";
import { objects, str, type Failure, type Json } from "./config/promo-builder";
import {
  applyStagedDraft,
  createDomainEdit,
  entryIdOf,
  findDomainEntry,
  sameJson,
  stageBlockBinding,
  stagedDomainEdit,
  stagedDomainEdits,
  stageDomainEdit,
  type useWorkspaceDraft,
  type WorkspaceDraft,
} from "./draft-store";
import { Navigate } from "./promos/navigate";
import { FocusModeSync, WorkspaceLink } from "./workspace";

export type Workspace = ReturnType<typeof useWorkspaceDraft>;

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** An entry that is ready to save, with the block that has to be saved together with it. */
type BuiltDraft =
  { readonly ok: true; readonly entry: Json; readonly blockPatch?: BlockPatch } | Failure;

/** What sets one kind of entry apart. Everything else about focused editing is the same. */
export interface EntryKind<F extends { readonly key: string }> {
  readonly domain: "blocks" | "landingPages" | "rulesets" | "experiments";
  /** Lowercase, such as "landing page". */
  readonly noun: string;
  /** What names an entry, such as "ID". Defaults to "key". */
  readonly idLabel?: string;
  readonly listLabel: string;
  readonly listHref: string;
  /** The link back from an entry that does not exist. Defaults to "View all" and the list. */
  readonly backLabel?: string;
  readonly editHref: (key: string) => string;
  readonly entriesOf: (profile: Json) => readonly Json[];
  /** `base` is the published entry, or null when there is none. `profile` includes the draft. */
  readonly build: (
    existing: Json | undefined,
    form: F,
    base: Json | null,
    profile: Json,
  ) => BuiltDraft;
  /** Drafted links that saving this form gives up. Applied before it is built and staged. */
  readonly release?: (
    draft: WorkspaceDraft | null,
    existing: Json | undefined,
    form: F,
    profile: Json,
  ) => WorkspaceDraft | null;
  /** Builds what the preview shows, when it can show more than what is ready to save. */
  readonly buildPreview?: EntryKind<F>["build"];
  readonly fromEntry: (entry: Json) => F;
  readonly advanced: (entry: Json) => readonly string[];
  /** The form a new entry starts from, given the entries that exist. */
  readonly blank: (entries: readonly Json[]) => F;
  /** A clash with another entry that `build` cannot know about. */
  readonly clash?: (form: F, others: readonly Json[]) => string | null;
}

export interface FieldsProps<F> {
  readonly form: F;
  readonly set: SetField<F>;
  readonly change: (values: Partial<F>) => void;
  readonly creating: boolean;
  /** The entry the form was filled from. Undefined for a new one. */
  readonly current: Json | undefined;
  /** The saved profile with every staged edit, for choosing other entries. */
  readonly profile: Json;
}

interface EntryEditorProps<F extends { readonly key: string }> {
  readonly kind: EntryKind<F>;
  readonly editKey: string | undefined;
  readonly workspace: Workspace;
  readonly sample: boolean;
  readonly shopDomain?: string | undefined;
  readonly renderFields: (props: FieldsProps<F>) => ReactNode;
  readonly renderPreview: (entry: Json, form: F, profile: Json) => ReactNode;
  /** Replaces the form of an entry that can no longer be edited. */
  readonly renderLocked?: (entry: Json) => ReactNode;
}

/** What the form edits, fixed when editing starts so a refresh cannot swap it mid-edit. */
interface Source {
  /** The staged or saved entry the form was filled from. Undefined for a new one. */
  readonly current: Json | undefined;
  /** The published entry the edit is compared with, or null when there is none. */
  readonly base: Json | null;
  readonly version: number;
  readonly digest: string;
}

interface Session<F> {
  readonly source: Source;
  readonly initial: F;
  readonly form: F;
  /** The last entry the form could build, so the preview survives a half-typed value. */
  readonly preview: Json;
}

function sourceFor(
  { baseline, draft }: Workspace,
  domain: EntryKind<never>["domain"],
  key: string | undefined,
): Source | null {
  const { version, digest, profile } = baseline;
  if (key === undefined) return { current: undefined, base: null, version, digest };
  const staged = stagedDomainEdit(draft, domain, key);
  if (staged) return { current: staged.entry, base: staged.baseEntry, version, digest };
  const live = findDomainEntry(profile, domain, key);
  return live ? { current: live, base: live, version, digest } : null;
}

function EditorForm<F extends { readonly key: string }>({
  kind,
  editKey,
  source,
  workspace,
  renderFields,
  renderPreview,
}: Omit<EntryEditorProps<F>, "sample" | "shopDomain" | "renderLocked"> & { source: Source }) {
  const { domain, noun, idLabel = "key", release = (current) => current } = kind;
  const { baseline, draft, update } = workspace;
  const profile = applyStagedDraft(baseline.profile, draft);
  const buildIn =
    (build: EntryKind<F>["build"]) => (existing: Json | undefined, form: F, base: Json | null) => {
      const released = release(draft, existing, form, profile);
      return build(
        existing,
        form,
        base,
        released === draft ? profile : applyStagedDraft(baseline.profile, released),
      );
    };
  const build = buildIn(kind.build);
  const buildPreview = buildIn(kind.buildPreview ?? kind.build);
  const takenKeys = [
    ...kind.entriesOf(baseline.profile).map((entry) => entryIdOf(domain, entry)),
    ...stagedDomainEdits(draft, domain).map(({ key }) => key),
  ];

  function start(from: Source): Session<F> {
    const initial = from.current
      ? kind.fromEntry(from.current)
      : kind.blank([...kind.entriesOf(baseline.profile), ...kind.entriesOf(profile)]);
    const built = buildPreview(from.current, initial, from.base);
    return {
      source: from,
      initial,
      form: initial,
      preview: from.current ?? (built.ok ? built.entry : {}),
    };
  }
  const [session, setSession] = useState(() => start(source));
  const [target, setTarget] = useState<string | null>(null);
  const { form, initial } = session;
  const creating = editKey === undefined;
  const dirty = !sameJson(form, initial);

  // Follow a staged, published or refreshed entry, but never replace what someone is typing.
  if (
    !creating &&
    !dirty &&
    !(
      sameJson(source.current, session.source.current) && sameJson(source.base, session.source.base)
    )
  )
    setSession(start(source));

  const built = build(session.source.current, form, session.source.base);
  const others = kind.entriesOf(profile).filter((entry) => entryIdOf(domain, entry) !== form.key);
  const problem =
    creating && !target && takenKeys.includes(form.key)
      ? `${capitalize(idLabel)} ${form.key} already exists. Choose another ${idLabel}.`
      : built.ok
        ? (kind.clash?.(form, others) ?? null)
        : built.message;

  const change = (values: Partial<F>) =>
    setSession((current) => {
      const next = { ...current.form, ...values };
      const result = buildPreview(current.source.current, next, current.source.base);
      return { ...current, form: next, preview: result.ok ? result.entry : current.preview };
    });
  const set: SetField<F> = (field) => (value) =>
    change({ [field]: value } as unknown as Partial<F>);

  function stage() {
    if (!built.ok || problem) return;
    const { base } = session.source;
    // An edit started on an older copy of this entry keeps that version, so publishing rechecks it.
    const { version, digest } = sameJson(base, source.base) ? source : session.source;
    const edit = createDomainEdit(domain, built.entry, base);
    const { blockPatch } = built;
    const existing = session.source.current;
    // One update, so an experiment is never staged without the block it needs.
    update((current) => {
      const next = stageDomainEdit(
        release(current, existing, form, profile),
        domain,
        { version, digest, profile: baseline.profile },
        edit,
      );
      return blockPatch ? stageBlockBinding(next, baseline, blockPatch.key, form.key) : next;
    });
    if (creating) setTarget(kind.editHref(form.key));
    else setSession(start({ ...session.source, current: built.entry }));
  }

  const { current } = session.source;
  // A setting that this edit removes is not unchanged.
  const advanced = current ? kind.advanced(built.ok ? built.entry : current) : [];
  return (
    <div className="promo-editor">
      {target && <Navigate href={target} replace />}
      <section className="panel" aria-label={`${capitalize(noun)} settings`}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            stage();
          }}
        >
          {renderFields({ form, set, change, creating, current, profile })}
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
              onClick={() => setSession(start(session.source))}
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
              : creating || !stagedDomainEdit(draft, domain, form.key)
                ? "Save your changes to a draft, then review and publish."
                : "Saved to your draft. Review and publish when ready."}
          </p>
        </form>
      </section>
      {renderPreview(session.preview, form, profile)}
    </div>
  );
}

/** The focused editor for one entry. A missing `editKey` starts a new one. */
export function EntryEditor<F extends { readonly key: string }>({
  sample,
  shopDomain,
  renderLocked,
  ...props
}: EntryEditorProps<F>) {
  const { kind, editKey, workspace } = props;
  const source = sourceFor(workspace, kind.domain, editKey);
  const staged =
    editKey !== undefined && stagedDomainEdit(workspace.draft, kind.domain, editKey) !== undefined;
  // Staged edits are only known in the browser.
  const { ready } = workspace;
  // What is published decides first, because a stale draft can still look editable.
  const locked =
    source &&
    [findDomainEntry(workspace.baseline.profile, kind.domain, editKey ?? ""), source.current]
      .map((entry) => entry && renderLocked?.(entry))
      .find(Boolean);
  return (
    <>
      <FocusModeSync active />
      <WorkspaceLink className="back-link" href={kind.listHref}>
        <ArrowLeft size={17} aria-hidden="true" />
        {kind.listLabel}
      </WorkspaceLink>
      <PageHeader
        title={`${editKey === undefined ? "New" : "Edit"} ${kind.noun}`}
        sample={sample}
        shopDomain={shopDomain}
      >
        {staged && <Badge tone="warn">Draft changes</Badge>}
        {editKey !== undefined && <code>{editKey}</code>}
      </PageHeader>
      {!ready ? (
        <p role="status">Loading editor...</p>
      ) : locked ? (
        locked
      ) : source ? (
        <EditorForm {...props} source={source} />
      ) : (
        <div className="warning" role="status">
          <span>
            No {kind.noun} uses the {kind.idLabel ?? "key"} <code>{editKey}</code>. It may have been
            removed or renamed.
          </span>
          <WorkspaceLink href={kind.listHref}>
            {kind.backLabel ?? `View all ${kind.listLabel.toLowerCase()}`}
          </WorkspaceLink>
        </div>
      )}
    </>
  );
}

/** Edit, Duplicate and Remove draft for one entry in a list. */
export function EntryActions({
  entryKey,
  href,
  ready,
  staged,
  onDuplicate,
  onRemoveDraft,
  children,
}: {
  entryKey: string;
  /** Left out for an entry that can no longer be edited. */
  href: string | undefined;
  ready: boolean;
  staged: boolean;
  onDuplicate: () => void;
  onRemoveDraft: () => void;
  /** More actions, shown after Edit. */
  children?: ReactNode;
}) {
  return (
    <div className="actions promo-actions">
      {href !== undefined && (
        <WorkspaceLink className="btn-secondary" href={href} aria-label={`Edit ${entryKey}`}>
          Edit
        </WorkspaceLink>
      )}
      {children}
      <Button
        variant="secondary"
        aria-label={`Duplicate ${entryKey}`}
        disabled={!ready}
        onClick={onDuplicate}
      >
        Duplicate
      </Button>
      {staged && (
        <Button
          variant="secondary"
          aria-label={`Remove draft of ${entryKey}`}
          onClick={onRemoveDraft}
        >
          Remove draft
        </Button>
      )}
    </div>
  );
}

/** Other entries to choose from, plus the saved one when it no longer exists. */
export function entryOptions(
  options: readonly (readonly [string, string])[],
  value: string,
  empty: string,
): readonly (readonly [string, string])[] {
  return [
    ["", empty],
    ...options,
    ...(value && !options.some(([key]) => key === value)
      ? [[value, `${value} (not found)`] as const]
      : []),
  ];
}

const named = (entries: readonly Json[], id: string, label: (entry: Json) => string) =>
  entries.map((entry) => [str(entry[id]), label(entry) || str(entry[id])] as const);

export const rulesetOptions = (profile: Json) =>
  named(objects(profile["rulesets"]), "id", (ruleset) => str(ruleset["name"]));
export const experimentOptions = (experiments: readonly Json[]) =>
  named(
    experiments,
    "key",
    ({ name, status }) => `${str(name)} (${typeof status === "string" ? status : "draft"})`,
  );

/** A list of numbered rows, each with its own fields and a way to remove it. */
export function RowList<T>({
  legend,
  note,
  noun,
  rows,
  blank,
  max,
  onChange,
  children,
}: {
  legend: string;
  note?: string;
  /** Lowercase, such as "tier". */
  noun: string;
  rows: readonly T[];
  blank: T;
  max?: number;
  onChange: (rows: readonly T[]) => void;
  children: (row: T, change: (values: Partial<T>) => void) => ReactNode;
}) {
  const title = capitalize(noun);
  return (
    <fieldset className="option-rows">
      <legend>{legend}</legend>
      {note && <p className="muted">{note}</p>}
      {rows.map((row, index) => (
        // Rows are controlled and have no permanent id until they are saved.
        <div className="row" key={index} role="group" aria-label={`${title} ${index + 1}`}>
          <strong>
            {title} {index + 1}
          </strong>
          {children(row, (values) => onChange(rows.with(index, { ...row, ...values })))}
          <Button
            variant="secondary"
            aria-label={`Remove ${noun} ${index + 1}`}
            onClick={() => onChange(rows.toSpliced(index, 1))}
          >
            Remove
          </Button>
        </div>
      ))}
      <Button
        variant="secondary"
        disabled={max !== undefined && rows.length >= max}
        onClick={() => onChange([...rows, blank])}
      >
        + Add {noun}
      </Button>
    </fieldset>
  );
}
