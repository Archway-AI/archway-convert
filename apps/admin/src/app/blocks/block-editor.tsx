"use client";
import { ProductField } from "../config/product-field";
import {
  blockAdvancedSettings,
  blockDefaults,
  blockFormFromEntry,
  blockTones,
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
import { Card } from "@archwayai/ui/ui";
import { PlacementSlot, Choice, Text, Toggle } from "../config/form-fields";
import { fail, objects, str, uniqueKey, type Json } from "../config/promo-builder";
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

function missingSurvey(form: BlockForm, profile: Json) {
  return (
    form.blockType === "survey_card" &&
    !surveysOf(profile).some((item) => item["key"] === form.surveyKey)
  );
}

const blockKind: EntryKind<BlockForm> = {
  domain: "blocks",
  noun: "block",
  listLabel: "Blocks",
  listHref: "/blocks",
  editHref: blockEditHref,
  entriesOf: blocksOf,
  build: (existing, form, base, profile) =>
    missingSurvey(form, profile)
      ? fail("Choose an available survey.")
      : buildBlockEntry(existing, form, base),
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
    <>
      <div className="between card-heading">
        <h2>Block</h2>
        <Toggle
          label={(form.enabled ?? true) ? "On" : "Off"}
          checked={form.enabled}
          onChange={set("enabled")}
        />
      </div>

      <div className="row">
        {creating ? (
          <Choice
            label="Kind"
            value={blockType}
            options={blockTypes}
            onChange={(next) => change(typeDefaults(next))}
          />
        ) : (
          <Choice
            disabled
            label="Kind"
            value={blockType}
            options={blockTypes}
            onChange={() => {}}
          />
        )}
        <Text
          label="Display order"
          type="number"
          value={form.displayOrder}
          onChange={set("displayOrder")}
        />
      </div>
      <div className="row">
        <Choice
          label="Location"
          value={surface}
          options={surfacesForType(blockType).map(
            ([value, label]) =>
              [
                value,
                value === "post_purchase" ? "After payment" : value === "cart" ? "Cart" : label,
              ] as const,
          )}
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
        <PlacementSlot
          cart={surface === "cart"}
          slots={[
            defaultSlotForType(blockType, surface),
            ...blocksOf(profile)
              .filter((b) => b["surface"] === surface)
              .map((b) => str(b["slot"]))
              .filter(Boolean),
          ]}
          value={form.slot}
          onChange={set("slot")}
        />
      </div>
    </>
  );
}

function RuleSetField({ profile, form, set }: Fields) {
  return (
    <Choice
      label="Rule set"
      value={form.rulesetKey}
      options={entryOptions(rulesetOptions(profile), form.rulesetKey, "None")}
      onChange={set("rulesetKey")}
    />
  );
}

