"use client";
import { parseDecimalMoneyToMinorUnits } from "@archwayai/convert-config/currency";
import { Badge, Button, Checkbox } from "@archwayai/ui/ui";
import { useId, useState, type ReactNode } from "react";
import { formatVariantId } from "../../ids";
import { formatMinorUnits, formatMinorUnitsMoney } from "../../money";
import { formatSlot } from "../../slots";
import { blockSurfaceLabel, blockTones, major, precisionOf } from "../config/block-builder";
import { resolveRulesetCurrency } from "../config/ruleset-currency";
import { Choice, Text } from "../config/form-fields";
import { objects, str, type Json } from "../config/promo-builder";
import { DevicePreview } from "../device-preview";
import { readRuleset } from "../rulesets/describe";
import { previewCart } from "../rulesets/preview";
import { findSurvey } from "../draft-store";
import { readSurvey } from "../surveys/describe";
import { SurveyCard } from "../surveys/survey-preview";
import { readBlock, type Block } from "./describe";

type BlockOf<T extends Block["blockType"]> = Extract<Block, { blockType: T }>;
type OfferBlock = BlockOf<"upsell_offer" | "smart_cart_cross_sell" | "smart_cart_addon">;

const toneBadges = { info: "accent", success: "ok", warning: "warn", neutral: "neutral" } as const;

/** An amount in the block's own currency, or in plain units when it does not name one. */
const money = (minor: number, currencyCode: string | undefined) =>
  currencyCode ? formatMinorUnitsMoney(minor, currencyCode) : formatMinorUnits(minor);

const rulesetName = (profile: Json, key: string) =>
  str(objects(profile["rulesets"]).find((ruleset) => ruleset["id"] === key)?.["name"]) || key;

function QuantityBreaks({ block }: { block: OfferBlock }) {
  const tiers = block.quantityBreakTiers ?? [];
  if (!tiers.length) return null;
  return (
    <p className="row">
      {tiers.map((tier) => (
        <Badge key={tier.minQuantity} tone="accent">
          Buy {tier.minQuantity}+:{" "}
          {"percentOff" in tier
            ? `${tier.percentOff}% off`
            : "fixedCentsOff" in tier
              ? `${money(tier.fixedCentsOff, block.currencyCode)} off each`
              : `${money(tier.fixedUnitPriceCents, block.currencyCode)} each`}
        </Badge>
      ))}
    </p>
  );
}

function ProductOffers({
  subtotal,
  block,
  profile,
}: {
  subtotal: number | undefined;
  block: BlockOf<"upsell_offer" | "smart_cart_cross_sell">;
  profile: Json;
}) {
  const [subscribe, setSubscribe] = useState(false);
  const ruleSet = readRuleset(
    objects(profile["rulesets"]).find((row) => row["id"] === block.rulesetKey),
  );
  const featured = block.blockType === "upsell_offer" ? block.variantIds : undefined;
  const match =
    ruleSet && subtotal !== undefined
      ? previewCart(
          ruleSet,
          1,
          "US",
          undefined,
          subtotal,
          block.currencyCode ?? resolveRulesetCurrency(profile),
        )
      : null;
  const variants = featured?.length
    ? featured
    : (match?.candidates.map((item) => item.variantId) ?? []);
  const source = block.rulesetKey && rulesetName(profile, block.rulesetKey);
  const products = variants
    .slice(0, block.maxItems)
    .map((id) => ({ id, name: formatVariantId(id) }));
  return (
    <div className="preview-block">
      <h3>{block.heading}</h3>
      <QuantityBreaks block={block} />
      {!variants.length && !source && (
        <p className="muted">
          {block.blockType === "upsell_offer"
            ? "Choose a ruleset or featured variants to decide which products appear."
            : "Choose a ruleset to decide which products appear."}
        </p>
      )}
      {ruleSet && !products.length && subtotal === undefined && (
        <p className="muted">Enter a sample cart subtotal to see the products</p>
      )}
      {match && !products.length && <p className="muted">No products for this sample cart.</p>}
      <div className="preview-offers">
        {products.map(({ id, name }) => (
          <div className="preview-offer-card" key={id}>
            <span className="preview-image" aria-hidden="true" />
            <strong>{name}</strong>
            <Button disabled>{block.ctaLabel}</Button>
          </div>
        ))}
      </div>
      {block.blockType === "smart_cart_cross_sell" && block.showSubscriptionToggle && (
        <label className="preview-answer">
          <Checkbox
            checked={subscribe}
            onCheckedChange={(checked) => setSubscribe(checked === true)}
          />
          Subscribe for repeat delivery
        </label>
      )}
    </div>
  );
}

