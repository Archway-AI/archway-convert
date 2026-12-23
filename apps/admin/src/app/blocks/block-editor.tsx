"use client";
import {
  blockAdvancedSettings,
  blockDefaults,
  blockFormFromEntry,
  blockTones,
  blockTypeLabel,
  blockTypes,
  buildBlockEntry,
  defaultSlotForType,
  hasAdvancedBreaks,
  hasBundleAmounts,
  MAX_ROWS,
  newStep,
  newTier,
  rewardTypes,
  surfacesForType,
  typeDefaults,
  upsellModes,
  type BlockForm,
} from "../config/block-builder";
import { Choice, Text, Toggle } from "../config/form-fields";
import { objects, str, uniqueKey, type Json } from "../config/promo-builder";
import { blocksOf, surveysOf } from "../draft-store";
import {
  EntryEditor,
  entryOptions,
  experimentOptions,
  RowList,
  rulesetOptions,
  type EntryKind,
  type FieldsProps,
  type Workspace,
} from "../entry-editor";
import { BlockPreview } from "./block-preview";
import { blockEditHref } from "./describe";

const blockKind: EntryKind<BlockForm> = {
  domain: "blocks",
  noun: "block",
  listLabel: "Blocks",
  listHref: "/blocks",
  editHref: blockEditHref,
  entriesOf: blocksOf,
  build: buildBlockEntry,
  fromEntry: blockFormFromEntry,
  advanced: blockAdvancedSettings,
  blank: (entries) => ({
    ...blockDefaults,
    key: uniqueKey(
      blockDefaults.key,
      entries.map((entry) => str(entry["key"])),
    ),
  }),
};

type Fields = FieldsProps<BlockForm>;

function PlacementFields({ form, set, change, creating, profile }: Fields) {
  const { blockType, surface } = form;
  return (
    <div className="row">
      <Toggle label="Enabled" checked={form.enabled} onChange={set("enabled")} />
      {creating ? (
        <>
          <Text label="Block key" value={form.key} onChange={set("key")} />
          <Choice
            label="Block type"
            value={blockType}
            options={blockTypes}
            onChange={(next) => change(typeDefaults(next))}
          />
        </>
      ) : (
        <p className="muted">Block type: {blockTypeLabel(blockType)}</p>
      )}
      <Choice
        label="Location"
        value={surface}
        options={surfacesForType(blockType)}
        onChange={(next) =>
          change({
            surface: next,
            ...(next !== "thank_you" && form.mode !== "new_checkout"
              ? { mode: "new_checkout" }
              : {}),
            // A slot someone chose stays. The usual one follows the location.
            ...(form.slot === defaultSlotForType(blockType, surface)
              ? { slot: defaultSlotForType(blockType, next) }
              : {}),
          })
        }
      />
      <Text label="Placement slot" value={form.slot} onChange={set("slot")} />
      <Text
        label="Display order"
        type="number"
        value={form.displayOrder}
        onChange={set("displayOrder")}
      />
      <Choice
        label="Ruleset"
        value={form.rulesetKey}
        options={entryOptions(rulesetOptions(profile), form.rulesetKey, "None")}
        onChange={set("rulesetKey")}
      />
    </div>
  );
}

function OfferFields({ form, set, current }: Fields) {
  return (
    <div className="row">
      {hasAdvancedBreaks(current) ? (
        <p className="muted">
          Quantity breaks use fixed amounts and stay unchanged. Edit them in Source JSON.
        </p>
      ) : (
        <Text
          label="Quantity breaks (optional)"
          placeholder="2:10, 4:15"
          value={form.quantityBreaks}
          onChange={set("quantityBreaks")}
        />
      )}
      <Text
        label={hasBundleAmounts(current) ? "Currency code" : "Currency code (optional)"}
        placeholder="3-letter code"
        value={form.currencyCode}
        onChange={set("currencyCode")}
      />
      {hasBundleAmounts(current) && (
        <p className="muted">
          The saved bundles on this block have fixed prices. Changing the currency applies it to
          those prices without converting them.
        </p>
      )}
    </div>
  );
}

