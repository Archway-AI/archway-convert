import { Badge, Card } from "@archwayai/ui/ui";
import {
  FlaskConical,
  ShoppingBag,
  ChartNoAxesCombined,
  MessageSquareText,
  Banknote,
} from "lucide-react";
import Link from "next/link";
import { sample } from "../sample";
import { ciBar, compare, formatP, Metric, SrmCallout } from "../overview";
import { Sep } from "../sep";

/** Synthetic completions and exposures per arm: [control, treatment]. */
const telemetry: Record<string, readonly [readonly [number, number], readonly [number, number]]> = {
  "checkout-pair": [
    [3200, 5000],
    [3390, 5000],
  ],
  "cart-pair": [
    [2400, 4000],
    [2432, 4000],
  ],
  "studio-edit": [
    [1350, 3000],
    [1140, 2400],
  ],
};
const points = (value: number) => (value > 0 ? "+" : "") + value.toFixed(1);
const tones = { Significant: "ok", "SRM warning": "warn", Inconclusive: "neutral" } as const;

export default function Dashboard() {
  const rows = sample.experiments
    .filter((e) => e.status === "running" && telemetry[e.key])
    .map((e) => {
      const control = e.variants.find((v) => v.isHoldout)!;
      const treatment = e.variants.find((v) => !v.isHoldout)!;
      const [a, b] = telemetry[e.key]!;
      const result = compare(a, b, [control.weight, treatment.weight]);
      return { experiment: e, control, treatment, result };
    });
  const checkout = rows.find((row) => row.experiment.key === "checkout-pair")?.result;
  const metrics = [
    ["Active experiments", String(rows.length), FlaskConical, undefined],
    [
      "Checkout completion lift",
      checkout ? points(checkout.lift) + " pp" : null,
      ShoppingBag,
      undefined,
    ],
    ["AOV lift", null, ChartNoAxesCombined, undefined],
    ["Incremental revenue", "$12,480", Banknote, undefined],
    ["Survey response rate", null, MessageSquareText, { href: "/surveys", label: "View surveys" }],
  ] as const;
  return (
    <>
      <div className="between">
        <h1>Overview</h1>
        <Badge>Last 30 days</Badge>
      </div>
      <p className="muted">
        Fieldwork Goods
        <Sep />
        Experiment performance in USD
      </p>
      <div className="metrics">
        {metrics.map(([label, value, Icon, emptyAction]) => (
          <Card key={label}>
            <Icon size={19} />
            <p>{label}</p>
            <Metric value={value} {...(emptyAction ? { emptyAction } : {})} />
          </Card>
        ))}
      </div>
      <Card className="panel experiments">
        <div className="between">
          <h2>Active experiments</h2>
          <Link href="/rulesets">Inspect offers →</Link>
        </div>
        <p className="muted">
          Completion rate by variant
          <Sep />
          Wilson/Newcombe 95% confidence intervals
          <Sep />
          Pooled z-test
        </p>
        <table>
          <thead>
            <tr>
              {[
                "Experiment",
                "Control",
                "Treatment",
                "Lift (pp)",
                "95% CI (pp)",
                "p-value",
                "Result",
              ].map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ experiment, control, treatment, result }) => {
              const bar = ciBar(result.low, result.lift, result.high);
              return (
                <tr key={experiment.key}>
                  <th scope="row">{experiment.name}</th>
                  {(
                    [
                      ["Control", control.variantKey, result.controlRate],
                      ["Treatment", treatment.variantKey, result.treatmentRate],
                    ] as const
                  ).map(([label, variantKey, rate]) => (
                    <td key={label} data-label={label}>
                      <span className="rate">{rate.toFixed(1)}%</span>
                      <code>{variantKey}</code>
                    </td>
                  ))}
                  <td data-label="Lift">{points(result.lift)}</td>
                  <td data-label="95% CI">
                    <span className="range">
                      {points(result.low)} to {points(result.high)}
                    </span>
                    <div className="plot" aria-hidden>
                      <i style={{ left: bar.left + "%", width: bar.width + "%" }} />
                      <b style={{ left: bar.marker + "%" }} />
                    </div>
                  </td>
                  <td data-label="p-value">{formatP(result.pValue)}</td>
                  <td data-label="Result">
                    <Badge tone={tones[result.status]}>{result.status}</Badge>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <SrmCallout
          names={rows
            .filter((row) => row.result.status === "SRM warning")
            .map((row) => row.experiment.name)}
        />
      </Card>
      <p className="muted">
        Lift is measured in percentage points (pp). AOV lift needs per-order revenue variance for a
        Welch t-test, and survey response rate needs impressions. Both show — until they sync.
      </p>
    </>
  );
}
