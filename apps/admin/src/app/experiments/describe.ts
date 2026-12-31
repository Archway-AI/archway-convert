import type { ProfileExperiment } from "@archwayai/convert-config";
import { ExperimentSchema } from "@archwayai/convert-config/schema";
import { formatSlot } from "../../slots";
import { experimentStatuses, surfaces } from "../config/experiment-builder";
import type { Json } from "../config/promo-builder";

export const experimentEditHref = (key: string) => `/experiments/${encodeURIComponent(key)}`;

/** The first candidate that is a complete experiment, with every setting it leaves out filled in. */
export function readExperiment(
  ...candidates: readonly (Json | undefined)[]
): ProfileExperiment | null {
  for (const candidate of candidates) {
    const parsed = ExperimentSchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return null;
}

const labelIn = (labels: readonly (readonly [string, string])[], value: string) =>
  labels.find(([known]) => known === value)?.[1] ?? value;
export const statusLabel = (status: string) => labelIn(experimentStatuses, status);
export const locationLabel = (surface: string) => labelIn(surfaces, surface);

/** "Checkout, after items". Some slot names already start with their location. */
export function placeLabel({ surface, slot }: ProfileExperiment) {
  const place = locationLabel(surface);
  const at = formatSlot(slot);
  return at.startsWith(place) ? at : `${place}, ${at.charAt(0).toLowerCase()}${at.slice(1)}`;
}

export const statusTone = (status: string) =>
  status === "running" ? "ok" : status === "paused" ? "warn" : "idle";

/** How visitors are shared out, holdout first when it is saved first, such as "50% / 50%". */
export const splitSummary = ({ variants }: ProfileExperiment) =>
  variants.map(({ weight }) => `${weight}%`).join(" / ");

export function trafficLabel(variants: ProfileExperiment["variants"], key: string) {
  const index = variants.filter((v) => !v.isHoldout).findIndex((v) => v.variantKey === key);
  return index < 0 ? "Comparison group" : "Version " + String.fromCharCode(66 + index);
}

export const versionName = (key: string) =>
  key === "treatment" ? "Version B" : key === "control_holdout" ? "Comparison group" : key;