function ExperimentField({ form, set, profile }: Fields) {
  const required = form.blockType === "control_holdout";
  return (
    <Choice
      label={required ? "Experiment" : "Experiment (optional)"}
      value={form.experimentKey}
      options={entryOptions(
        experimentOptions(objects(profile["experiments"])),
        form.experimentKey,
        required ? "Choose an experiment" : "None",
      )}
      onChange={set("experimentKey")}
    />
  );
}

function TierFields({ form, set }: Fields) {
  return (
    <>
      <div className="row">
        <Text
          label="Currency code"
          placeholder="3-letter code"
          value={form.currencyCode}
          onChange={set("currencyCode")}
        />
      </div>
      <RowList
        legend="Tiers"
        note="Amounts are in the currency above."
        noun="tier"
        rows={form.tiers}
        blank={newTier}
        max={MAX_ROWS}
        onChange={set("tiers")}
      >
        {(tier, change) => (
          <>
            <Text
              label="Cart threshold"
              type="number"
              value={tier.threshold}
              onChange={(threshold) => change({ threshold })}
            />
            <Choice
              label="Reward"
              value={tier.rewardType}
              options={rewardTypes}
              onChange={(rewardType) => change({ rewardType })}
            />
            {tier.rewardType === "free_gift" && (
              <Text
                label="Gift variant ID"
                value={tier.giftVariantId}
                onChange={(giftVariantId) => change({ giftVariantId })}
              />
            )}
            {tier.rewardType === "percent_discount" && (
              <Text
                label="Percent off"
                type="number"
                value={tier.discountPercent}
                onChange={(discountPercent) => change({ discountPercent })}
              />
            )}
            {tier.rewardType === "fixed_discount" && (
              <Text
                label="Amount off"
                type="number"
                value={tier.discountAmount}
                onChange={(discountAmount) => change({ discountAmount })}
              />
            )}
            <Text label="Tier label" value={tier.label} onChange={(label) => change({ label })} />
            <Text
              label="Completed label (optional)"
              value={tier.completedLabel}
              onChange={(completedLabel) => change({ completedLabel })}
            />
          </>
        )}
      </RowList>
    </>
  );
}

function StepFields({ form, set, profile }: Fields) {
  const rulesets = rulesetOptions(profile);
  return (
    <RowList
      legend="Offer steps"
      note="Shoppers start at step 1. Set which step follows an accepted or declined offer in Source JSON."
      noun="step"
      rows={form.steps}
      blank={newStep}
      max={MAX_ROWS}
      onChange={set("steps")}
    >
      {(step, change) => (
        <>
          <span className="muted">
            {step.stepKey ? (
              <>
                Key: <code>{step.stepKey}</code>
              </>
            ) : (
              "New step"
            )}
          </span>
          <Text
            label="Step heading"
            value={step.heading}
            onChange={(heading) => change({ heading })}
          />
          <Text
            label="Subheading (optional)"
            value={step.subheading}
            onChange={(subheading) => change({ subheading })}
          />
          <Choice
            label="Step ruleset"
            value={step.rulesetKey}
            options={entryOptions(rulesets, step.rulesetKey, "None")}
            onChange={(rulesetKey) => change({ rulesetKey })}
          />
          <Text
            label={step.rulesetKey ? "Variant ID (optional)" : "Variant ID"}
            value={step.variantId}
            onChange={(variantId) => change({ variantId })}
          />
          <Text
            label="Percent off (optional)"
            type="number"
            value={step.discountPercent}
            onChange={(discountPercent) => change({ discountPercent })}
          />
          <Text
            label="Timer in seconds (optional)"
            type="number"
            value={step.timerSeconds}
            onChange={(timerSeconds) => change({ timerSeconds })}
          />
        </>
      )}
    </RowList>
  );
}

