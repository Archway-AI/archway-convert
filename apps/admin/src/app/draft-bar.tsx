"use client";
import type { ProfileDiffPlan } from "@archwayai/convert-config";
import { RuleActionSchema, RuleSchema } from "@archwayai/convert-config/schema";
import type { Rule, RuleAction } from "@archwayai/convert-rules-engine/types";
import { Button } from "@archwayai/ui/ui";
import { usePathname, useRouter } from "next/navigation";
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { withEmbeddedQuery } from "../chrome";
import { Sep } from "../sep";
import { formatSlot } from "../slots";
import { blockSurfaceLabel, blockTypeLabel, rewardTypeLabel } from "./config/block-builder";
import { percentText } from "./config/experiment-builder";
import { fetchBaseline, publishProfile, submitPlan } from "./config/model";
import { display, entryCurrency, PlanChanges } from "./config/plan-changes";
import { isObject, objects, str, type Json } from "./config/promo-builder";
import { resolveRulesetCurrency, ruleCurrency } from "./config/ruleset-currency";
import { questionTypeLabel } from "./config/survey-builder";
import { blockEditHref, blockTitle, readBlock } from "./blocks/describe";
import {
  allStagedEdits,
  applyStagedDraft,
  conflictId,
  findBlock,
  findPromo,
  reconcileDraftWithBaseline,
  sameJson,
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
import { experimentEditHref, locationLabel, statusLabel } from "./experiments/describe";
import { landingPageEditHref } from "./landing-pages/describe";
import { editHref as promoEditHref } from "./promos/navigate";
import { describeAction, describeRule, rulesetEditHref } from "./rulesets/describe";
import { editHref as surveyEditHref } from "./surveys/describe";
import { EmbeddedContext, WorkspaceLink } from "./workspace";

export const countChanges = (count: number) => `${count} ${count === 1 ? "change" : "changes"}`;

type Phase =
  | { readonly step: "planning" }
  | {
      readonly step: "ready" | "applying";
      readonly plan: ProfileDiffPlan;
      readonly candidate: Json;
    }
  | {
      readonly step: "drift";
      readonly fresh: Baseline;
      readonly conflicts: readonly FieldConflict[];
      readonly choices: Readonly<Record<string, ConflictChoice>>;
    }
  | { readonly step: "error"; readonly message: string };

const fieldLabels: Readonly<Record<string, string>> = {
  enabled: "Enabled",
  messages: "Messages",
  rotationSeconds: "Rotation interval",
  completedMessage: "Completed message",
  freeShippingThresholdCents: "Free shipping threshold",
  countdown: "Countdown",
  heading: "Heading",
  teaserLabel: "Teaser pill",
  twoStepCapture: "Two-step capture",
  style: "Appearance",
  triggers: "Triggers",
  leadCapture: "Lead capture",
  prompt: "Prompt",
  questionType: "Question type",
  slot: "Placement slot",
  options: "Options",
  allowOther: "Other option",
  otherLabel: "Other label",
  randomizeOptions: "Randomize options",
  skipReturningCustomers: "Skip returning customers",
  maxSelections: "Max selections",
  incentive: "Incentive",
  followUpQuestions: "Follow-up questions",
  targetCountries: "Target countries",
  targetProductIds: "Target products",
  excludeOrderTags: "Excluded order tags",
  metafieldNamespace: "Metafield namespace",
  metafieldKey: "Metafield key",
  kind: "Promo type",
  currencyCode: "Currency",
  targeting: "Targeting",
  frequency: "Frequency",
  body: "Body",
  ctaLabel: "Button label",
  ctaHref: "Button link",
  blockType: "Block type",
  surface: "Location",
  displayOrder: "Display order",
  rulesetKey: "Ruleset",
  variantIds: "Featured variants",
  maxItems: "Maximum items",
  experimentKey: "Experiment",
  tone: "Tone",
  title: "Title",
  surveyKey: "Survey",
  label: "Label",
  tiers: "Progress bar tiers",
  showSubscriptionToggle: "Subscription toggle",
  description: "Description",
  variantId: "Variant",
  defaultEnabled: "Enabled by default",
  allowSubscriptionUpgrade: "Subscription upgrade",
  steps: "Funnel steps",
  quantityBreakTiers: "Quantity breaks",
  cartTransformBundles: "Bundles",
  slug: "Page path",
  cmsDocumentRef: "CMS document",
  mdxBlocksRef: "MDX blocks",
  offerBindings: "Offer slots",
  brandKit: "Theme & brand styling",
  excludedVariantIds: "Excluded variants",
  excludedTags: "Excluded tags",
  requiredProductIds: "Required products",
  requiredVariantIds: "Required variants",
  requiredTags: "Required tags",
  autoRemoveOrphan: "Auto-remove orphan",
  customAttributes: "Custom line attributes",
  sellingPlanGroupKey: "Selling plan group",
  sellingPlanId: "Selling plan",
  attributeBinding: "Line attribute rules",
  flowBindings: "Configurator links",
  name: "Name",
  maxResults: "Maximum recommendations",
  rules: "Rules",
  fallbackAction: "Fallback offer",
  version: "Ruleset version",
  status: "Status",
  variants: "Traffic split",
  guardrails: "Promotion checks",
  winnerVariantKey: "Winning version",
};
/** Settings that only appear inside a tier, step, offer slot or targeting rule. */
const partLabels: Readonly<Record<string, string>> = {
  ...fieldLabels,
  completedLabel: "Completed label",
  giftVariantId: "Gift variant",
  discountPercent: "Percent off",
  discountCents: "Amount off",
  timerSeconds: "Timer in seconds",
  acceptNextStepKey: "Next step after accepting",
  declineNextStepKey: "Next step after declining",
  utmSources: "UTM sources",
  utmCampaigns: "UTM campaigns",
  countries: "Countries",
  customerTags: "Customer tags",
};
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

/** Each option with its key, which stays the same when the label changes. */
const optionList = (value: unknown) =>
  objects(value)
    .map((option) => `${str(option["label"])} (${str(option["key"])})`)
    .join(", ");

const followUpList = (value: unknown) =>
  objects(value)
    .map((followUp) =>
      [
        `${str(followUp["prompt"])} (after ${str(followUp["parentOptionKey"])})`,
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
      return `${str(variantKey)} ${String(weight)}%${notes.length ? ` (${notes.join(", ")})` : ""}`;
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

function fieldValue(domain: DraftDomain, field: string, value: unknown, currency?: string) {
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
      if (field === "followUpQuestions") return followUpList(value);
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
    <details className="technical">
      <summary>View full live and draft values</summary>
      <h4>Live store value</h4>
      <pre>{live}</pre>
      <h4>Your draft value</h4>
      <pre>{draft}</pre>
    </details>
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
              )}
              draft={fieldValue(
                domain,
                field,
                draftValue[field],
                shared ? mineCurrency : entryCurrency(draftValue),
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
  conflict,
  liveCurrency,
  mineCurrency,
  onChoose,
  onEdit,
}: {
  conflict: FieldConflict;
  liveCurrency: string | undefined;
  mineCurrency: string | undefined;
  onChoose: (choice: ConflictChoice) => void;
  /** Leaves the review to edit the entry instead. */
  onEdit: () => void;
}) {
  const { domain, key, field, liveValue, draftValue, collidingKey, blocked } = conflict;
  // There is nothing left to edit once a winner was promoted.
  const editable = !(domain === "experiments" && isObject(liveValue) && isConcluded(liveValue));
  const whole = field === WHOLE_ENTRY;
  const label = whole ? wholeLabels[domain] : (fieldLabels[field] ?? field);
  return (
    <div className="entry" role="group" aria-label={`${label} of ${key}`}>
      <h3>{label}</h3>
      <p>
        <code>{key}</code>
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
              ? fieldValue(domain, field, liveValue, liveCurrency)
              : `Used by landing page ${collidingKey} (${str(draftValue)})`
          }
          draft={fieldValue(domain, field, draftValue, mineCurrency)}
        />
      )}
      {domain === "rulesets" && (field === "rules" || field === "fallbackAction") && (
        <FullValues
          live={JSON.stringify(liveValue, null, 2) ?? "not set"}
          draft={JSON.stringify(draftValue, null, 2) ?? "not set"}
        />
      )}
      {collidingKey === undefined && blocked === undefined ? (
        <div className="actions">
          <Button variant="secondary" onClick={() => onChoose("draft")}>
            Keep my edit
          </Button>
          <Button variant="secondary" onClick={() => onChoose("live")}>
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
            <Button variant="secondary" onClick={() => onChoose("live")}>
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
function ReviewDialog({
  workspace,
  draft,
  onClose,
  onDiscard,
  onPublished,
}: {
  workspace: DraftWorkspace;
  draft: WorkspaceDraft;
  onClose: () => void;
  onDiscard: () => void;
  onPublished: (message: string) => void;
}) {
  const { advance } = useDraftStore();
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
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
      ? ({ step: "ready", plan: result.plan, candidate } as const)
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
      onPublished(`Nothing left to publish. Version ${fresh.version} is current.`);
      return;
    }
    advance(scope, fresh, () => result.draft);
    void review(result.draft, fresh);
  }

  async function apply(ready: Extract<Phase, { step: "ready" | "applying" }>) {
    if (!applyEnabled || !ready.plan.hasChanges) return;
    setPhase({ ...ready, step: "applying" });
    const tracked = { version: draft.baseVersion, digest: draft.baseDigest };
    const { candidate } = ready;
    const { outcome, conflict } = await publishProfile(
      JSON.stringify(candidate),
      tracked,
      tenantId,
    );
    if (outcome.ok) {
      advance(scope, { ...outcome.tracked, profile: candidate }, (current) =>
        withoutPublished(current, candidate),
      );
      onPublished(outcome.message);
    } else if (conflict) void run((signal) => recover(draft, signal));
    else setPhase({ step: "error", message: outcome.message });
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
    const changed = `This store changed while you were editing (now at version ${fresh.version}).`;
    return conflicts.length
      ? `${changed} Choose which value to keep for each setting changed in both places.`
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
  const reviewed = phase.step === "ready" || applying ? phase : null;
  const discard = (
    <Button variant="secondary" disabled={applying} onClick={onDiscard}>
      Discard draft
    </Button>
  );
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
        <h2 id={title}>Review and publish</h2>
        <Button variant="secondary" disabled={applying} onClick={onClose}>
          Close
        </Button>
      </div>
      <p className="muted">
        {workspace.shopDomain ?? "Sample workspace"}
        <Sep />
        Version {workspace.version}
      </p>
      <div role="status">
        {phase.step === "planning" && <p>Checking your changes...</p>}
        {applying && <p>Applying changes...</p>}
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
          <PlanChanges changes={reviewed.plan.changes} draft={reviewed.candidate} />
          {!applyEnabled && (
            <p className="muted">
              {scope === "sample"
                ? "Apply is unavailable in preview. Connect a live store to publish changes."
                : "Apply is disabled in this environment."}
            </p>
          )}
          <details className="technical">
            <summary>Technical details</summary>
            <h3>Proposed SHA-256</h3>
            <code className="digest">{reviewed.plan.desiredDigest}</code>
          </details>
        </>
      )}
      {phase.step === "drift" &&
        phase.conflicts.map((conflict) => (
          <Conflict
            key={conflictId(conflict)}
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
      <div className="actions">
        {reviewed && (
          <Button
            variant="primary"
            disabled={applying || !applyEnabled || !reviewed.plan.hasChanges}
            onClick={() => void apply(reviewed)}
          >
            Apply {countChanges(count)}
          </Button>
        )}
        {phase.step === "drift" && !phase.conflicts.length && (
          <Button variant="primary" onClick={() => reapply(phase.fresh, phase.choices)}>
            Reapply my edits
          </Button>
        )}
        {phase.step === "error" && (
          <Button variant="primary" onClick={() => void run((signal) => recover(draft, signal))}>
            Try again
          </Button>
        )}
        {discard}
      </div>
    </dialog>
  );
}

function SaveBar({
  workspace,
  draft,
  notice,
  onNotice,
}: {
  workspace: DraftWorkspace;
  draft: WorkspaceDraft | null;
  notice: string | null;
  onNotice: (message: string | null) => void;
}) {
  const { update } = useDraftStore();
  const { queryEmbedded } = useContext(EmbeddedContext);
  const router = useRouter();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const count = allStagedEdits(draft).length;

  function discard() {
    setOpen(false);
    update(workspace.scope, () => null);
    // An open editor may be showing an entry that only existed in the draft.
    router.push(withEmbeddedQuery(pathname, queryEmbedded));
  }

  return (
    <section className="save-bar" aria-label="Draft changes">
      <div role="status">
        {draft ? (
          <>
            <strong>
              {count} draft {count === 1 ? "change" : "changes"}
            </strong>
            {workspace.shopDomain && <span className="muted">{workspace.shopDomain}</span>}
            {workspace.version > draft.baseVersion && (
              <span className="muted">
                The store is now at version {workspace.version}. Review checks your edits against
                it.
              </span>
            )}
          </>
        ) : (
          notice
        )}
      </div>
      <div className="actions">
        {draft ? (
          <>
            <Button variant="secondary" onClick={discard}>
              Discard
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                onNotice(null);
                setOpen(true);
              }}
            >
              Review and publish
            </Button>
          </>
        ) : (
          <Button variant="secondary" onClick={() => onNotice(null)}>
            Dismiss
          </Button>
        )}
      </div>
      {open && draft && (
        <ReviewDialog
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
    </section>
  );
}

/** The contextual save bar. Renders nothing until the page's own workspace has staged changes. */
export function DraftBar() {
  const { workspace, draft } = useDraftStore();
  const [notice, setNotice] = useState<{ scope: string; message: string } | null>(null);
  if (!workspace?.saveBar) return null;
  const { scope } = workspace;
  const message = notice?.scope === scope ? notice.message : null;
  if (!draft && !message) return null;
  return (
    <SaveBar
      key={scope}
      workspace={workspace}
      draft={draft}
      notice={message}
      onNotice={(next) => setNotice(next === null ? null : { scope, message: next })}
    />
  );
}
