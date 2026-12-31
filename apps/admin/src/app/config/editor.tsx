"use client";
import { TriangleAlert, Upload } from "lucide-react";
import { PageHeader } from "../../page-header";
import { Badge, Disclosure, Button, Card, EmptyState } from "@archwayai/ui/ui";
import type { ProfileDiffPlan } from "@archwayai/convert-config";
import { Fragment, useEffect, useRef, useState } from "react";
import {
  allStagedEdits,
  applyStagedDraft,
  malformedLists,
  reconcileDraftWithBaseline,
  revertStagedDraft,
  useWorkspaceDraft,
  withoutPublished,
  type LoadedBaseline,
  useDraftStore,
  type UnresolvedEdit,
  type WorkspaceDraft,
} from "../draft-store";
import { GuidedBuilders, readDraft } from "./guided-builders";
import { isLocked, submitApply, submitPlan, type EditorState } from "./model";
import { PlanChanges } from "./plan-changes";
import type { Json } from "./promo-builder";
import { Sep } from "../../sep";
import { WorkspaceLink } from "../workspace";
import { countChanges, stagedChanges, StagedReview } from "../draft-bar";

export type EditorView = "review" | "source" | "transfer";

/** Without a loaded workspace there is no scope, so no draft can be read. */
const UNKNOWN_WORKSPACE: LoadedBaseline = {
  source: "live",
  version: 0,
  digest: "",
  profile: {},
  applyEnabled: false,
};

/** What loading staged changes did to the Source JSON, so Discard can undo exactly that. */
interface LoadedDraft {
  readonly before: string;
  readonly beforeProfile: Json;
  readonly after: string;
  readonly draft: WorkspaceDraft;
}

type Handoff = "offered" | "loaded" | "stuck" | "invalid" | "malformed" | "conflict";

import { domainNames, joinList, draftSource, confirmDiscard } from "../draft-summary";
import { useUnsavedEdits } from "../leave";
const describeUnresolved = ({ domain, key, matches, reason }: UnresolvedEdit) =>
  reason === "currency_dependency"
    ? `Source JSON changed amounts or currency on ${domainNames[domain].entry} ${key} after loading draft changes.`
    : matches
      ? `Source JSON has ${matches} entries for ${domainNames[domain].entry} ${key}.`
      : `Source JSON no longer has ${domainNames[domain].entry} ${key}.`;

function handoffWarning(
  handoff: Handoff,
  { kind, pages, lists }: ReturnType<typeof draftSource>,
  malformed: readonly string[],
  unresolved: readonly UnresolvedEdit[],
) {
  switch (handoff) {
    case "invalid":
      return "Source JSON has a syntax error. Fix or revert it, then load your draft changes. Your text was not changed.";
    case "malformed":
      return `Fix ${joinList(malformed)} in convert-profile.json (expected ${malformed.length > 1 ? "lists" : "a list"}) before loading draft changes.`;
    case "conflict":
      return `Source JSON has different values for the same settings. Review the conflict from ${pages}, or revert those settings here first. Your text was not changed.`;
    case "stuck":
      if (unresolved.length) {
        const currency = unresolved.some(({ reason }) => reason === "currency_dependency");
        const keys = unresolved.some(({ reason }) => reason === undefined);
        const id = unresolved.every(({ domain }) => domain === "rulesets") ? "ID" : "key";
        return [
          ...unresolved.map(describeUnresolved),
          ...(keys ? [`The discarded changes may still be there under another ${id}.`] : []),
          ...(currency ? ["Discarding now would put those amounts in the wrong currency."] : []),
          "Publish stays off until this is settled.",
          ...(keys ? [`Make each ${id} name exactly one entry.`] : []),
          ...(currency
            ? ["Set the currency back to what it was before load and check the amounts."]
            : []),
          "Then select Discard all again. You can also restore Source JSON to before load, which drops every edit made here since.",
        ].join(" ");
      }
      return `The discarded ${kind}changes are still in Source JSON because it could not be read. Publish stays off until they are removed. Fix the syntax and make ${joinList(lists)} ${lists.length > 1 ? "lists" : "a list"}, then select Discard all again.`;
    default:
      return null;
  }
}