function AddOn({ block }: { block: BlockOf<"smart_cart_addon"> }) {
  // Follows the setting until someone tries the checkbox, and again once the setting changes.
  const [chosen, setChosen] = useState({ from: block.defaultEnabled, on: block.defaultEnabled });
  if (chosen.from !== block.defaultEnabled)
    setChosen({ from: block.defaultEnabled, on: block.defaultEnabled });
  return (
    <div className="preview-block">
      <label className="preview-answer">
        <Checkbox
          checked={chosen.on}
          onCheckedChange={(checked) => setChosen({ ...chosen, on: checked === true })}
        />
        <strong>{block.heading}</strong>
      </label>
      {block.description && <p>{block.description}</p>}

      <QuantityBreaks block={block} />
      {block.allowSubscriptionUpgrade && (
        <p className="muted">Shoppers can upgrade this to a subscription.</p>
      )}
    </div>
  );
}

function ProgressBar({
  block,
  subtotal,
}: {
  block: BlockOf<"smart_cart_progress_bar">;
  /** Minor units of the block's currency. */
  subtotal: number;
}) {
  const id = useId();
  const tiers = block.tiers.toSorted((a, b) => a.thresholdCents - b.thresholdCents);
  const next = tiers.find((tier) => tier.thresholdCents > subtotal);
  const unlocked = tiers.findLast((tier) => tier.thresholdCents <= subtotal);
  const goal = (next ?? tiers.at(-1)!).thresholdCents;
  return (
    <div className="preview-block preview-progress">
      {unlocked && <h3>{unlocked.completedLabel ?? unlocked.label}</h3>}
      <p id={id}>
        {next
          ? `${money(next.thresholdCents - subtotal, block.currencyCode)} ${next.rewardType === "free_shipping" ? "to free shipping" : "away from " + next.label}`
          : "All rewards unlocked"}
      </p>
      <progress aria-labelledby={id} max={goal} value={Math.min(subtotal, goal)} />
    </div>
  );
}

const timer = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

function FunnelStep({
  step,
  profile,
}: {
  step: BlockOf<"post_purchase_funnel">["steps"][number];
  profile: Json;
}) {
  return (
    <div className="preview-block">
      <h3>{step.heading}</h3>
      {step.subheading && <p>{step.subheading}</p>}
      {step.discountPercent ? <Badge tone="accent">{step.discountPercent}% off</Badge> : null}
      {step.timerSeconds ? (
        <p className="muted">Offer time left · {timer(step.timerSeconds)}</p>
      ) : null}
      <p className="muted" title={step.variantId}>
        {step.variantId
          ? formatVariantId(step.variantId)
          : step.rulesetKey && `Product chosen by ${rulesetName(profile, step.rulesetKey)}`}
      </p>
    </div>
  );
}

function BlockCard({
  block,
  profile,
  subtotal,
  stepIndex,
}: {
  block: Block;
  profile: Json;
  subtotal: number | undefined;
  stepIndex: number;
}): ReactNode {
  switch (block.blockType) {
    case "callout_banner":
      return (
        <div className="preview-block" data-tone={block.tone}>
          {block.tone !== "info" && (
            <Badge tone={toneBadges[block.tone]}>
              {blockTones.find(([tone]) => tone === block.tone)?.[1]}
            </Badge>
          )}
          <h3>{block.title}</h3>
          <p>{block.body}</p>
        </div>
      );
    case "survey_card": {
      const survey = readSurvey(findSurvey(profile, block.surveyKey));
      return survey ? (
        <SurveyCard survey={survey} state="before" />
      ) : (
        <p className="warning preview-block">
          No survey uses the key {block.surveyKey}. Choose another survey.
        </p>
      );
    }
    case "control_holdout": {
      const experiment = objects(profile["experiments"]).find(
        ({ key }) => key === block.experimentKey,
      );
      return (
        <div className="preview-block">
          <h3 className="sr-only">{block.label ?? "Comparison group (no offer)"}</h3>
          <p className="muted">
            This group sees no offer.{" "}
            <span className="sr-only">{str(experiment?.["name"]) || block.experimentKey}</span>
          </p>
        </div>
      );
    }
    case "smart_cart_progress_bar":
      return subtotal === undefined ? (
        <p>Enter a sample subtotal to see progress.</p>
      ) : (
        <ProgressBar block={block} subtotal={subtotal} />
      );
    case "smart_cart_addon":
      return <AddOn block={block} />;
    case "post_purchase_funnel":
      return <FunnelStep step={block.steps[stepIndex]!} profile={profile} />;
    default:
      return <ProductOffers subtotal={subtotal} block={block} profile={profile} />;
  }
}

