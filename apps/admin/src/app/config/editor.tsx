"use client";
import { Button } from "@archwayai/ui/ui";
import type { ProfileDiffPlan } from "@archwayai/convert-config";
import { useEffect, useState } from "react";
import {
  applyStagedPromos,
  reconcileDraftWithBaseline,
  revertStagedPromos,
  stagedEdits,
  useWorkspaceDraft,
  withoutPublished,
  type LoadedBaseline,
  type PromoDraft,
} from "../draft-store";
import { GuidedBuilders, readDraft } from "./guided-builders";
import { isLocked, submitApply, submitPlan, type EditorState } from "./model";
import { PlanChanges } from "./plan-changes";
import { hasPromoList, type Json } from "./promo-builder";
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

/** What loading staged promos did to the Source JSON, so Discard can undo exactly that. */
interface LoadedPromos {
  readonly before: string;
  readonly beforeProfile: Json;
  readonly after: string;
  readonly draft: PromoDraft;
}

type Handoff = "offered" | "loaded" | "stuck" | "invalid" | "malformed" | "conflict";
const handoffWarnings: Partial<Record<Handoff, string>> = {
  invalid:
    "Source JSON has a syntax error. Fix or revert it, then load your staged changes. Your text was not changed.",
  malformed:
    "Fix promoPlacements in convert-profile.json (expected a list) before loading staged changes.",
  conflict:
    "Source JSON has different values for the same settings. Review the conflict from Promos, or revert those settings here first. Your text was not changed.",
  stuck:
    "The discarded promo changes are still in Source JSON because it could not be read. Apply stays off until they are removed. Fix the syntax and make promoPlacements a list, then select Discard again.",
};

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
  /** The loaded workspace, which decides whose staged promo changes this page may offer. */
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
  const [loadedPromos, setLoadedPromos] = useState<LoadedPromos | null>(null);
  const handoffWarning = handoffWarnings[handoff];
  const staged = stagedEdits(drafts.draft).length;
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
      // The loaded promos are live now, so there is nothing left here to undo.
      setLoadedPromos(null);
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
    if (!hasPromoList(profile)) return setHandoff("malformed");
    // The editor text stands in for the live profile, so edits made here count as changes too.
    const reconciled = reconcileDraftWithBaseline(draft, { ...tracked, profile });
    if (reconciled.status === "conflict") return setHandoff("conflict");
    const after = JSON.stringify(applyStagedPromos(profile, reconciled.draft), null, 2);
    setHandoff("loaded");
    setLoadedPromos({ before: text, beforeProfile: profile, after, draft: reconciled.draft });
    edit(after, "plan");
  }

  function discardStaged() {
    drafts.update(() => null);
    if (loadedPromos) {
      const { before, beforeProfile, after, draft } = loadedPromos;
      const profile = readDraft(text);
      if (!profile || !hasPromoList(profile)) {
        setHandoff("stuck");
        // Replaces any reviewed plan, so Apply cannot publish the discarded changes.
        setState({ status: "error", message: "Fix Source JSON, then review changes again." });
        return;
      }
      const reverted = () =>
        JSON.stringify(revertStagedPromos(profile, draft, beforeProfile), null, 2);
      edit(text === after ? before : reverted(), "plan");
    }
    setLoadedPromos(null);
    setHandoff("offered");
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
        <section className="panel staged-banner" aria-label="Staged promo changes">
          <p role="status">
            {handoff === "stuck"
              ? "Staged promo changes discarded, but not yet removed from Source JSON."
              : handoff === "loaded"
                ? "Staged promo changes loaded. Review the change plan before applying."
                : `You have ${staged} staged promo ${staged === 1 ? "change" : "changes"} from Promos.`}
          </p>
          {handoffWarning && (
            <p className="warning" role="alert">
              {handoffWarning}
            </p>
          )}
          <div className="actions">
            {!loadedPromos && (
              <Button variant="secondary" disabled={locked} onClick={loadStaged}>
                Load staged changes
              </Button>
            )}
            <Button variant="secondary" disabled={locked} onClick={discardStaged}>
              Discard
            </Button>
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
                  ? "Apply is off until the discarded promo changes are removed. Select Discard to finish."
                  : "Review changes before applying."
                : "Valid profile. No changes."
              : "Valid profile. Run a dry-run plan to review changes.")}
          {(state.status === "error" || state.status === "applied") && state.message}
          {state.status === "applying" && "Applying changes…"}
        </p>
        {plan && (
          <>
            <p>
              {plan.summary.added} added
              <Sep />
              {plan.summary.updated} updated
              <Sep />
              {plan.summary.removed} removed
            </p>
            <PlanChanges changes={plan.changes} draft={plan.hasChanges ? readDraft(text) : null} />
          </>
        )}
        {!applyEnabled && (
          <p>Apply is unavailable in preview. Connect the configuration API to enable writes.</p>
        )}
        <div className="actions">
          <Button
            variant="primary"
            disabled={!applyEnabled || !plan?.hasChanges || locked || handoff === "stuck"}
            onClick={apply}
          >
            Apply
          </Button>
          {/* Dry-run plan lives in Source JSON, so a closed section still needs a way to review. */}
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
          <details>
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
              Dry-run plan
            </Button>
          </div>
        </details>
      </section>
    </>
  );
}
