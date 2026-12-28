"use client";
import {
  Badge,
  RadioGroup,
  Card,
  Disclosure,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogFooter,
} from "@archwayai/ui/ui";
import { confirmDiscard, domainNames, draftSource } from "./draft-summary";
import { mayLeave } from "./leave";
import { createPortal } from "react-dom";
import type { ProfileChange, ProfileDiffPlan } from "@archwayai/convert-config";
import { RuleActionSchema, RuleSchema } from "@archwayai/convert-config/schema";
import type { Rule, RuleAction } from "@archwayai/convert-rules-engine/types";
import { Button } from "@archwayai/ui/ui";
import { usePathname, useRouter } from "next/navigation";
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { PageHeader } from "../page-header";
import { TriangleAlert, X } from "lucide-react";
import { Sep } from "../sep";
import { formatSlot } from "../slots";
import { blockSurfaceLabel, blockTypeLabel, rewardTypeLabel } from "./config/block-builder";
import { percentText } from "./config/experiment-builder";
import { fetchBaseline, publishProfile, submitPlan } from "./config/model";
import { fieldLabels, partLabels } from "./config/change-labels";
import { recordName, workspaceHref } from "./app-search";
import { display, entryCurrency, PlanChanges } from "./config/plan-changes";
import { isObject, objects, str, type Json } from "./config/promo-builder";
import { resolveRulesetCurrency, ruleCurrency } from "./config/ruleset-currency";
import { answerName, questionTypeLabel } from "./config/survey-builder";
import { blockEditHref, blockTitle, readBlock } from "./blocks/describe";
import {
  allStagedEdits,
  applyStagedDraft,
  conflictId,
  findBlock,
  findDomainEntry,
  findPromo,
  reconcileDraftWithBaseline,
  sameJson,
  stagedDomains,
  stagedDomainEdits,
  useDraftStore,
  WHOLE_ENTRY,
  withoutPublished,
  type Baseline,
  type ConflictChoice,
  type DraftDomain,
  type DraftWorkspace,
  type FieldConflict,
  type WorkspaceDraft,
} from "./draft-store";
import {
  versionName,
  experimentEditHref,
  locationLabel,
  statusLabel,
} from "./experiments/describe";
import { landingPageEditHref } from "./landing-pages/describe";
import { editHref as promoEditHref } from "./promos/navigate";
import { describeAction, describeRule, rulesetEditHref } from "./rulesets/describe";
import { editHref as surveyEditHref } from "./surveys/describe";
import { EmbeddedContext, isRouteActive, WorkspaceLink } from "./workspace";

export const countChanges = (count: number) => `${count} ${count === 1 ? "change" : "changes"}`;