/** One block as shoppers meet it. `profile` supplies the surveys, rulesets and experiments it names. */
export function BlockPreview({
  entry,
  profile,
  title = "Preview",
  missingHeading = false,
}: {
  entry: Json;
  profile: Json;
  title?: string;
  missingHeading?: boolean;
}) {
  const block = readBlock(entry);
  const [chosenStep, setChosenStep] = useState("");
  const [typedSubtotal, setSubtotal] = useState<string | null>(null);

  const steps = block?.blockType === "post_purchase_funnel" ? block.steps : [];
  const stepIndex = Math.max(
    0,
    steps.findIndex(({ stepKey }) => stepKey === chosenStep),
  );
  const bar = block?.blockType === "smart_cart_progress_bar" ? block : null;
  // Only the simulated order can fall back to a single profile currency.
  const currencyCode =
    bar?.currencyCode || str(entry["currencyCode"]) || resolveRulesetCurrency(profile) || "";
  const order =
    title === "Preview" &&
    block &&
    [
      "upsell_offer",
      "smart_cart_cross_sell",
      "smart_cart_addon",
      "smart_cart_progress_bar",
      "control_holdout",
      "callout_banner",
      "post_purchase_funnel",
    ].includes(block.blockType);
  // Starts halfway to the first reward, so the bar shows some progress.
  const halfway = bar
    ? Math.floor(Math.min(...bar.tiers.map((tier) => tier.thresholdCents)) / 2)
    : undefined;
  const shownSubtotal =
    typedSubtotal ??
    (halfway === undefined
      ? currencyCode
        ? currencyCode === "USD"
          ? "92.00"
          : "92"
        : ""
      : major(halfway, currencyCode));
  const subtotal = shownSubtotal.trim()
    ? parseDecimalMoneyToMinorUnits(shownSubtotal.trim(), precisionOf(currencyCode))
    : undefined;

  const subtotalField = (
    <Text
      label={currencyCode ? `Sample cart subtotal (${currencyCode})` : "Sample cart subtotal"}
      currency={currencyCode || undefined}
      value={shownSubtotal}
      onChange={setSubtotal}
    />
  );
  const compareSubtotal =
    order &&
    block.rulesetKey &&
    (block.blockType === "smart_cart_cross_sell" ||
      (block.blockType === "upsell_offer" && !block.variantIds?.length));

  return (
    <DevicePreview
      comparisonControls={compareSubtotal ? subtotalField : null}
      title={
        title === "Preview" && block?.blockType === "control_holdout"
          ? `${blockSurfaceLabel(block.surface)}, ${formatSlot(block.slot)}`
          : title
      }
      notice={
        block?.enabled === false
          ? {
              badge: "Off",
              text: "Shoppers will not see this block until you enable it.",
            }
          : undefined
      }
      statesTitle={order ? "" : undefined}
      states={
        order &&
        ["upsell_offer", "smart_cart_progress_bar", "smart_cart_cross_sell"].includes(
          block.blockType,
        ) ? (
          <>
            {subtotalField}
            {block.rulesetKey && (
              <p className="muted">
                Products are chosen by {rulesetName(profile, block.rulesetKey)}.
              </p>
            )}
            {bar && bar.tiers[0] && (
              <div className="threshold-preview">
                <h3>Separate example at {money(bar.tiers[0].thresholdCents, bar.currencyCode)}</h3>
                <progress value={1} max={1} aria-label="At the threshold" />
                <p>{bar.tiers[0].completedLabel || bar.tiers[0].label + " unlocked"}</p>
              </div>
            )}
          </>
        ) : undefined
      }
      beforeCanvas={
        steps.length > 0 ? (
          <Choice
            label="Offer step"
            value={steps[stepIndex]!.stepKey}
            options={steps.map((step, index) => [step.stepKey, `Step ${index + 1}`])}
            onChange={setChosenStep}
          />
        ) : undefined
      }
      nav={
        title !== "Preview" ? undefined : order ? (
          <div className="preview-nav order-summary">
            Your order
            {subtotal !== undefined && (
              <div className="row">
                <span className="preview-image" />
                <span>
                  Cart item
                  <br />
                  {money(subtotal, currencyCode)}
                </span>
              </div>
            )}
          </div>
        ) : (
          block &&
          block.blockType !== "survey_card" && (
            <div className="preview-nav">
              {blockSurfaceLabel(block.surface)}
              <div className="muted">{formatSlot(block.slot)}</div>
            </div>
          )
        )
      }
    >
      {block && (
        <>
          {" "}
          {missingHeading ? (
            <p className="preview-suppressed muted">Enter an offer heading to see the preview.</p>
          ) : (
            <BlockCard block={block} profile={profile} subtotal={subtotal} stepIndex={stepIndex} />
          )}
          {!missingHeading &&
            order &&
            subtotal !== undefined &&
            block.blockType === "upsell_offer" && (
              <div className="between preview-total">
                <span>Total</span>
                <span>{subtotal !== undefined ? money(subtotal, currencyCode) : "-"}</span>
              </div>
            )}
        </>
      )}
    </DevicePreview>
  );
}
