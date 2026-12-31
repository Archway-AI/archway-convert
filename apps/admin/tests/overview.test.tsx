import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { compare, ExperimentInterval, formatP, Metric, SrmCallout } from "../src/overview";

it("offers the given recovery action when missing and preserves a measured zero", () => {
  const missing = renderToStaticMarkup(
    <Metric value={null} emptyAction={{ href: "/surveys", label: "View surveys" }} />,
  );
  expect(missing).toContain(">-<");
  expect(missing).toContain('href="/surveys"');
  expect(missing).toContain("View surveys");
  expect(missing).not.toContain("0%");
  expect(renderToStaticMarkup(<Metric value={null} />)).not.toContain("<a");
  const zero = renderToStaticMarkup(<Metric value="0%" />);
  expect(zero).toContain("0%");
  expect(zero).toContain('data-kpi=""');
});

it("compares balanced arms in percentage points using a Newcombe interval", () => {
  const result = compare([500, 1000], [600, 1000]);
  expect(result.lift).toBeCloseTo(10);
  expect(result.low).toBeCloseTo(5.64, 1);
  expect(result.high).toBeCloseTo(14.31, 1);
  expect(result.status).toBe("Significant");
  expect(result.pValue).toBeLessThan(0.0001);
  expect(compare([500, 1000], [501, 1000]).status).toBe("Inconclusive");
  expect(compare([500, 1000], [501, 1000]).pValue).toBeCloseTo(0.964, 2);
});

it("matches the kernel's pooled two-proportion p-value", () => {
  // crates/convert-kernel conversion_uses_pooled_test_and_newcombe_interval
  expect(compare([100, 1000], [150, 1000]).pValue).toBeCloseTo(0.000723232716430194, 6);
});

it("withholds significance when a 50/50 split has a sample ratio mismatch", () => {
  expect(compare([500, 1000], [300, 400]).status).toBe("Traffic mismatch");
});

it("uses each variant's weight for the expected split", () => {
  expect(compare([0, 80], [0, 20]).status).toBe("Traffic mismatch");
  expect(compare([0, 80], [0, 20], [80, 20]).status).not.toBe("Traffic mismatch");
  expect(compare([0, 50], [0, 50], [80, 20]).status).toBe("Traffic mismatch");
});

it("never produces NaN for a dead arm and flags it as SRM", () => {
  const dead = compare([500, 10000], [0, 0]);
  for (const value of Object.values(dead))
    if (typeof value === "number") expect(Number.isFinite(value)).toBe(true);
  expect(dead.treatmentRate).toBe(0);
  expect(dead.status).toBe("Traffic mismatch");
  const empty = compare([0, 0], [0, 0]);
  expect(empty).toMatchObject({
    controlRate: 0,
    treatmentRate: 0,
    lift: 0,
    status: "Inconclusive",
  });
  expect(Number.isFinite(empty.low) && Number.isFinite(empty.high)).toBe(true);
});

it("formats p-values honestly", () => {
  expect(formatP(0.0000123)).toBe("< 0.001");
  expect(formatP(0.0421)).toBe("0.042");
  expect(formatP(1)).toBe("1.000");
  expect(formatP(null)).toBe("-");
});

it("keeps confidence bars inside the plot", () => {
  for (const [low, lift, high] of [
    [-40, 0, 40],
    [-200, -100, 300],
    [1, 2, 3],
  ] as const) {
    const html = renderToStaticMarkup(
      <ExperimentInterval low={low} lift={lift} high={high} extent={8} />,
    );
    const positions = Array.from(html.matchAll(/(?:left|width):([\d.]+)%/g), (match) =>
      Number(match[1]),
    );
    expect(positions).toHaveLength(3);
    const [left, width, marker] = positions;
    expect(left).toBeGreaterThanOrEqual(0);
    expect(left! + width!).toBeLessThanOrEqual(100);
    expect(marker).toBeGreaterThanOrEqual(0);
    expect(marker).toBeLessThanOrEqual(100);
  }
  const centered = renderToStaticMarkup(
    <ExperimentInterval low={-1} lift={0} high={1} extent={8} />,
  );
  expect(centered).toContain("Low -1.0 pts, middle 0.0 pts, high +1.0 pts. Zero at center.");
  expect(centered).toContain('style="left:50%"');
});

it("names every experiment with SRM and stays silent otherwise", () => {
  expect(renderToStaticMarkup(<SrmCallout names={[]} />)).toBe("");
  const html = renderToStaticMarkup(<SrmCallout names={["Cart pairs", "Studio collection"]} />);
  expect(html).toContain("Cart pairs and Studio collection");
});
