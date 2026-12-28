"use client";
import { BlockPreview } from "../blocks/block-preview";
import { useState } from "react";
import { Button, SidePanel, Card, CardHeader, CardTitle, Facts } from "@archwayai/ui/ui";
import { shortTitle, readBlock } from "../blocks/describe";
import { percentText, standardArms } from "../config/experiment-builder";
import type { Json } from "../config/promo-builder";
import { DevicePreview } from "../device-preview";
import { readLandingPage } from "../landing-pages/describe";
import { findBlock, landingPagesOf } from "../draft-store";
import { SampleSizeCalculator } from "../sample-size-calculator";
import { locationLabel, readExperiment, splitSummary, trafficLabel } from "./describe";

/** What an experiment will do, next to a planner for how much traffic it needs. */
export function ExperimentPreview({
  entry,
  profile,
  invalid,
}: {
  invalid?: boolean;
  entry: Json;
  profile: Json;
}) {
  const [planning, setPlanning] = useState(false);
  const experiment = readExperiment(entry);
  if (!experiment) return null;
  const { variants, guardrails } = experiment;
  const standard = standardArms(entry) !== null;
  const arms = variants.map(({ variantKey, weight, isHoldout, blockKey }) => ({
    variantKey,
    weight,
    holdout: isHoldout === true,
    label: trafficLabel(variants, variantKey),
    blockKey,
  }));
  const treatment = arms.find((arm) => !arm.holdout && arm.blockKey);
  const preview = treatment?.blockKey && findBlock(profile, treatment.blockKey);
  const page =
    !preview && experiment.surface === "landing_page"
      ? landingPagesOf(profile)
          .map((entry) => readLandingPage(entry))
          .find(
            (page) =>
              page?.experimentKey === experiment.key &&
              page.offerBindings.some((binding) => binding.slotKey === experiment.slot),
          )
      : undefined;
  const bound = arms.flatMap(({ variantKey, blockKey, label }) => {
    if (blockKey === undefined) return [];
    const block = readBlock(findBlock(profile, blockKey));
    return [{ variantKey, label, title: block ? shortTitle(block) : blockKey }];
  });
  const count = new Intl.NumberFormat("en-US");
  const {
    minExposuresPerArm: visitors,
    minConversionsPerArm: orders,
    minWinProbability: chance,
  } = guardrails ?? {};
  const checks = [
    ...(visitors === undefined ? [] : [`${count.format(visitors)} visitors per version`]),
    ...(orders === undefined ? [] : [`${count.format(orders)} orders per version`]),
    ...(chance === undefined ? [] : [`${percentText(chance)}% chance to beat comparison`]),
  ];
  return (
    <div className="promo-preview experiment-preview">
      {preview && (
        <BlockPreview
          entry={preview}
          profile={profile}
          title={treatment?.label ?? "Version preview"}
        />
      )}
      {page && (
        <DevicePreview title="Version B" footnote={null}>
          <div className="preview-block">
            <h3>{page.title}</h3>
            <div className="preview-offer-card">
              <span className="preview-image" aria-hidden="true" />
              <span className="muted">Product details unavailable</span>
            </div>
          </div>
        </DevicePreview>
      )}
      {page && <p className="muted">Store theme fonts and colors may differ.</p>}
      <Card aria-label="Experiment summary">
        {invalid && (
          <CardHeader>
            <CardTitle>Last valid preview</CardTitle>
          </CardHeader>
        )}
        <Facts
          items={[
            { label: "Where", value: locationLabel(experiment.surface) },
            { label: "Traffic split", value: splitSummary(experiment).replaceAll("%", "") },
            ...bound
              .filter((arm) => arm.label !== "Comparison group")
              .map(({ label, title }) => ({ label: standard ? "Block" : label, value: title })),
            ...(!bound.length ? [{ label: "Block", value: "None" }] : []),
            {
              label: "Sample size",
              value: (
                <Button variant="secondary" onClick={() => setPlanning(true)}>
                  Plan experiment
                </Button>
              ),
            },
          ]}
        />
        <div className="sr-only">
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
        </div>
        <div className="sr-only">
          {checks.length ? (
            <ul className="changes">
              {checks.map((check) => (
                <li key={check}>At least {check}</li>
              ))}
            </ul>
          ) : (
            <p>Uses store defaults</p>
          )}
        </div>
      </Card>
      {planning && (
        <SidePanel
          title="Sample size calculator"
          onClose={() => setPlanning(false)}
          footer={
            <Button variant="secondary" onClick={() => setPlanning(false)}>
              Close
            </Button>
          }
        >
          <SampleSizeCalculator />
        </SidePanel>
      )}
    </div>
  );
}