export default function Editor({
  initialProfile,
  baselinePlan,
  currentVersion,
  currentDigest,
  applyEnabled,
  tenantId,
  workspace,
  initialView = "review",
  pageReview = false,
}: {
  initialProfile: string;
  baselinePlan: ProfileDiffPlan;
  currentVersion: number;
  currentDigest: string;
  applyEnabled: boolean;
  /** Pins plan and apply to the store this page loaded. Absent in preview. */
  tenantId?: string | undefined;
  /** The loaded workspace, which decides whose staged changes this page may offer. */
  workspace?: LoadedBaseline;
  initialView?: EditorView;
  pageReview?: boolean;
}) {
  const transfer = initialView === "transfer";
  const [saved, setSaved] = useState(initialProfile);
  const [rejectedPlan, setRejectedPlan] = useState<ProfileDiffPlan | null>(null);
  const [fileName, setFileName] = useState("");
  const [fileError, setFileError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const fileRead = useRef(0);
  const publishing = useRef(false);
  const [text, setText] = useState(initialProfile);
  const [sourceOpen, setSourceOpen] = useState(initialView === "source");
  const [tracked, setTracked] = useState({ version: currentVersion, digest: currentDigest });
  const [state, setState] = useState<EditorState>({
    status: "valid",
    plan: baselinePlan,
    reviewed: true,
  });
  const drafts = useWorkspaceDraft(workspace ?? UNKNOWN_WORKSPACE, false);
  const activeWorkspace = useDraftStore().workspace;
  const [handoff, setHandoff] = useState<Handoff>("offered");
  const [malformed, setMalformed] = useState<readonly string[]>([]);
  /** The loaded edits that the last Discard could not find in Source JSON. */
  const [unresolved, setUnresolved] = useState<readonly UnresolvedEdit[]>([]);
  const [loadedDraft, setLoadedDraft] = useState<LoadedDraft | null>(null);
  // After a stuck Discard only the loaded copy still says what has to come out.
  useUnsavedEdits(text !== saved && !(loadedDraft?.after === text && loadedDraft.before === saved));
  const source = draftSource(drafts.draft ?? loadedDraft?.draft ?? null);
  const warning = handoffWarning(handoff, source, malformed, unresolved);
  const staged = allStagedEdits(drafts.draft).length;
  useEffect(() => {
    if (state.status !== "checking") return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(
      async () => {
        try {
          JSON.parse(text);
        } catch {
          setState({ status: "error", message: "Enter valid JSON." });
          return;
        }
        try {
          const result = await submitPlan(text, signal, tenantId);
          if (signal.aborted) return;
          setState(
            result.ok
              ? { status: "valid", plan: result.plan, reviewed: state.mode === "plan" }
              : { status: "error", message: result.message },
          );
        } catch {
          if (!signal.aborted)
            setState({
              status: "error",
              message: "Validation unavailable. Select Validate to try again.",
            });
        }
      },
      state.mode === "live" ? 350 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [text, state, tenantId]);

  const plan = state.status === "valid" && state.reviewed ? state.plan : null;
  const locked = isLocked(state);
  const displayedPlan = plan ?? rejectedPlan;
  const retained =
    sourceOpen &&
    !transfer &&
    state.status === "error" &&
    !displayedPlan &&
    drafts.draft &&
    loadedDraft &&
    handoff === "loaded"
      ? loadedDraft
      : null;
  const retainedChanges = retained && stagedChanges(retained.draft);
  const changeCount = displayedPlan?.changes.length ?? retainedChanges?.length ?? 0;
  const publishBlocked = !applyEnabled || !plan?.hasChanges || locked || handoff === "stuck";
  async function apply() {
    if (publishBlocked || !plan || publishing.current) return;
    if (
      !window.confirm(
        `Publish ${countChanges(changeCount)}? These changes reach shoppers right away.`,
      )
    )
      return;
    publishing.current = true;
    setRejectedPlan(plan);
    setState({ status: "applying" });
    const outcome = await submitApply(text, tracked, tenantId);
    if (outcome.ok) {
      const profile = readDraft(text);
      setSaved(text);
      setRejectedPlan(null);
      setTracked(outcome.tracked);
      // The loaded changes are live now, so there is nothing left here to undo.
      setLoadedDraft(null);
      setHandoff("offered");
      if (profile)
        drafts.advance({ ...outcome.tracked, profile }, (draft) =>
          withoutPublished(draft, profile),
        );
    }
    setState({ status: outcome.ok ? "applied" : "error", message: outcome.message });
    publishing.current = false;
  }

  function downloadSettings() {
    const url = URL.createObjectURL(new Blob([saved], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "convert-profile.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  async function chooseFile(file: File | undefined) {
    if (!file) return;
    const revision = ++fileRead.current;
    setFileError("");
    if (file.size > 1_048_576) {
      setFileError("Choose a settings file of 1 MiB or smaller.");
      return;
    }
    try {
      const contents = await file.text();
      if (revision !== fileRead.current) return;
      setFileName(file.name);
      setSourceOpen(true);
      edit(contents, "live");
    } catch {
      if (revision === fileRead.current)
        setFileError("Could not read the settings file. Choose it again.");
    }
  }

  function edit(next: string, mode: "live" | "plan") {
    ++fileRead.current;
    setRejectedPlan(null);
    setText(next);
    setState({ status: "checking", mode });
  }

  function loadStaged() {
    const { draft } = drafts;
    const profile = readDraft(text);
    if (!draft) return;
    if (!profile) return setHandoff("invalid");
    const broken = malformedLists(profile, draft);
    setMalformed(broken);
    if (broken.length) return setHandoff("malformed");
    // The editor text stands in for the live profile, so edits made here count as changes too.
    const reconciled = reconcileDraftWithBaseline(draft, { ...tracked, profile });
    if (reconciled.status === "conflict") return setHandoff("conflict");
    const after = JSON.stringify(applyStagedDraft(profile, reconciled.draft), null, 2);
    setHandoff("loaded");
    setLoadedDraft({ before: text, beforeProfile: profile, after, draft: reconciled.draft });
    edit(after, "plan");
  }

  function finishDiscard(next: string) {
    edit(next, "plan");
    setLoadedDraft(null);
    setHandoff("offered");
  }

  /** Keeps the loaded copy, so Discard can be tried again. */
  function blockDiscard(missing: readonly UnresolvedEdit[]) {
    setUnresolved(missing);
    setHandoff("stuck");
    // Replaces any reviewed plan, so Apply cannot publish the discarded changes.
    setState({ status: "error", message: "Fix Source JSON, then review changes again." });
  }

  function discardStaged() {
    if (drafts.draft && !confirmDiscard(drafts.draft)) return;
    drafts.update(() => null);
    if (!loadedDraft) return setHandoff("offered");
    const { before, beforeProfile, after, draft } = loadedDraft;
    if (text === after) return finishDiscard(before);
    const profile = readDraft(text);
    if (!profile || malformedLists(profile, draft).length) return blockDiscard([]);
    const reverted = revertStagedDraft(profile, draft, beforeProfile);
    if (!reverted.ok) return blockDiscard(reverted.unresolved);
    finishDiscard(JSON.stringify(reverted.profile, null, 2));
  }

  function showSource(open: boolean) {
    setSourceOpen(open);
    if (transfer) return;
    const url = new URL(window.location.href);
    if ((url.searchParams.get("view") === "source") === open) return;
    if (open) url.searchParams.set("view", "source");
    else url.searchParams.delete("view");
    window.history.replaceState(null, "", url);
  }

  const sourceFields = (
    <>
      {!retained && (
        <label htmlFor="profile">
          Source settings <span className="muted">convert-profile.json</span>
        </label>
      )}
      <p className="muted">Never add passwords, API keys, or customer data.</p>
      <textarea
        autoComplete="off"
        id="profile"
        aria-invalid={state.status === "error"}
        aria-describedby={state.status === "error" ? "source-error" : undefined}
        rows={retained ? 4 : sourceOpen ? 8 : 19}
        spellCheck={false}
        wrap="off"
        readOnly={locked}
        value={text}
        onChange={(event) => edit(event.target.value, "live")}
      />
      {state.status === "error" && (
        <p id="source-error" className="field-error">
          {state.message}
        </p>
      )}
      {!transfer && (
        <div className="actions">
          {retained && (
            <>
              <Button
                variant="secondary"
                onClick={() => {
                  if (
                    window.confirm(
                      "Restore the source from before load? This removes all edits made here since loading. Your draft stays saved.",
                    )
                  )
                    finishDiscard(retained.before);
                }}
              >
                Restore before load
              </Button>
              <Button variant="secondary" disabled>
                Load draft changes
              </Button>
            </>
          )}
          <Button
            variant="secondary"
            disabled={locked}
            onClick={() => setState({ status: "checking", mode: "validate" })}
          >
            Validate
          </Button>
          {!retained && (
            <Button
              variant="secondary"
              disabled={locked}
              onClick={() => setState({ status: "checking", mode: "plan" })}
            >
              Review changes
            </Button>
          )}
        </div>
      )}
    </>
  );
  const sourceTools = (
    <Disclosure
      className={
        retained ? "source-correction" : transfer ? "file-source" : "source-tools publish-tools"
      }
      summary="For developers"
      open={sourceOpen || undefined}
      openOnError
    >
      {!transfer && (
        <div className="between">
          {retained ? (
            <label htmlFor="profile">Source settings</label>
          ) : (
            <h3>{sourceOpen ? "Source settings" : "Guided builders"}</h3>
          )}
          {!retained && (
            <Button
              variant="ghost"
              aria-expanded={sourceOpen}
              aria-controls="source-editor"
              onClick={() => showSource(!sourceOpen)}
            >
              {sourceOpen ? "Hide Source JSON" : "Source JSON"}
            </Button>
          )}
        </div>
      )}
      {!transfer && (
        <div hidden={sourceOpen} className="guided-tools">
          <GuidedBuilders
            profileText={text}
            locked={locked}
            onUpdateProfile={(next) => edit(next, "plan")}
          />
        </div>
      )}
      <div id="source-editor" hidden={!transfer && !sourceOpen}>
        {sourceFields}
      </div>
      {plan && (
        <p className="technical">
          Proposed SHA-256 <code className="digest">{plan.desiredDigest}</code>
        </p>
      )}
    </Disclosure>
  );
  if (
    pageReview &&
    !sourceOpen &&
    state.status === "valid" &&
    text === saved &&
    activeWorkspace &&
    drafts.ready &&
    drafts.draft &&
    staged > 0
  ) {
    return (
      <>
        <StagedReview
          surface="page"
          workspace={activeWorkspace}
          draft={drafts.draft}
          onDiscard={() => drafts.update(() => null)}
          onClose={() => {}}
          onPublished={(message, baseline) => {
            const next = JSON.stringify(baseline.profile, null, 2);
            setSaved(next);
            setText(next);
            setTracked(baseline);
            setState({ status: "applied", message });
          }}
        />
        <Fragment key="source-tools">{sourceTools}</Fragment>
      </>
    );
  }

  if (
    pageReview &&
    drafts.ready &&
    !staged &&
    !sourceOpen &&
    text === saved &&
    (state.status === "applied" || state.status === "valid")
  ) {
    return (
      <>
        <PageHeader
          title="Publish"
          sample={workspace?.source === "sample"}
          shopDomain={workspace?.shopDomain}
        />
        {state.status === "applied" && (
          <div className="panel publish-notice between" role="status">
            <span className="row">
              <TriangleAlert size={16} aria-hidden="true" />
              {state.message}
            </span>
            <WorkspaceLink className="btn-secondary" href="/config?view=activity">
              Activity
            </WorkspaceLink>
          </div>
        )}
        <EmptyState
          className="convert-list-empty"
          title="No changes to publish"
          description="Edits saved to your draft will appear here."
        >
          {state.status === "valid" && (
            <p className="muted">
              Version {tracked.version} is {workspace?.source === "sample" ? "in preview" : "live"}
            </p>
          )}
        </EmptyState>
        <Fragment key="source-tools">{sourceTools}</Fragment>
      </>
    );
  }

  const validFile = transfer && state.status === "valid" && !fileError;
  const reviewActions = (
    <div className="actions">
      {validFile && <Badge tone="ok">These settings are valid</Badge>}
      {/* The other Review changes button is in Source JSON, so a closed section still needs a way to review. */}
      {transfer && (
        <Button
          variant="secondary"
          disabled={locked}
          onClick={() => setState({ status: "checking", mode: "validate" })}
        >
          Validate
        </Button>
      )}
      {(transfer ||
        (!sourceOpen && !plan && (state.status === "valid" || state.status === "error"))) && (
        <Button
          variant={transfer ? "primary" : "secondary"}
          disabled={locked}
          onClick={() => setState({ status: "checking", mode: "plan" })}
        >
          Review changes
        </Button>
      )}
    </div>
  );

  return (
    <>
      <PageHeader
        title={transfer ? "Import and export" : "Publish"}
        sample={workspace?.source === "sample"}
        shopDomain={workspace?.shopDomain}
      >
        {(staged > 0 || handoff === "stuck") && (
          <Button variant="secondary" disabled={locked} onClick={discardStaged}>
            Discard all
          </Button>
        )}
        {(!transfer || changeCount > 0) && (
          <Button
            variant={transfer ? "secondary" : "primary"}
            disabled={publishBlocked}
            onClick={apply}
          >
            {changeCount ? `Publish ${countChanges(changeCount)}` : "Publish"}
          </Button>
        )}
      </PageHeader>
      {transfer ? (
        <>
          <Card className="panel settings-file">
            <div className="between">
              <div>
                <h2>Download settings</h2>
                <p className="muted">
                  Offer rules, blocks, experiments, promos, surveys and landing pages
                </p>
              </div>
              <Button variant="secondary" onClick={downloadSettings}>
                Download file
              </Button>
            </div>
            <div className="between">
              <div>
                <h2>Upload settings</h2>
                <p className="muted">Nothing changes until you review and publish</p>
              </div>
              <Button
                type="button"
                variant="secondary"
                disabled={locked}
                onClick={() => fileInput.current?.click()}
              >
                <Upload size={14} aria-hidden="true" /> Choose file
              </Button>
              <input
                hidden
                ref={fileInput}
                type="file"
                aria-label="Choose settings file"
                accept=".json,application/json"
                disabled={locked}
                onChange={(event) => {
                  void chooseFile(event.currentTarget.files?.[0]);
                  event.currentTarget.value = "";
                }}
              />
            </div>
            {fileName && <p>Settings file: {fileName}</p>}
            {fileError && (
              <p className="warning" role="alert">
                {fileError}
              </p>
            )}
          </Card>
        </>
      ) : retained ? (
        <p className="panel publish-notice row" role="alert">
          <TriangleAlert size={16} aria-hidden="true" />
          The settings source needs a correction. Your drafts are still staged.
        </p>
      ) : state.status === "error" && rejectedPlan ? (
        <p className="warning" role="alert">
          {state.message}
        </p>
      ) : (
        <p className="panel publish-notice">These changes reach shoppers when you publish.</p>
      )}
      {!retained && (staged > 0 || handoff === "stuck") && (
        <section className="panel staged-banner" aria-label="Draft changes">
          <p role="status">
            {handoff === "stuck"
              ? "Draft changes discarded, but not yet removed from Source JSON."
              : handoff === "loaded"
                ? "Draft changes loaded. Review the change plan before publishing."
                : `You have ${staged} draft ${staged === 1 ? "change" : "changes"} from ${source.pages}.`}
          </p>
          {warning && (
            <p className="warning" role="alert">
              {warning}
            </p>
          )}
          <div className="actions">
            {!loadedDraft && (
              <Button variant="secondary" disabled={locked} onClick={loadStaged}>
                Load draft changes
              </Button>
            )}
            {handoff === "stuck" && loadedDraft && (
              <Button
                variant="secondary"
                disabled={locked}
                onClick={() => finishDiscard(loadedDraft.before)}
              >
                Restore Source JSON to before load
              </Button>
            )}
          </div>
        </section>
      )}
      <section
        className={
          transfer
            ? "panel settings-file"
            : retained
              ? "panel source-plan retained-plan"
              : "panel source-plan"
        }
      >
        <div className="between">
          <h2>
            {changeCount ? countChanges(changeCount) : transfer ? "Settings file" : "Change plan"}
          </h2>
          {transfer ? (
            reviewActions
          ) : (
            <span className="muted">
              Version {tracked.version} is {workspace?.source === "sample" ? "in preview" : "live"}
            </span>
          )}
        </div>
        <p role="status">
          {state.status === "checking" && "Checking profile…"}
          {state.status === "valid" &&
            (!transfer || plan?.hasChanges) &&
            (state.reviewed
              ? plan?.hasChanges
                ? handoff === "stuck"
                  ? `Publish is off until the discarded ${source.kind}changes are removed. Select Discard all to finish.`
                  : "Review changes before publishing."
                : "Your store settings are up to date."
              : "These settings are valid. Select Review changes to see what will change.")}
          {state.status === "applied" && state.message}
          {state.status === "applying" && "Publishing changes…"}
        </p>
        {state.status === "error" && !retained && (transfer || !rejectedPlan) && (
          <p className="warning" role="alert">
            {state.message}
          </p>
        )}
        {retained && retainedChanges && (
          <PlanChanges
            compact
            changes={retainedChanges}
            baseline={retained.beforeProfile}
            draft={readDraft(retained.after)}
            sample={workspace?.source === "sample"}
          />
        )}
        {displayedPlan?.hasChanges && (
          <>
            <p>
              {displayedPlan.summary.added} added
              <Sep />
              {displayedPlan.summary.updated} updated
              <Sep />
              {displayedPlan.summary.removed} removed
            </p>
            <PlanChanges
              changes={displayedPlan.changes}
              baseline={workspace?.profile}
              sample={workspace?.source === "sample"}
              draft={readDraft(text)}
            />
          </>
        )}
        {plan?.hasChanges && (
          <p>
            <Badge tone="ok">All checks passed</Badge>
          </p>
        )}
        {state.status === "applied" && (
          <WorkspaceLink href="/config?view=activity">Activity</WorkspaceLink>
        )}
        {!applyEnabled && (
          <p>
            {workspace?.source === "live"
              ? "Publishing is turned off in this environment."
              : "Connect a live store to publish changes."}
          </p>
        )}
        {!transfer && reviewActions}
        {transfer && sourceTools}
      </section>
      {retained && warning && (
        <p className="warning" role="alert">
          {warning}
        </p>
      )}
      {retained && <Badge tone="idle">Draft plan kept</Badge>}
      {!transfer && <Fragment key="source-tools">{sourceTools}</Fragment>}
      {transfer && (
        <p className="muted settings-file">
          Keep passwords, keys and customer data out of the settings file.
        </p>
      )}
    </>
  );
}
