"use client";
import { Badge } from "@archwayai/ui/ui";
import { blockTitle, readBlock } from "../blocks/describe";
import { percentText, standardArms } from "../config/experiment-builder";
import type { Json } from "../config/promo-builder";
import { findBlock } from "../draft-store";
import { SampleSizeCalculator } from "../sample-size-calculator";
import { placeLabel, readExperiment, statusLabel, statusTone } from "./describe";

const count = new Intl.NumberFormat("en-US");

/** What an experiment will do, next to a planner for how much traffic it needs. */
export function ExperimentPreview({ entry, profile }: { entry: Json; profile: Json }) {
  const experiment = readExperiment(entry);
  if (!experiment) return null;
  const { status, variants, guardrails } = experiment;
  const standard = standardArms(entry) !== null;
  const arms = variants.map(({ variantKey, weight, isHoldout, blockKey }) => ({
    variantKey,
    weight,
    holdout: isHoldout === true,
    label: standard ? (isHoldout ? "Control holdout" : "Variant") : variantKey,
    blockKey,
  }));
  const bound = arms.flatMap(({ variantKey, blockKey }) => {
    if (blockKey === undefined) return [];
    const block = readBlock(findBlock(profile, blockKey));
    return [{ variantKey, blockKey, title: block && blockTitle(block) }];
  });
  const {
    minExposuresPerArm: visitors,
    minConversionsPerArm: orders,
    minWinProbability: chance,
  } = guardrails ?? {};
  const checks = [
    ...(visitors === undefined ? [] : [`${count.format(visitors)} visitors per arm`]),
    ...(orders === undefined ? [] : [`${count.format(orders)} orders per arm`]),
    ...(chance === undefined ? [] : [`${percentText(chance)}% chance to beat control`]),
  ];
  return (
    <div className="promo-preview experiment-preview">
      <section className="panel" aria-labelledby="experiment-preview-title">
        <div className="between">
          <h2 id="experiment-preview-title">Experiment summary</h2>
          <Badge tone={statusTone(status)}>{statusLabel(status)}</Badge>
        </div>
        {status !== "running" && (
          <p className="preview-suppressed">
            <Badge>{statusLabel(status)}</Badge> Shoppers will not be assigned to this experiment
            until you set its status to Running.
          </p>
        )}
        <p>{placeLabel(experiment)}</p>
        {bound.map(({ variantKey, blockKey, title }) => (
          <p key={variantKey}>
            Block for <code>{variantKey}</code>: {title ? `${title} ` : ""}
            <code>{blockKey}</code>
          </p>
        ))}
        <h3>Traffic split</h3>
        <div className="split-bar" aria-hidden="true">
          {arms.map(({ variantKey, weight, holdout }) => (
            <span
              key={variantKey}
              className={holdout ? "split-holdout" : "split-treatment"}
              style={{ flexGrow: weight }}
            />
          ))}
        </div>
        <ul className="split-legend">
          {arms.map(({ variantKey, label, weight, holdout }) => (
            <li key={variantKey}>
              <i className={holdout ? "split-holdout" : "split-treatment"} aria-hidden="true" />
              {label}: {weight}%
            </li>
          ))}
        </ul>
        <h3>Promotion checks</h3>
        {checks.length ? (
          <ul className="changes">
            {checks.map((check) => (
              <li key={check}>At least {check}</li>
            ))}
          </ul>
        ) : (
          <p>Uses store defaults</p>
        )}
      </section>
      <section className="panel" aria-label="Sample size planner">
        <SampleSizeCalculator />
      </section>
    </div>
  );
}