function OfferFields({ form, set, current }: Fields) {
  return (
    <div className={form.blockType === "smart_cart_addon" ? "block-stack" : "row"}>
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
        label={hasBundleAmounts(current) ? "Currency" : "Currency (optional)"}
        placeholder={hasBundleAmounts(current) ? "3-letter code" : "USD"}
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

function TierFields({ form, set, profile }: Fields) {
  return (
    <>
      <div>
        <Text
          label="Currency"
          placeholder="3-letter code"
          value={form.currencyCode}
          onChange={set("currencyCode")}
        />
      </div>
      <RowList
        legend="Tiers"
        rowTitle={(tier) => tier.label}
        note="Add up to five tiers."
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
              currency={/^[A-Z]{3}$/.test(form.currencyCode) ? form.currencyCode : undefined}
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
              <ProductField
                profile={profile}
                productLabel="Gift product"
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
                currency={/^[A-Z]{3}$/.test(form.currencyCode) ? form.currencyCode : undefined}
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
      note="Add up to five steps."
      noun="step"
      rows={form.steps}
      blank={newStep}
      max={MAX_ROWS}
      onChange={set("steps")}
    >
      {(step, change) => (
        <>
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
            label="Rule set"
            value={step.rulesetKey}
            options={entryOptions(rulesets, step.rulesetKey, "None")}
            onChange={(rulesetKey) => change({ rulesetKey })}
          />
          <ProductField
            profile={profile}
            optional={!!step.rulesetKey}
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
        <div className="block-stack">
          <Choice label="Tone" value={form.tone} options={blockTones} onChange={set("tone")} />
          <Text label="Title" value={form.title} onChange={set("title")} />
          <Text label="Body" value={form.body} onChange={set("body")} />
        </div>
      );
    case "survey_card":
      return (
        <div className="block-stack block-survey">
          <Choice
            label="Survey"
            error={missingSurvey(form, profile) ? "Choose an available survey." : undefined}
            value={form.surveyKey}
            options={entryOptions(
              surveysOf(profile).map((survey) => [
                str(survey["key"]),
                str(survey["prompt"]) || str(survey["key"]),
              ]),
              form.surveyKey,
              (!form.surveyKey &&
                str(
                  surveysOf(profile).find(
                    (survey) => survey["key"] === props.current?.["surveyKey"],
                  )?.["prompt"],
                )) ||
                "Choose a survey",
            )}
            onChange={set("surveyKey")}
          />
        </div>
      );
    case "control_holdout":
      return (
        <div className="block-stack">
          <RuleSetField {...props} />
          <ExperimentField {...props} />
          <Text label="Label (optional)" value={form.label} onChange={set("label")} />
        </div>
      );
    case "smart_cart_progress_bar":
      return (
        <>
          <RuleSetField {...props} />
          <TierFields {...props} />
        </>
      );
    case "post_purchase_funnel":
      return <StepFields {...props} />;
    case "smart_cart_addon":
      return (
        <>
          <div className="block-stack">
            <Text
              label="Heading"
              error={form.heading.trim() ? undefined : "Enter an offer heading."}
              value={form.heading}
              onChange={set("heading")}
            />
            <Text
              label="Description (optional)"
              value={form.description}
              onChange={set("description")}
            />
            <ProductField profile={profile} value={form.variantId} onChange={set("variantId")} />
            <Text label="Button label" value={form.ctaLabel} onChange={set("ctaLabel")} />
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
          <Text
            label="Heading"
            error={form.heading.trim() ? undefined : "Enter an offer heading."}
            value={form.heading}
            onChange={set("heading")}
          />
          <Text label="Button label" value={form.ctaLabel} onChange={set("ctaLabel")} />
          <div className="row">
            <RuleSetField {...props} />
            <Text
              label="Most products"
              type="number"
              value={form.maxItems}
              onChange={set("maxItems")}
            />
          </div>
          {form.blockType === "upsell_offer" ? (
            <>
              <ExperimentField {...props} />
              <ProductField
                profile={profile}
                featured
                value={form.variantIds}
                onChange={set("variantIds")}
              />
            </>
          ) : null}
          <OfferFields {...props} />
          {form.surface === "thank_you" && (
            <>
              <Choice
                label="When a shopper accepts"
                value={form.mode}
                options={upsellModes}
                onChange={set("mode")}
              />
              <p className="muted">
                Choose Add to this order for an eligible order, or Start a new checkout.{" "}
                {form.mode === "one_click_order_amend"
                  ? "Accepting adds the product to the order they just placed."
                  : "Accepting starts a new checkout."}
              </p>
            </>
          )}
          {form.blockType === "smart_cart_cross_sell" && (
            <div className="subscription-setting">
              <Toggle
                label="Show subscription choice"
                checked={form.showSubscriptionToggle}
                onChange={set("showSubscriptionToggle")}
              />
            </div>
          )}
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
        <Card className="edit-card">
          <PlacementFields {...fields} />
          <TypeFields {...fields} />
          {fields.form.blockType === "smart_cart_addon" &&
            fields.problem === "Enter a variant ID." && (
              <p role="alert" className="field-error">
                {fields.problem}
              </p>
            )}
        </Card>
      )}
      renderTechnical={(fields) => (
        <>
          {fields.form.blockType === "post_purchase_funnel" && (
            <p className="muted">
              Set which step follows an accepted or declined offer in Source JSON.{" "}
              {fields.form.steps
                .map((step) => step.stepKey)
                .filter(Boolean)
                .join(", ")}
            </p>
          )}
          {fields.creating && (
            <Text label="Block key" value={fields.form.key} onChange={fields.set("key")} />
          )}
          <Text label="Placement slot" value={fields.form.slot} onChange={fields.set("slot")} />
          {fields.form.blockType !== "upsell_offer" &&
            fields.form.blockType !== "smart_cart_cross_sell" &&
            fields.form.blockType !== "control_holdout" &&
            fields.form.blockType !== "smart_cart_progress_bar" && <RuleSetField {...fields} />}
        </>
      )}
      renderPreview={(entry, form, profile) => (
        <div>
          <BlockPreview
            missingHeading={
              ["smart_cart_addon", "upsell_offer", "smart_cart_cross_sell"].includes(
                form.blockType,
              ) && !form.heading.trim()
            }
            key={form.blockType}
            entry={previewed(entry, form)}
            profile={profile}
          />
          {missingSurvey(form, profile) &&
          entry["surveyKey"] &&
          surveysOf(profile).some((survey) => survey["key"] === entry["surveyKey"]) ? (
            <p className="muted survey-preview-hint">
              The preview shows the last available survey.
            </p>
          ) : null}
        </div>
      )}
    />
  );
}
