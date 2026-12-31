import type { LiveOverviewResponse } from "../live-data";
import type { compare } from "../overview";

export type LiveExperiment = LiveOverviewResponse["experiments"][number];

/** One variant compared with its holdout. */
export interface OverviewRow {
  readonly key: string;
  readonly name: string;
  readonly surface: string;
  readonly status: string;
  readonly controlKey: string;
  readonly treatmentKey: string;
  readonly minimumOrders?: number | undefined;
  readonly exposures?: number;
  readonly hasSample: boolean;
  readonly srmWarning: boolean;
  readonly aovLiftCents: number | null;
  readonly result: Omit<ReturnType<typeof compare>, "status"> & { readonly status: string };
  /** What promoting a winner is based on. Sample rows have none. */
  readonly decision: LiveExperiment | null;
}

export const reportRows = (report: LiveOverviewResponse): readonly OverviewRow[] =>
  report.experiments.map((e) => ({
    key: e.experimentKey,
    name: e.name,
    surface: e.surface,
    status: e.status,
    controlKey: e.controlVariantKey,
    treatmentKey: e.treatmentVariantKey,
    hasSample: e.controlExposures > 0 && e.treatmentExposures > 0,
    srmWarning: e.srmWarning,
    aovLiftCents: e.aovLiftCents,
    result: {
      controlRate: e.controlRatePct,
      treatmentRate: e.treatmentRatePct,
      lift: e.liftPp,
      low: e.ciLowPp,
      high: e.ciHighPp,
      pValue: e.pValue,
      status: e.statusLabel,
    },
    decision: e,
  }));
