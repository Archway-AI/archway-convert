"use client";
import { parseDecimalMoneyToMinorUnits } from "@archwayai/convert-config/currency";
import { Badge, Button } from "@archwayai/ui/ui";
import { useId, useState, type ReactNode } from "react";
import { formatVariantId } from "../../ids";
import { formatMinorUnits, formatMinorUnitsMoney } from "../../money";
import { formatSlot } from "../../slots";
import { blockSurfaceLabel, blockTones, major, precisionOf } from "../config/block-builder";
import { Choice, Text } from "../config/form-fields";
import { objects, str, type Json } from "../config/promo-builder";
import { DevicePreview } from "../device-preview";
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
  block,
  profile,
}: {
  block: BlockOf<"upsell_offer" | "smart_cart_cross_sell">;
  profile: Json;
}) {
  const [subscribe, setSubscribe] = useState(false);
  const variants = block.blockType === "upsell_offer" ? (block.variantIds ?? []) : [];
  const source = block.rulesetKey && rulesetName(profile, block.rulesetKey);
  const products = variants.length
    ? variants.slice(0, block.maxItems).map((id) => ({ id, name: formatVariantId(id) }))
    : Array.from({ length: block.maxItems }, (_, index) => ({
        id: String(index),
        name: `Sample product ${index + 1}`,
      }));
  return (
    <div className="preview-block">
      <h3>{block.heading}</h3>
      {block.blockType === "upsell_offer" && block.mode === "one_click_order_amend" && (
        <p className="row">
          <Badge tone="accent">One-click order amend</Badge>
        </p>
      )}
      <QuantityBreaks block={block} />
      {!variants.length && (
        <p className="muted">
          {source
            ? `Products chosen by ${source}.`
            : block.blockType === "upsell_offer"
              ? "Choose a ruleset or featured variants to decide which products appear."
              : "Choose a ruleset to decide which products appear."}
        </p>
      )}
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
          <input
            type="checkbox"
            checked={subscribe}
            onChange={(event) => setSubscribe(event.target.checked)}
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
        <input
          type="checkbox"
          checked={chosen.on}
          onChange={(event) => setChosen({ ...chosen, on: event.target.checked })}
        />
        <strong>{block.heading}</strong>
      </label>
      {block.description && <p>{block.description}</p>}
      <p className="muted" title={block.variantId}>
        {formatVariantId(block.variantId)}
      </p>
      <QuantityBreaks block={block} />
      {block.allowSubscriptionUpgrade && (
        <p className="muted">Shoppers can upgrade this to a subscription.</p>
      )}
      {block.ctaLabel && <Button disabled>{block.ctaLabel}</Button>}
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
          ? `${money(next.thresholdCents - subtotal, block.currencyCode)} away from ${next.label}`
          : "All rewards unlocked"}
      </p>
      <progress aria-labelledby={id} max={goal} value={Math.min(subtotal, goal)} />
      <ul>
        {tiers.map((tier) => (
          <li key={tier.thresholdCents} className="between">
            <span>{tier.label}</span>
            <span className="muted">{money(tier.thresholdCents, block.currencyCode)}</span>
          </li>
        ))}
      </ul>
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
      <p className="row">
        {step.discountPercent ? <Badge tone="accent">{step.discountPercent}% off</Badge> : null}
        {step.timerSeconds ? <Badge>Timer: {timer(step.timerSeconds)}</Badge> : null}
      </p>
      <p className="muted" title={step.variantId}>
        {step.variantId
          ? formatVariantId(step.variantId)
          : step.rulesetKey && `Product chosen by ${rulesetName(profile, step.rulesetKey)}`}
      </p>
      <div className="row">
        <Button disabled>Accept offer</Button>
        <Button variant="secondary" disabled>
          Decline
        </Button>
      </div>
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
  subtotal: number;
  stepIndex: number;
}): ReactNode {
  switch (block.blockType) {
    case "callout_banner":
      return (
        <div className="preview-block" data-tone={block.tone}>
          <Badge tone={toneBadges[block.tone]}>
            {blockTones.find(([tone]) => tone === block.tone)?.[1]}
          </Badge>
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
          <h3>{block.label ?? "Control holdout (no offer)"}</h3>
          <p className="muted">
            Shoppers in this group of {str(experiment?.["name"]) || block.experimentKey} see no
            offer.
          </p>
        </div>
      );
    }
    case "smart_cart_progress_bar":
      return <ProgressBar block={block} subtotal={subtotal} />;
    case "smart_cart_addon":
      return <AddOn block={block} />;
    case "post_purchase_funnel":
      return <FunnelStep step={block.steps[stepIndex]!} profile={profile} />;
    default:
      return <ProductOffers block={block} profile={profile} />;
  }
}

/** One block as shoppers meet it. `profile` supplies the surveys, rulesets and experiments it names. */
export function BlockPreview({ entry, profile }: { entry: Json; profile: Json }) {
  const block = readBlock(entry);
  const [chosenStep, setChosenStep] = useState("");
  const [typedSubtotal, setSubtotal] = useState<string | null>(null);

  const steps = block?.blockType === "post_purchase_funnel" ? block.steps : [];
  const stepIndex = Math.max(
    0,
    steps.findIndex(({ stepKey }) => stepKey === chosenStep),
  );
  const bar = block?.blockType === "smart_cart_progress_bar" ? block : null;
  const currencyCode = bar?.currencyCode ?? "";
  // Starts halfway to the first reward, so the bar shows some progress.
  const halfway = bar
    ? Math.floor(Math.min(...bar.tiers.map((tier) => tier.thresholdCents)) / 2)
    : 0;
  const shownSubtotal = typedSubtotal ?? major(halfway, currencyCode);
  // An amount that is still being typed counts as an empty cart.
  const subtotal =
    parseDecimalMoneyToMinorUnits(shownSubtotal.trim(), precisionOf(currencyCode)) ?? 0;

  return (
    <DevicePreview
      title="Block preview"
      notice={
        block?.enabled === false
          ? {
              badge: "Disabled",
              text: "Shoppers will not see this block until you enable it.",
            }
          : undefined
      }
      states={
        bar ? (
          <Text
            label={`Sample cart subtotal (${bar.currencyCode})`}
            type="number"
            value={shownSubtotal}
            onChange={setSubtotal}
          />
        ) : steps.length > 1 ? (
          <Choice
            label="Offer step"
            value={steps[stepIndex]!.stepKey}
            options={steps.map((step, index) => [
              step.stepKey,
              `Step ${index + 1}: ${step.heading}`,
            ])}
            onChange={setChosenStep}
          />
        ) : undefined
      }
      nav={
        block && (
          <div className="preview-nav">
            {blockSurfaceLabel(block.surface)}
            <div className="muted">{formatSlot(block.slot)}</div>
          </div>
        )
      }
    >
      {block && (
        <BlockCard block={block} profile={profile} subtotal={subtotal} stepIndex={stepIndex} />
      )}
    </DevicePreview>
  );
}
