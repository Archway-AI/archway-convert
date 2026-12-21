"use client";
import { Button } from "@archwayai/ui/ui";
import type { ProfileDiffPlan } from "@archwayai/convert-config";
import { useEffect, useState } from "react";
import {
  applyStagedPromos,
  reconcileDraftWithBaseline,
  stagedEdits,
  useWorkspaceDraft,
  withoutPublished,
  type LoadedBaseline,
} from "../draft-store";
import { GuidedBuilders, readDraft } from "./guided-builders";
import { isLocked, submitApply, submitPlan, type EditorState } from "./model";
import { PlanChanges } from "./plan-changes";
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

export default function Editor({
  initialProfile,
  baselinePlan,
  currentVersion,
  currentDigest,
  applyEnabled,
  workspace,
  initialView = "review",
}: {
  initialProfile: string;
  baselinePlan: ProfileDiffPlan;
  currentVersion: number;
  currentDigest: string;
  applyEnabled: boolean;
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
  const [handoff, setHandoff] = useState<"offered" | "loaded" | "invalid" | "conflict">("offered");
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
          const result = await submitPlan(text, signal);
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
  }, [text, state]);

  const plan = state.status === "valid" && state.reviewed ? state.plan : null;
  const locked = isLocked(state);
  async function apply() {
    if (!applyEnabled || !plan?.hasChanges) return;
    setState({ status: "applying" });
    const outcome = await submitApply(text, tracked);
    if (outcome.ok) {
      const profile = readDraft(text);
      setTracked(outcome.tracked);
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
    // The editor text stands in for the live profile, so edits made here count as changes too.
    const reconciled = reconcileDraftWithBaseline(draft, { ...tracked, profile });
    if (reconciled.status === "conflict") return setHandoff("conflict");
    setHandoff("loaded");
    edit(JSON.stringify(applyStagedPromos(profile, reconciled.draft), null, 2), "plan");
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
      {staged > 0 && (
        <section className="panel staged-banner" aria-label="Staged promo changes">
          <p role="status">
            {handoff === "loaded"
              ? "Staged promo changes loaded. Review the change plan before applying."
              : `You have ${staged} staged promo ${staged === 1 ? "change" : "changes"} from Promos.`}
          </p>
          {handoff === "invalid" && (
            <p className="warning" role="alert">
              Source JSON has a syntax error. Fix or revert it, then load your staged changes. Your
              text was not changed.
            </p>
          )}
          {handoff === "conflict" && (
            <p className="warning" role="alert">
              Source JSON has different values for the same settings. Review the conflict from
              Promos, or revert those settings here first. Your text was not changed.
            </p>
          )}
          <div className="actions">
            {handoff !== "loaded" && (
              <Button variant="secondary" disabled={locked} onClick={loadStaged}>
                Load staged changes
              </Button>
            )}
            <Button
              variant="secondary"
              disabled={locked}
              onClick={() => {
                setHandoff("offered");
                drafts.update(() => null);
              }}
            >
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
                ? "Review changes before applying."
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
            disabled={!applyEnabled || !plan?.hasChanges || locked}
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