function TypeFields(props: Fields) {
  const { form, set, profile } = props;
  switch (form.blockType) {
    case "callout_banner":
      return (
        <div className="row">
          <Choice label="Tone" value={form.tone} options={blockTones} onChange={set("tone")} />
          <Text label="Title" value={form.title} onChange={set("title")} />
          <Text label="Body" value={form.body} onChange={set("body")} />
        </div>
      );
    case "survey_card":
      return (
        <div className="row">
          <Choice
            label="Survey"
            value={form.surveyKey}
            options={entryOptions(
              surveysOf(profile).map((survey) => [
                str(survey["key"]),
                str(survey["prompt"]) || str(survey["key"]),
              ]),
              form.surveyKey,
              "Choose a survey",
            )}
            onChange={set("surveyKey")}
          />
        </div>
      );
    case "control_holdout":
      return (
        <div className="row">
          <ExperimentField {...props} />
          <Text label="Label (optional)" value={form.label} onChange={set("label")} />
        </div>
      );
    case "smart_cart_progress_bar":
      return <TierFields {...props} />;
    case "post_purchase_funnel":
      return <StepFields {...props} />;
    case "smart_cart_addon":
      return (
        <>
          <div className="row">
            <Text label="Heading" value={form.heading} onChange={set("heading")} />
            <Text
              label="Description (optional)"
              value={form.description}
              onChange={set("description")}
            />
            <Text label="Variant ID" value={form.variantId} onChange={set("variantId")} />
            <Text
              label="Button label (optional)"
              value={form.ctaLabel}
              onChange={set("ctaLabel")}
            />
            <Toggle
              label="Selected by default"
              checked={form.defaultEnabled}
              onChange={set("defaultEnabled")}
            />
            <Toggle
              label="Allow subscription upgrade"
              checked={form.allowSubscriptionUpgrade}
              onChange={set("allowSubscriptionUpgrade")}
            />
          </div>
          <OfferFields {...props} />
        </>
      );
    default:
      return (
        <>
          <div className="row">
            <Text label="Heading" value={form.heading} onChange={set("heading")} />
            <Text label="Button label" value={form.ctaLabel} onChange={set("ctaLabel")} />
            <Text
              label="Maximum items"
              type="number"
              value={form.maxItems}
              onChange={set("maxItems")}
            />
            {form.blockType === "upsell_offer" ? (
              <>
                {form.surface === "thank_you" && (
                  <Choice
                    label="Accept mode"
                    value={form.mode}
                    options={upsellModes}
                    onChange={set("mode")}
                  />
                )}
                <Text
                  label="Featured variant IDs (optional, up to 3)"
                  placeholder="Separate with commas"
                  value={form.variantIds}
                  onChange={set("variantIds")}
                />
                <ExperimentField {...props} />
              </>
            ) : (
              <Toggle
                label="Show subscription toggle"
                checked={form.showSubscriptionToggle}
                onChange={set("showSubscriptionToggle")}
              />
            )}
          </div>
          <OfferFields {...props} />
        </>
      );
  }
}

/** The preview keeps the last complete block, but never one of a type just switched away from. */
const previewed = (entry: Json, form: BlockForm) =>
  entry["blockType"] === form.blockType ? entry : {};

/** The focused editor for one block. A missing `editKey` starts a new one. */
export function BlockEditor(props: {
  editKey: string | undefined;
  workspace: Workspace;
  sample: boolean;
  shopDomain?: string | undefined;
}) {
  return (
    <EntryEditor
      {...props}
      kind={blockKind}
      renderFields={(fields) => (
        <>
          <PlacementFields {...fields} />
          <TypeFields {...fields} />
        </>
      )}
      renderPreview={(entry, form, profile) => (
        <BlockPreview key={form.blockType} entry={previewed(entry, form)} profile={profile} />
      )}
    />
  );
}
