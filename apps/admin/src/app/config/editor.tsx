"use client";
import { Button } from "@archwayai/ui/ui";
import type { ProfileDiffPlan } from "@archwayai/convert-config";
import { useEffect, useState } from "react";
import {
  allStagedEdits,
  applyStagedDraft,
  malformedLists,
  reconcileDraftWithBaseline,
  revertStagedDraft,
  stagedDomains,
  useWorkspaceDraft,
  withoutPublished,
  type DraftDomain,
  type LoadedBaseline,
  type UnresolvedEdit,
  type WorkspaceDraft,
} from "../draft-store";
import { GuidedBuilders, readDraft } from "./guided-builders";
import { isLocked, submitApply, submitPlan, type EditorState } from "./model";
import { PlanChanges } from "./plan-changes";
import type { Json } from "./promo-builder";
import { Sep } from "../../sep";

export type EditorView = "review" | "source";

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

/** How the banner names the page, list and entries of each part of a draft. */
const domainNames = {
  promos: { page: "Promos", list: "promoPlacements", entry: "promo" },
  surveys: { page: "Surveys", list: "surveys", entry: "survey" },
  blocks: { page: "Blocks", list: "blocks", entry: "block" },
  landingPages: { page: "Landing pages", list: "landingPages", entry: "landing page" },
  rulesets: { page: "Rulesets", list: "rulesets", entry: "ruleset" },
  experiments: { page: "Overview", list: "experiments", entry: "experiment" },
} as const satisfies Record<DraftDomain, unknown>;

/** "A", "A and B" or "A, B and C". */
const joinList = (items: readonly string[]) =>
  items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? "");

function draftSource(draft: WorkspaceDraft | null) {
  const names = stagedDomains(draft).map((domain) => domainNames[domain]);
  return {
    kind: names.length === 1 ? `${names[0]!.entry} ` : "",
    pages: joinList(names.map(({ page }) => page)),
    lists: names.map(({ list }) => list),
  };
}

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
          "Apply stays off until this is settled.",
          ...(keys ? [`Make each ${id} name exactly one entry.`] : []),
          ...(currency
            ? ["Set the currency back to what it was before load and check the amounts."]
            : []),
          "Then select Discard again. You can also restore Source JSON to before load, which drops every edit made here since.",
        ].join(" ");
      }
      return `The discarded ${kind}changes are still in Source JSON because it could not be read. Apply stays off until they are removed. Fix the syntax and make ${joinList(lists)} ${lists.length > 1 ? "lists" : "a list"}, then select Discard again.`;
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
}) {
  const [text, setText] = useState(initialProfile);
  const [sourceOpen, setSourceOpen] = useState(initialView === "source");
  const [tracked, setTracked] = useState({ version: currentVersion, digest: currentDigest });
  const [state, setState] = useState<EditorState>({
    status: "valid",
    plan: baselinePlan,
    reviewed: true,
  });
  const drafts = useWorkspaceDraft(workspace ?? UNKNOWN_WORKSPACE, false);
  const [handoff, setHandoff] = useState<Handoff>("offered");
  const [malformed, setMalformed] = useState<readonly string[]>([]);
  /** The loaded edits that the last Discard could not find in Source JSON. */
  const [unresolved, setUnresolved] = useState<readonly UnresolvedEdit[]>([]);
  const [loadedDraft, setLoadedDraft] = useState<LoadedDraft | null>(null);
  // After a stuck Discard only the loaded copy still says what has to come out.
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
              message: "Validation unavailable. Select Validate to retry.",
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
  async function apply() {
    if (!applyEnabled || !plan?.hasChanges || handoff === "stuck") return;
    setState({ status: "applying" });
    const outcome = await submitApply(text, tracked, tenantId);
    if (outcome.ok) {
      const profile = readDraft(text);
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
  }

  function edit(next: string, mode: "live" | "plan") {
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
    const url = new URL(window.location.href);
    if ((url.searchParams.get("view") === "source") === open) return;
    if (open) url.searchParams.set("view", "source");
    else url.searchParams.delete("view");
    window.history.replaceState(null, "", url);
  }

  return (
    <>
      {(staged > 0 || handoff === "stuck") && (
        <section className="panel staged-banner" aria-label="Draft changes">
          <p role="status">
            {handoff === "stuck"
              ? "Draft changes discarded, but not yet removed from Source JSON."
              : handoff === "loaded"
                ? "Draft changes loaded. Review the change plan before applying."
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
            <Button variant="secondary" disabled={locked} onClick={discardStaged}>
              Discard
            </Button>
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
      <section className="panel">
        <div className="between">
          <h2>Change plan</h2>
          <span className="muted">Version {tracked.version}</span>
        </div>
        <p role="status">
          {state.status === "checking" && "Checking profile…"}
          {state.status === "valid" &&
            (state.reviewed
              ? plan?.hasChanges
                ? handoff === "stuck"
                  ? `Apply is off until the discarded ${source.kind}changes are removed. Select Discard to finish.`
                  : "Review changes before applying."
                : "Your store settings are up to date."
              : "These settings are valid. Select Review changes to see what will change.")}
          {(state.status === "error" || state.status === "applied") && state.message}
          {state.status === "applying" && "Applying changes…"}
        </p>
        {plan?.hasChanges && (
          <>
            <p>
              {plan.summary.added} added
              <Sep />
              {plan.summary.updated} updated
              <Sep />
              {plan.summary.removed} removed
            </p>
            <PlanChanges changes={plan.changes} draft={readDraft(text)} />
          </>
        )}
        {!applyEnabled && (
          <p>
            {workspace?.source === "live"
              ? "Publishing is turned off in this environment."
              : "Connect a live store to publish changes."}
          </p>
        )}
        <div className="actions">
          <Button
            variant="primary"
            disabled={!applyEnabled || !plan?.hasChanges || locked || handoff === "stuck"}
            onClick={apply}
          >
            Apply
          </Button>
          {/* The other Review changes button is in Source JSON, so a closed section still needs a way to review. */}
          {!sourceOpen && !plan && (state.status === "valid" || state.status === "error") && (
            <Button
              variant="secondary"
              onClick={() => setState({ status: "checking", mode: "plan" })}
            >
              Review changes
            </Button>
          )}
        </div>
        {plan && (
          <details className="technical">
            <summary>Technical details</summary>
            <h3>Proposed SHA-256</h3>
            <code className="digest">{plan.desiredDigest}</code>
          </details>
        )}
      </section>
      <GuidedBuilders
        profileText={text}
        locked={locked}
        onUpdateProfile={(next) => edit(next, "plan")}
      />
      <section className="panel">
        <h2>
          <label htmlFor="profile">convert-profile.json</label>
        </h2>
        <details open={sourceOpen} onToggle={(event) => showSource(event.currentTarget.open)}>
          <summary className="btn-secondary">
            {sourceOpen ? "Hide Source JSON" : "Source JSON"}
          </summary>
          <textarea
            id="profile"
            rows={19}
            spellCheck={false}
            wrap="off"
            readOnly={locked}
            value={text}
            onChange={(event) => edit(event.target.value, "live")}
          />
          <div className="actions">
            <Button
              variant="secondary"
              disabled={locked}
              onClick={() => setState({ status: "checking", mode: "validate" })}
            >
              Validate
            </Button>
            <Button
              variant="primary"
              disabled={locked}
              onClick={() => setState({ status: "checking", mode: "plan" })}
            >
              Review changes
            </Button>
          </div>
        </details>
      </section>
    </>
  );
}