export function stagedChanges(draft: WorkspaceDraft) {
  const changes = stagedDomains(draft).flatMap((domain) =>
    stagedDomainEdits(draft, domain).map((edit): ProfileChange => ({
      domain: domainNames[domain].list,
      key: edit.key,
      action: edit.mode === "create" ? "add" : "update",
      fieldChanges: [...Object.keys(edit.changedFields), ...edit.removedFields].map((field) => ({
        field,
        before: edit.baseEntry?.[field],
        after: edit.entry[field],
      })),
    })),
  );
  // Match the domain and key order of planProfileDiff before a fresh plan is available.
  return changes.toSorted((a, b) => {
    const left = a.domain === b.domain ? a.key : a.domain;
    const right = a.domain === b.domain ? b.key : b.domain;
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

type ReviewedPlan = {
  readonly plan: ProfileDiffPlan;
  readonly candidate: Json;
  readonly baseline: Json;
};

type Phase =
  | { readonly step: "planning" }
  | (ReviewedPlan & { readonly step: "ready" | "applying" })
  | {
      readonly step: "drift";
      readonly fresh: Baseline;
      readonly conflicts: readonly FieldConflict[];
      readonly choices: Readonly<Record<string, ConflictChoice>>;
    }
  | { readonly step: "error"; readonly message: string; readonly reviewed?: ReviewedPlan };

const wholeLabels = {
  promos: "Whole promo",
  surveys: "Whole survey",
  blocks: "Whole block",
  landingPages: "Whole landing page",
  rulesets: "Whole ruleset",
  experiments: "Whole experiment",
} as const satisfies Record<DraftDomain, string>;
const editHrefs = {
  promos: promoEditHref,
  surveys: surveyEditHref,
  blocks: blockEditHref,
  landingPages: landingPageEditHref,
  rulesets: rulesetEditHref,
  experiments: experimentEditHref,
} as const satisfies Record<DraftDomain, (key: string) => string>;

/** Stable keys stay in the full values disclosure. */
const optionList = (value: unknown) =>
  objects(value)
    .map((option) => str(option["label"]))
    .join(", ");

const followUpList = (value: unknown, entry?: Json) =>
  objects(value)
    .map((followUp) =>
      [
        `${str(followUp["prompt"])} (after ${answerName(entry, followUp["parentOptionKey"])})`,
        ...(Array.isArray(followUp["options"])
          ? [`options: ${optionList(followUp["options"]) || "none"}`]
          : []),
        `free text ${display("allowFreeText", followUp["allowFreeText"])}`,
        ...(followUp["metafieldKey"] ? [`metafield key ${str(followUp["metafieldKey"])}`] : []),
      ].join(", "),
    )
    .join("; ");

/** Every setting in `part` by name, so two versions that differ never read the same. */
const parts = (part: Json, currency?: string) =>
  Object.entries(part)
    .filter(([, value]) => value !== undefined)
    .map(([field, value]) => `${partLabels[field] ?? field} ${display(field, value, currency)}`);

const breakList = (value: unknown, currency?: string) =>
  objects(value)
    .map((tier) => {
      const { minQuantity, percentOff, fixedCentsOff, fixedUnitPriceCents } = tier;
      const price =
        percentOff !== undefined
          ? `${String(percentOff)}% off`
          : fixedCentsOff !== undefined
            ? `${display("fixedCentsOff", fixedCentsOff, currency)} off each`
            : `${display("fixedUnitPriceCents", fixedUnitPriceCents, currency)} each`;
      return `${String(minQuantity)} or more: ${price}`;
    })
    .join("; ");

const tierList = (value: unknown, currency?: string) =>
  objects(value)
    .map(({ thresholdCents, rewardType, label, ...rest }) =>
      [
        `${str(label)} at ${display("thresholdCents", thresholdCents, currency)} (${rewardTypeLabel(str(rewardType))})`,
        ...parts(rest, currency),
      ].join(", "),
    )
    .join("; ");

const stepList = (value: unknown, currency?: string) =>
  objects(value)
    .map(({ stepKey, heading, quantityBreakTiers, ...rest }) =>
      [
        `${str(heading)} (${str(stepKey)})`,
        ...parts(rest, currency),
        ...(quantityBreakTiers === undefined
          ? []
          : [`Quantity breaks ${breakList(quantityBreakTiers, currency) || "none"}`]),
      ].join(", "),
    )
    .join("; ");

const slotList = (value: unknown) =>
  objects(value)
    .map(({ slotKey, variantId, badge, ...rest }) =>
      [
        `${str(slotKey)}: ${str(variantId)}${badge === undefined ? "" : ` (${str(badge)})`}`,
        ...parts(rest),
      ].join(", "),
    )
    .join("; ");

/** Each rule in the order it runs. One that cannot be read is named rather than left out. */
const ruleList = (value: unknown, currency: string | null) =>
  objects(value)
    .toSorted((a, b) => Number(a["priority"] ?? 0) - Number(b["priority"] ?? 0))
    .map((entry, index) => {
      const rule = RuleSchema.safeParse(entry);
      return `Rule ${index + 1}, ${rule.success ? describeRule(rule.data as Rule, ruleCurrency(entry, currency)) : `${str(entry["id"])}: not valid`}`;
    })
    .join("; ");

function fallbackOffer(value: unknown, currency: string | null) {
  const action = RuleActionSchema.safeParse(value);
  if (!action.success) return "not valid";
  const text = describeAction(action.data as RuleAction, currency);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const armList = (value: unknown) =>
  objects(value)
    .map(({ variantKey, weight, isHoldout, blockKey }) => {
      const notes = [
        ...(isHoldout === true ? ["holdout"] : []),
        ...(blockKey === undefined ? [] : [`block: ${str(blockKey)}`]),
      ];
      return `${versionName(str(variantKey))} ${String(weight)}%${notes.length ? ` (${notes.join(", ")})` : ""}`;
    })
    .join(", ");

const wholeCount = new Intl.NumberFormat("en-US");
const checkList = (checks: Json) =>
  (
    [
      ["minExposuresPerArm", "Min visitors per arm", (n: number) => wholeCount.format(n)],
      ["minConversionsPerArm", "Min orders per arm", (n: number) => wholeCount.format(n)],
      ["minWinProbability", "Min chance to beat control", (n: number) => `${percentText(n)}%`],
    ] as const
  )
    .flatMap(([field, label, format]) => {
      const value = checks[field];
      return typeof value === "number" ? [`${label}: ${format(value)}`] : [];
    })
    .join(", ");

function fieldValue(
  domain: DraftDomain,
  field: string,
  value: unknown,
  currency?: string,
  entry?: Json,
) {
  if (domain === "blocks") {
    if (typeof value === "string") {
      if (field === "blockType") return blockTypeLabel(value);
      if (field === "surface") return blockSurfaceLabel(value);
      if (field === "slot") return formatSlot(value);
    }
    if (Array.isArray(value) && value.length) {
      if (field === "tiers") return tierList(value, currency);
      if (field === "steps") return stepList(value, currency);
      if (field === "quantityBreakTiers") return breakList(value, currency);
    }
  }
  if (domain === "landingPages") {
    if (field === "offerBindings" && Array.isArray(value) && value.length) return slotList(value);
    if (field === "targeting" && isObject(value)) return parts(value).join("; ") || "none";
  }
  if (domain === "rulesets") {
    if (field === "rules" && Array.isArray(value) && value.length)
      return ruleList(value, currency ?? null);
    if (field === "fallbackAction" && isObject(value))
      return fallbackOffer(value, currency ?? null);
  }
  if (domain === "experiments") {
    if (typeof value === "string") {
      if (field === "status") return statusLabel(value);
      if (field === "surface") return locationLabel(value);
      if (field === "slot") return formatSlot(value);
    }
    if (field === "variants" && Array.isArray(value) && value.length) return armList(value);
    if (field === "guardrails") return (isObject(value) && checkList(value)) || "Store defaults";
  }
  if (domain === "surveys") {
    if (Array.isArray(value) && value.length) {
      if (field === "options") return optionList(value);
      if (field === "followUpQuestions") return followUpList(value, entry);
    }
    if (field === "questionType" && value !== undefined) return questionTypeLabel(str(value));
    if (field === "slot" && typeof value === "string") return formatSlot(value);
  }
  return display(field, value, currency);
}

/** What names an entry when the other side no longer has it. */
function entrySummary(domain: DraftDomain, value: unknown) {
  if (!isObject(value)) return "Removed from the store";
  if (domain === "surveys") return str(value["prompt"]) || str(value["key"]);
  if (domain === "rulesets") return str(value["name"]) || str(value["id"]);
  if (domain === "experiments") return str(value["name"]) || str(value["key"]);
  if (domain === "landingPages")
    return str(value["title"]) || str(value["slug"]) || str(value["key"]);
  if (domain === "blocks") {
    const block = readBlock(value);
    return block
      ? blockTitle(block)
      : str(value["title"]) || str(value["heading"]) || str(value["label"]) || str(value["key"]);
  }
  const [message] = Array.isArray(value["messages"]) ? value["messages"] : [];
  return str(value["heading"]) || str(message) || str(value["key"]);
}

/**
 * Amounts are in the currency of their own entry in `profile`. A block without one stays without
 * one, and a ruleset uses the one its store spells out.
 */
function conflictCurrency({ domain, key }: FieldConflict, profile: Json, sample: boolean) {
  if (domain === "rulesets") return resolveRulesetCurrency(profile, undefined, sample) ?? undefined;
  if (domain === "promos") return entryCurrency(findPromo(profile, key));
  if (domain === "blocks") return entryCurrency(findBlock(profile, key));
  return undefined;
}

function ConflictValues({ live, draft }: { live: string; draft: string }) {
  return (
    <dl className="conflict-values">
      <div>
        <dt>Live store value</dt>
        <dd>{live}</dd>
      </div>
      <div>
        <dt>Your draft value</dt>
        <dd>{draft}</dd>
      </div>
    </dl>
  );
}

function FullValues({ live, draft }: { live: string; draft: string }) {
  return (
    <Disclosure className="technical" summary="View full live and draft values">
      <h4>Live store value</h4>
      <pre>{live}</pre>
      <h4>Your draft value</h4>
      <pre>{draft}</pre>
    </Disclosure>
  );
}

/** Every setting that differs between two versions of an entry, then both versions in full. */
function EntryDifferences({
  conflict: { domain, liveValue, draftValue },
  liveCurrency,
  mineCurrency,
}: {
  conflict: FieldConflict;
  liveCurrency: string | undefined;
  mineCurrency: string | undefined;
}) {
  // Only rulesets have amounts without a currency of their own.
  const shared = domain === "rulesets";
  const both = isObject(liveValue) && isObject(draftValue);
  const fields = both
    ? [...new Set([...Object.keys(liveValue), ...Object.keys(draftValue)])].filter(
        (field) => !sameJson(liveValue[field], draftValue[field]),
      )
    : [];
  return (
    <>
      {both ? (
        fields.map((field) => (
          <div key={field} role="group" aria-label={`${fieldLabels[field] ?? field} difference`}>
            <h4>{fieldLabels[field] ?? field}</h4>
            <ConflictValues
              live={fieldValue(
                domain,
                field,
                liveValue[field],
                shared ? liveCurrency : entryCurrency(liveValue),
                liveValue,
              )}
              draft={fieldValue(
                domain,
                field,
                draftValue[field],
                shared ? mineCurrency : entryCurrency(draftValue),
                draftValue,
              )}
            />
          </div>
        ))
      ) : (
        <ConflictValues
          live={entrySummary(domain, liveValue)}
          draft={entrySummary(domain, draftValue)}
        />
      )}
      <FullValues
        live={liveValue ? JSON.stringify(liveValue, null, 2) : "Removed from the store"}
        draft={JSON.stringify(draftValue, null, 2)}
      />
    </>
  );
}

function Conflict({
  mine,
  profile,
  conflict,
  liveCurrency,
  mineCurrency,
  onChoose,
  onEdit,
  selection,
}: {
  mine: Json | undefined;
  conflict: FieldConflict;
  liveCurrency: string | undefined;
  mineCurrency: string | undefined;
  onChoose: (choice: ConflictChoice) => void;
  selection?: { choice: ConflictChoice | undefined };
  profile: Json;
  /** Leaves the review to edit the entry instead. */
  onEdit: () => void;
}) {
  const { domain, key, field, liveValue, draftValue, collidingKey, blocked } = conflict;
  // There is nothing left to edit once a winner was promoted.
  const editable = !(domain === "experiments" && isObject(liveValue) && isConcluded(liveValue));
  const whole = field === WHOLE_ENTRY;
  const entry = findDomainEntry(profile, domain, key);
  const name = entry && recordName(entry);
  const mineName = mine && recordName(mine);
  const label = whole ? wholeLabels[domain] : (fieldLabels[field] ?? field);
  const group = useId();
  if (selection && !whole && collidingKey === undefined && blocked === undefined) {
    return (
      <div className="publish-choice">
        <RadioGroup
          legend={`${(entry && recordName(entry, profile)) || name || mineName || key}, ${label.toLowerCase()}`}
          name={group}
          value={selection.choice ?? ""}
          options={[
            {
              value: "draft",
              label: `Keep my draft value, ${fieldValue(domain, field, draftValue, mineCurrency, mine)}`,
            },
            {
              value: "live",
              label: `Keep the live value, ${fieldValue(domain, field, liveValue, liveCurrency, entry)}`,
            },
          ]}
          onValueChange={(choice) => {
            if (choice === "draft" || choice === "live") onChoose(choice);
          }}
        />
      </div>
    );
  }
  return (
    <div className="entry" role="group" aria-label={`${label} of ${key}`}>
      <h3>{label}</h3>
      <p>
        {name || <code>{key}</code>}
        {mineName && mineName !== name && <> · Your draft: {mineName}</>}
      </p>
      {whole ? (
        <EntryDifferences
          conflict={conflict}
          liveCurrency={liveCurrency}
          mineCurrency={mineCurrency}
        />
      ) : (
        <ConflictValues
          live={
            collidingKey === undefined
              ? fieldValue(domain, field, liveValue, liveCurrency, entry)
              : `Used by landing page ${collidingKey} (${str(draftValue)})`
          }
          draft={fieldValue(domain, field, draftValue, mineCurrency, mine)}
        />
      )}
      {((domain === "rulesets" && (field === "rules" || field === "fallbackAction")) ||
        (domain === "surveys" &&
          !whole &&
          (field === "options" || field === "followUpQuestions"))) && (
        <FullValues
          live={JSON.stringify(liveValue, null, 2) ?? "not set"}
          draft={JSON.stringify(draftValue, null, 2) ?? "not set"}
        />
      )}
      {collidingKey === undefined && blocked === undefined ? (
        <div className="actions">
          <Button
            variant="secondary"
            aria-pressed={selection && selection.choice === "draft"}
            onClick={() => onChoose("draft")}
          >
            Keep my edit
          </Button>
          <Button
            variant="secondary"
            aria-pressed={selection && selection.choice === "live"}
            onClick={() => onChoose("live")}
          >
            Keep live value
          </Button>
        </div>
      ) : (
        <>
          {blocked === undefined ? (
            <p>
              Two landing pages cannot share a path. Edit {key} to choose another one.{" "}
              {typeof liveValue === "string"
                ? `Dropping this change keeps the path ${liveValue}.`
                : "Dropping this change removes the new page from your draft."}
            </p>
          ) : (
            <p>{blocked}</p>
          )}
          <div className="actions">
            {editable && (
              <WorkspaceLink
                className="btn-secondary"
                href={editHrefs[domain](key)}
                onClick={onEdit}
              >
                Edit {key}
              </WorkspaceLink>
            )}
            <Button
              variant="secondary"
              aria-pressed={selection && selection.choice === "live"}
              onClick={() => onChoose("live")}
            >
              Drop this change
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

const isConcluded = (entry: Json) => entry["status"] === "concluded";

const OUTAGE = "Unable to reach Convert. Your edits are still saved in this tab.";

/** Plans, applies and rebases the staged draft. Mounted only while the review is open. */
export function StagedReview({
  workspace,
  draft,
  onClose,
  onDiscard,
  onPublished,
  surface = "dialog",
}: {
  workspace: DraftWorkspace;
  draft: WorkspaceDraft;
  onClose: () => void;
  onDiscard: () => void;
  onPublished: (message: string, baseline: Baseline) => void;
  surface?: "page" | "dialog";
}) {
  const { advance } = useDraftStore();
  const inline = surface === "page";
  const [confirmingPublish, setConfirmingPublish] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
  const publishing = useRef(false);
  const [phase, setPhase] = useState<Phase>({ step: "planning" });
  const { scope, tenantId, applyEnabled } = workspace;
  const sample = !scope.startsWith("live:");

  /** Runs one step at a time. A newer step or closing the dialog cancels the previous one. */
  async function run(step: (signal: AbortSignal) => Promise<Phase | null>) {
    request.current?.abort();
    const { signal } = (request.current = new AbortController());
    setPhase({ step: "planning" });
    const next = await step(signal).catch((): Phase => ({ step: "error", message: OUTAGE }));
    if (next && !signal.aborted) setPhase(next);
  }

  /** Plans a draft that is based on `baseline`, unless its own edits contradict each other. */
  const plan = async (from: WorkspaceDraft, baseline: Baseline, signal: AbortSignal) => {
    // Removing one edit can bring back a page path that another edit took.
    const checked = reconcileDraftWithBaseline(from, baseline);
    if (checked.status === "conflict")
      return {
        step: "drift",
        fresh: baseline,
        conflicts: checked.conflicts,
        choices: {},
      } as const;
    const candidate = applyStagedDraft(baseline.profile, from);
    const result = await submitPlan(JSON.stringify(candidate), signal, tenantId);
    return result.ok
      ? ({ step: "ready", plan: result.plan, candidate, baseline: baseline.profile } as const)
      : ({ step: "error", message: result.message } as const);
  };

  /** Loads the latest baseline, then rebases the draft or asks about it. */
  const recover = async (from: WorkspaceDraft, signal: AbortSignal): Promise<Phase | null> => {
    const result = await fetchBaseline(signal, tenantId);
    if (signal.aborted) return null;
    if (!result.ok) return { step: "error", message: result.message };
    const { version, digest, profile, source } = result.baseline;
    if ((source === "live") !== scope.startsWith("live:"))
      return { step: "error", message: "The active workspace changed. Refresh to continue." };
    const fresh = { version, digest, profile };
    if (version === from.baseVersion && digest === from.baseDigest) {
      advance(scope, fresh);
      return plan(from, fresh, signal);
    }
    const reconciled = reconcileDraftWithBaseline(from, fresh);
    return {
      step: "drift",
      fresh,
      conflicts: reconciled.status === "conflict" ? reconciled.conflicts : [],
      choices: {},
    };
  };

  const review = (from: WorkspaceDraft, baseline: Baseline) =>
    run(async (signal) => {
      if (baseline.version !== from.baseVersion || baseline.digest !== from.baseDigest)
        return recover(from, signal);
      const next = await plan(from, baseline, signal);
      // The server plans against its current profile, so a different digest means the store moved.
      return next.step === "ready" && next.plan.currentDigest !== from.baseDigest
        ? recover(from, signal).then((recovered) => recovered ?? next)
        : next;
    });

  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    // Closing before React removes the node returns focus to the button that opened it.
    return () => node?.close();
  }, []);
  // Opening starts the review. The actions below start every later step.
  useEffect(() => {
    void review(draft, workspace);
    return () => request.current?.abort();
  }, []);

  function reapply(fresh: Baseline, choices: Readonly<Record<string, ConflictChoice>>) {
    const result = reconcileDraftWithBaseline(draft, fresh, choices);
    if (result.status === "conflict") {
      setPhase({ step: "drift", fresh, conflicts: result.conflicts, choices });
      return;
    }
    if (!allStagedEdits(result.draft).length) {
      advance(scope, fresh, () => null);
      onPublished(`Nothing left to publish. Version ${fresh.version} is current.`, fresh);
      return;
    }
    advance(scope, fresh, () => result.draft);
    void review(result.draft, fresh);
  }

  async function apply(ready: Extract<Phase, { step: "ready" | "applying" }>) {
    if (!applyEnabled || !ready.plan.hasChanges || publishing.current) return;
    publishing.current = true;
    setPhase({ ...ready, step: "applying" });
    const tracked = { version: draft.baseVersion, digest: draft.baseDigest };
    const { candidate } = ready;
    const { outcome, conflict } = await publishProfile(
      JSON.stringify(candidate),
      tracked,
      tenantId,
    );
    publishing.current = false;
    if (outcome.ok) {
      advance(scope, { ...outcome.tracked, profile: candidate }, (current) =>
        withoutPublished(current, candidate),
      );
      onPublished(
        outcome.message.startsWith("Changes applied.")
          ? `Version ${outcome.tracked.version} is live. ${countChanges(ready.plan.changes.length)} ${ready.plan.changes.length === 1 ? "was" : "were"} published.`
          : outcome.message,
        { ...outcome.tracked, profile: candidate },
      );
    } else if (conflict) void run((signal) => recover(draft, signal));
    else setPhase({ step: "error", message: outcome.message, reviewed: ready });
  }

  const count = allStagedEdits(draft).length;
  const applying = phase.step === "applying";
  const driftMessage = () => {
    if (phase.step !== "drift") return null;
    const { fresh, conflicts } = phase;
    if (fresh.version === draft.baseVersion && fresh.digest === draft.baseDigest)
      return conflicts.every(({ collidingKey }) => collidingKey !== undefined)
        ? "Two landing pages use the same page path. Edit the path or drop the conflicting change before publishing."
        : conflicts.every(({ blocked }) => blocked !== undefined)
          ? "Some of your changes no longer fit together. Edit them or drop them before publishing."
          : "Some of your changes conflict with the store. Choose which value to keep for each one.";
    const changed = `This store changed while you were editing. It is now at version ${fresh.version}.`;
    return conflicts.length
      ? `${changed} Choose which value to keep.`
      : `${changed} Your edits do not conflict with the latest changes.`;
  };
  // What the store would hold with the choices made so far, so a kept draft amount reads in the
  // currency it would run in.
  const settled =
    phase.step === "drift"
      ? applyStagedDraft(
          phase.fresh.profile,
          reconcileDraftWithBaseline(draft, phase.fresh, phase.choices).draft,
        )
      : {};
  const reviewed =
    phase.step === "ready" || applying
      ? phase
      : phase.step === "error"
        ? phase.reviewed
        : undefined;
  const publish = (
    <Button
      variant="primary"
      disabled={phase.step !== "ready" || !applyEnabled || !phase.plan.hasChanges}
      onClick={() => {
        if (phase.step === "ready") {
          if (inline) setConfirmingPublish(true);
          else void apply(phase);
        }
      }}
    >
      {applying ? "Publishing…" : "Publish " + countChanges(reviewed?.plan.changes.length ?? count)}
    </Button>
  );
  const discard = (
    <Button
      variant="secondary"
      disabled={applying}
      onClick={() => {
        if (inline) setConfirmingDiscard(true);
        else onDiscard();
      }}
    >
      Discard all
    </Button>
  );
  if (inline) {
    const drift = phase.step === "drift" ? phase : null;
    const changes = reviewed?.plan.changes ?? stagedChanges(draft);
    return (
      <>
        <PageHeader
          title="Publish"
          sampleInActions
          sample={sample}
          shopDomain={workspace.shopDomain}
        >
          {discard}
          {publish}
        </PageHeader>
        <div className="publish-notice panel between">
          <div className="row" role={phase.step === "error" ? "alert" : "status"}>
            <TriangleAlert size={16} aria-hidden="true" />
            <span className={drift?.conflicts.length ? "conflict-notice" : undefined}>
              {!!drift?.conflicts.length && drift.fresh.version !== draft.baseVersion && (
                <strong>The store changed while you were editing</strong>
              )}
              {drift
                ? drift.conflicts.length
                  ? drift.fresh.version !== draft.baseVersion
                    ? `The store is now at version ${drift.fresh.version}. Choose which value to keep.`
                    : driftMessage()
                  : `Version ${drift.fresh.version} is live. Your changes can be reapplied.`
                : phase.step === "error"
                  ? phase.message
                  : applying
                    ? "Publishing changes…"
                    : !applyEnabled
                      ? sample
                        ? "Connect a live store to publish changes."
                        : "Publish is disabled in this environment."
                      : "These changes reach shoppers when you publish."}
            </span>
          </div>
          {drift && (
            <Button
              variant="secondary"
              disabled={drift.conflicts.some((conflict) => !drift.choices[conflictId(conflict)])}
              onClick={() => reapply(drift.fresh, drift.choices)}
            >
              {drift.conflicts.length ? "Review choices" : "Reapply my edits"}
            </Button>
          )}
          {phase.step === "error" && (
            <Button
              variant="secondary"
              onClick={() => void run((signal) => recover(draft, signal))}
            >
              Try again
            </Button>
          )}
        </div>
        {!!drift?.conflicts.length && (
          <Card className="publish-plan">
            <h2 className="publish-plan-heading">
              {countChanges(drift.conflicts.length)} to settle
            </h2>
            {drift.conflicts.map((conflict) => (
              <Conflict
                key={conflictId(conflict)}
                profile={drift.fresh.profile}
                mine={draft[conflict.domain][conflict.key]?.entry}
                conflict={conflict}
                liveCurrency={conflictCurrency(conflict, drift.fresh.profile, sample)}
                mineCurrency={conflictCurrency(conflict, settled, sample)}
                selection={{ choice: drift.choices[conflictId(conflict)] }}
                onChoose={(choice) => {
                  const choices = { ...drift.choices, [conflictId(conflict)]: choice };
                  const result = reconcileDraftWithBaseline(draft, drift.fresh, choices);
                  const remaining = result.status === "conflict" ? result.conflicts : [];
                  const selected = new Set(drift.conflicts.map(conflictId));
                  setPhase({
                    ...drift,
                    choices,
                    conflicts: [
                      ...drift.conflicts,
                      ...remaining.filter((item) => !selected.has(conflictId(item))),
                    ],
                  });
                }}
                onEdit={() => advance(scope, drift.fresh)}
              />
            ))}
          </Card>
        )}
        <Card className="publish-plan">
          <div className="between publish-plan-heading">
            <h2>{countChanges(changes.length)}</h2>
            <span className="muted">
              {drift || phase.step === "planning"
                ? `Draft started at version ${draft.baseVersion}`
                : sample
                  ? `Sample version ${draft.baseVersion}`
                  : `Version ${draft.baseVersion} is live`}
            </span>
          </div>
          <PlanChanges
            changes={changes}
            baseline={reviewed?.baseline ?? workspace.profile}
            draft={reviewed?.candidate ?? applyStagedDraft(workspace.profile, draft)}
            sample={sample}
            compact
          />
        </Card>
        {phase.step === "planning" && <p role="status">Checking your changes…</p>}
        {reviewed && (
          <p role="status">
            {reviewed.plan.hasChanges ? (
              <Badge tone="ok">All checks passed</Badge>
            ) : (
              "Your draft already matches this version."
            )}
          </p>
        )}
        <Dialog open={confirmingPublish} onOpenChange={setConfirmingPublish}>
          <DialogContent>
            <DialogTitle>Publish {countChanges(changes.length)}?</DialogTitle>
            <DialogDescription>These changes reach shoppers right away.</DialogDescription>
            <DialogFooter>
              <Button variant="secondary" onClick={() => setConfirmingPublish(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  setConfirmingPublish(false);
                  if (phase.step === "ready") void apply(phase);
                }}
              >
                Confirm publish
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <Dialog open={confirmingDiscard} onOpenChange={setConfirmingDiscard}>
          <DialogContent>
            <DialogTitle>
              Discard {count === 1 ? "" : "all "}
              {countChanges(count)}?
            </DialogTitle>
            <DialogDescription>
              This removes the staged changes from {draftSource(draft).pages}.{" "}
              {sample
                ? "The sample settings stay in place."
                : `Version ${workspace.version} stays live.`}{" "}
              <span className="muted file-warning">
                An open settings file can still contain these edits.
              </span>
            </DialogDescription>
            <DialogFooter>
              <Button variant="secondary" onClick={() => setConfirmingDiscard(false)}>
                Cancel
              </Button>
              <Button variant="danger" onClick={onDiscard}>
                Discard all
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </>
    );
  }
  return (
    <dialog
      ref={dialog}
      className="review-dialog"
      aria-labelledby={title}
      onCancel={(event) => {
        event.preventDefault();
        if (!applying) onClose();
      }}
    >
      <div className="between">
        <div>
          <h2 id={title}>Review changes</h2>
          <p className="muted">
            {workspace.shopDomain ?? "Sample workspace"}
            <Sep />
            Version {workspace.version}
          </p>
        </div>
        <Button variant="ghost" disabled={applying} onClick={onClose}>
          <X size={14} aria-hidden="true" />
          Close
        </Button>
      </div>
      <div role="status">
        {phase.step === "planning" && <p>Checking your changes...</p>}

        {phase.step === "ready" && !phase.plan.hasChanges && (
          <p>Your draft already matches the store.</p>
        )}
        {phase.step === "drift" && <p>{driftMessage()}</p>}
      </div>
      {phase.step === "error" && (
        <p className="warning" role="alert">
          {phase.message}
        </p>
      )}
      {reviewed && (
        <>
          {phase.step !== "error" && (
            <p className="panel publish-notice row">
              <TriangleAlert size={16} aria-hidden="true" />
              These changes reach shoppers when you publish.
            </p>
          )}
          <Card className="publish-plan">
            <div className="between publish-plan-heading">
              <h3>{countChanges(reviewed.plan.changes.length)}</h3>
              <span className="muted">
                Version {draft.baseVersion} is {sample ? "in preview" : "live"}
              </span>
            </div>
            <PlanChanges
              compact="single"
              changes={reviewed.plan.changes}
              baseline={reviewed.baseline}
              sample={sample}
              draft={reviewed.candidate}
            />
          </Card>
          {applying && (
            <p role="status">
              <Badge tone="idle">Publishing changes…</Badge>
            </p>
          )}
          {phase.step === "ready" && reviewed.plan.hasChanges && (
            <p>
              <Badge tone="ok">All checks passed</Badge>
            </p>
          )}
          {!applyEnabled && (
            <p className="muted">
              {scope === "sample"
                ? "Publish is unavailable in preview. Connect a live store to publish changes."
                : "Publish is disabled in this environment."}
            </p>
          )}
          <Disclosure className="technical" summary="For developers">
            <h3>Proposed SHA-256</h3>
            <code className="digest">{reviewed.plan.desiredDigest}</code>
          </Disclosure>
        </>
      )}
      {phase.step === "drift" &&
        phase.conflicts.map((conflict) => (
          <Conflict
            key={conflictId(conflict)}
            profile={phase.fresh.profile}
            mine={draft[conflict.domain][conflict.key]?.entry}
            conflict={conflict}
            liveCurrency={conflictCurrency(conflict, phase.fresh.profile, sample)}
            mineCurrency={conflictCurrency(conflict, settled, sample)}
            onChoose={(choice) =>
              reapply(phase.fresh, { ...phase.choices, [conflictId(conflict)]: choice })
            }
            onEdit={() => {
              // The editor then knows about the page that took the path.
              advance(scope, phase.fresh);
              onClose();
            }}
          />
        ))}
      <DialogFooter className="review-actions">
        {discard}
        <Button variant="secondary" disabled={applying} onClick={onClose}>
          Cancel
        </Button>
        {reviewed && publish}
        {phase.step === "drift" && !phase.conflicts.length && (
          <Button variant="primary" onClick={() => reapply(phase.fresh, phase.choices)}>
            Reapply my edits
          </Button>
        )}
        {phase.step === "error" && (
          <Button variant="secondary" onClick={() => void run((signal) => recover(draft, signal))}>
            Try again
          </Button>
        )}
      </DialogFooter>
    </dialog>
  );
}

function SaveBar({
  slot,
  workspace,
  draft,
  notice,
  onNotice,
  editor,
}: {
  slot: HTMLDivElement | null;
  editor?: { dirty: boolean; noticeSlot: HTMLDivElement | null } | undefined;
  workspace: DraftWorkspace;
  draft: WorkspaceDraft | null;
  notice: string | null;
  onNotice: (message: string | null) => void;
}) {
  const { update, memoryOnly } = useDraftStore();
  const storageWarning = memoryOnly && draft && (
    <span role="alert" className="panel publish-notice row">
      <TriangleAlert size={16} aria-hidden="true" />
      This browser could not save the draft. Keep this tab open to retain it.
    </span>
  );
  const { queryEmbedded, opened } = useContext(EmbeddedContext);
  const router = useRouter();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const count = allStagedEdits(draft).length;

  function discard() {
    if (!draft || !mayLeave() || !confirmDiscard(draft)) return;
    setOpen(false);
    update(workspace.scope, () => null);
    // An open editor may be showing an entry that only existed in the draft.
    router.push(
      workspaceHref(
        pathname.startsWith("/experiments/") ? "/experiments" : pathname,
        queryEmbedded,
        opened,
      ),
    );
  }

  const review = (
    <Button
      variant="secondary"
      disabled={!draft}
      onClick={() => {
        onNotice(null);
        setOpen(true);
      }}
    >
      Review changes
    </Button>
  );
  const status =
    draft && workspace.version > draft.baseVersion
      ? `The store is now at version ${workspace.version}. Review checks your edits against it.`
      : null;
  const editorNotice = editor && (
    <>
      {" "}
      <div className="save-bar panel editor-draft-notice" role="status">
        {draft && (
          <Badge tone="warn">
            {count} {count === 1 ? "change" : "changes"} not published yet
          </Badge>
        )}
        {editor.dirty && !draft && !isRouteActive(pathname, "/experiments") && (
          <Badge tone="warn">1 change not published yet</Badge>
        )}
        {editor.dirty && isRouteActive(pathname, "/experiments") && (
          <span>Changes are not saved to your draft yet.</span>
        )}
        {status && <span>{status}</span>}
        {notice && <span>{notice}</span>}
        {notice && (
          <Button variant="secondary" onClick={() => onNotice(null)}>
            Dismiss
          </Button>
        )}
      </div>
      {storageWarning}
    </>
  );
  const controls = editor ? (
    <>
      {review}
      {editor.noticeSlot &&
        (draft || editor.dirty || notice) &&
        createPortal(editorNotice, editor.noticeSlot)}
    </>
  ) : (
    <section className="save-bar row" aria-label="Draft changes">
      <div role="status">
        {draft ? (
          <>
            <strong>
              {count} draft {count === 1 ? "change" : "changes"}
            </strong>
            {workspace.shopDomain && <span className="muted">{workspace.shopDomain}</span>}
            {storageWarning}
            {status && <span className="muted">{status}</span>}
          </>
        ) : (
          notice
        )}
      </div>
      <div className="actions">
        {draft ? (
          review
        ) : (
          <Button variant="secondary" onClick={() => onNotice(null)}>
            Dismiss
          </Button>
        )}
      </div>
    </section>
  );
  return (
    <>
      {slot ? createPortal(controls, slot) : controls}
      {open && draft && (
        <StagedReview
          workspace={workspace}
          draft={draft}
          onClose={() => setOpen(false)}
          onDiscard={discard}
          onPublished={(message) => {
            setOpen(false);
            onNotice(message);
            router.refresh();
          }}
        />
      )}
    </>
  );
}

/** The contextual save bar. Renders nothing until the page's own workspace has staged changes. */
export function DraftBar({
  slot,
  editor,
}: {
  slot?: HTMLDivElement | null;
  editor?: { dirty: boolean; noticeSlot: HTMLDivElement | null } | undefined;
}) {
  const { workspace, draft } = useDraftStore();
  const [notice, setNotice] = useState<{ scope: string; message: string } | null>(null);
  if (!workspace?.saveBar) return null;
  const { scope } = workspace;
  const message = notice?.scope === scope ? notice.message : null;
  if (!editor && !draft && !message) return null;
  return (
    <SaveBar
      slot={slot ?? null}
      key={scope}
      workspace={workspace}
      draft={draft}
      notice={message}
      editor={editor}
      onNotice={(next) => setNotice(next === null ? null : { scope, message: next })}
    />
  );
}
