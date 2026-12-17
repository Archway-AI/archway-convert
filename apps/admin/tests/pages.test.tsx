import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup as render } from "react-dom/server";
import Dashboard from "../src/app/page";
import Blocks from "../src/app/blocks/page";
import Promos from "../src/app/promos/page";
import Surveys from "../src/app/surveys/page";
import { SurveyPanels } from "../src/app/surveys/survey-panels";
import Landing from "../src/app/landing-pages/page";
import { LandingPage } from "../src/app/landing-pages/landing-page";
import Rulesets from "../src/app/rulesets/page";
import { sample } from "../src/sample";

beforeEach(() => {
  vi.stubEnv("CONVERT_API_URL", undefined);
  vi.stubEnv("CONVERT_CONFIG_APPLY_URL", undefined);
  vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const pages = { Dashboard, Blocks, Promos, Surveys, Landing, Rulesets };
const text = (html: string) => html.replace(/<[^>]+>/g, "");

it("compares each active experiment with a holdout", async () => {
  const html = render(await Dashboard());
  expect(html.match(/control_holdout/g)).toHaveLength(3);
  expect(html).toContain("SRM warning");
  expect(html).toContain("64.0%");
  expect(html).toContain("67.8%");
  expect(html).toContain("Wilson/Newcombe");
  expect(html).toContain("p-value");
  expect(html.match(/data-kpi=""/g)).toHaveLength(5);
});

it("derives the SRM callout from the experiments that tripped it", async () => {
  const html = render(await Dashboard());
  expect(text(html)).toContain("Sample ratio mismatch (SRM) in Studio collection.");
  expect(text(html)).not.toMatch(/SRM\) in [^.]*(Checkout pairings|Smart Cart)/);
});

it("reports AOV honestly until revenue variance syncs", async () => {
  expect(text(render(await Dashboard()))).not.toContain("+6.2%");
});

it("marks declarative slots and covers the purchase journey", async () => {
  const html = render(await Blocks());
  for (const label of [
    "PCI-safe",
    "Checkout",
    "Thank you",
    "Order status",
    "Smart Cart",
    "Post-purchase",
    "survey_card",
  ])
    expect(html).toContain(label);
  expect(html).toMatch(/<span>Slot<\/span>\s*<code>after_items<\/code>/);
});

it("shows only aggregated attribution and its destination", async () => {
  const html = render(await Surveys());
  for (const label of ["archway_convert.attribution_source", "Other", "Search", "42%"])
    expect(html).toContain(label);
});

it("omits the Other channel when the survey disallows it and rounds shares", () => {
  const [survey] = sample.surveys;
  const html = render(
    <SurveyPanels survey={{ ...survey!, allowOther: false }} counts={[1, 1, 1, 0]} />,
  );
  expect(text(html)).not.toMatch(/\bOther\s*\d/);
  expect(html).toContain("33%");
  expect(html).not.toMatch(/33\.3/);
});

it("connects documents to targeted offers and test traffic", async () => {
  const html = render(await Landing());
  for (const label of [
    "studio/tableware",
    "collections/studio",
    "winter-studio",
    "stoneware-mug",
    "50%",
    "running",
  ])
    expect(html).toContain(label);
  expect(html).toMatch(/data-tone="ok"[^>]*>Live</);
});

it("shows drafts neutrally and empty targeting or splits as a dash", () => {
  const [page] = sample.landingPages;
  const html = render(
    <LandingPage
      page={{ ...page!, enabled: false, targeting: {}, experimentKey: undefined }}
      experiments={[]}
      domain="example.com"
    />,
  );
  expect(html).toMatch(/data-tone="neutral"[^>]*>Draft</);
  expect(text(html)).toContain("UTM sources · —");
  expect(text(html)).toContain("Countries · —");
  expect(text(html)).toContain("Split test · —");
});

it("tones ruleset status like blocks and surveys", async () => {
  const html = render(await Rulesets());
  expect(html).toMatch(/data-tone="ok"[^>]*>Enabled</);
  expect(html).toMatch(/data-tone="neutral"[^>]*>Disabled</);
});

it("spaces every interpunct", async () => {
  for (const [name, Page] of Object.entries(pages)) {
    const html = render(await Page());
    expect(text(html), name).not.toMatch(/\S·|·\S/);
    expect(html.replaceAll('<span class="sep"> · </span>', ""), name).not.toContain("·");
  }
});

it("shows the fixed countdown ending at its deadline without disabling the bar", async () => {
  const deadline = Date.parse("2027-01-11T00:00:00Z");
  using clock = vi.spyOn(Date, "now").mockReturnValue(deadline - 1);
  const preview = render(await Promos())
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
  expect(preview).toContain("Smart Bar Enabled studio-weekend-shipping");
  expect(preview).toContain("Countdown · Fixed (Active)");
  expect(preview).toContain("Experiment · studio-edit · running");
  expect(preview).toContain("Overlay Disabled tableware-restock");
  clock.mockReturnValue(deadline);
  const ended = text(render(await Promos()));
  expect(ended).toContain("Countdown · Fixed (Ended)");
  expect(ended).toContain("Enabled");
});
