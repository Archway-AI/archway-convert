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
import { placementsByRuleset } from "../src/app/blocks/describe";
import Sandbox from "../src/app/rulesets/sandbox";
import { formatSlot } from "../src/slots";
import { sample } from "../src/sample";

beforeEach(() => {
  vi.stubEnv("CONVERT_API_URL", undefined);
  vi.stubEnv("CONVERT_CONFIG_APPLY_URL", undefined);
  vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const pages = { Dashboard, Blocks, Promos: () => Promos({}), Surveys, Landing, Rulesets };
const text = (html: string) => html.replace(/<[^>]+>/g, "");

it("compares each active experiment with a holdout", async () => {
  const html = render(await Dashboard());
  expect(html.match(/control_holdout/g)).toHaveLength(3);
  expect(html).toContain("Traffic mismatch");
  expect(html).toContain("64.0%");
  expect(html).toContain("67.8%");
  expect(html).toContain("Wilson/Newcombe");
  expect(html).toContain("p-value");
  expect(html.match(/data-kpi=""/g)).toHaveLength(5);
});

it("derives the SRM callout from the experiments that tripped it", async () => {
  const html = render(await Dashboard());
  expect(text(html)).toContain("Traffic split looks uneven in Studio collection.");
  expect(text(html)).not.toMatch(/uneven in [^.]*(Checkout pairings|Smart Cart)/);
});

it("reports AOV honestly until revenue variance syncs", async () => {
  expect(text(render(await Dashboard()))).not.toContain("+6.2%");
});

it("marks declarative slots and covers the purchase journey", async () => {
  const html = render(await Blocks());
  for (const label of [
    "PCI-safe",
    "Checkout",
    "Thank-you page",
    "Order status page",
    "Smart Cart",
    "Post-purchase",
    "survey_card",
  ])
    expect(html).toContain(label);
  expect(html).toMatch(/<span>Slot<\/span>\s*<code>after_items<\/code>/);
});

it("leads blocks with merchant copy and links straight to their ruleset", async () => {
  const html = render(await Blocks());
  for (const title of [
    "Complete the set",
    "Control holdout (no offer)",
    "Stoneware care",
    "Add a matching teapot",
  ])
    expect(html).toContain(`<h3>${title}</h3>`);
  expect(html).toContain('<h3><a href="/surveys">Attribution survey</a></h3>');
  expect(html).toContain("Thank-you page, after details");
  expect(html).toMatch(/<span>Key<\/span>\s*<code>pair<\/code>/);
  expect(html.match(/<details class="technical">/g)).toHaveLength(sample.blocks.length);
  expect(
    html.match(/href="\/rulesets#ruleset-pairings">Ruleset: Tableware pairings</g),
  ).toHaveLength(2);
  const rulesets = render(await Rulesets());
  expect(rulesets).toContain('id="ruleset-pairings"');
  expect(text(rulesets)).toContain("Used in 2 placements: Complete the set, Pairs well with");
  expect(text(rulesets)).toContain("Not used in any placement");
});

const tabs = (html: string) =>
  html.match(/<nav aria-label="Offers views" class="peer-tabs">(.*?)<\/nav>/)?.[1];

it("links placements and rulesets as peer views", async () => {
  const blocks = render(await Blocks());
  expect(tabs(blocks)).toBe(
    '<a aria-current="page" href="/blocks">Placements</a><a href="/rulesets">Rulesets</a>',
  );
  const rulesets = render(await Rulesets());
  expect(tabs(rulesets)).toBe(
    '<a href="/blocks">Placements</a><a aria-current="page" href="/rulesets">Rulesets</a>',
  );
  // The live check calls the store, so the sample preview never offers it.
  expect(rulesets).not.toContain("Run live check");
});

it("counts rulesets used by post-purchase steps and survives odd ruleset ids", () => {
  const funnel = sample.blocks.find((b) => b.blockType === "post_purchase_funnel")!;
  const steps = ["constructor", "constructor", "tea"].map((rulesetKey, i) => ({
    stepKey: "s" + i,
    heading: "Step " + i,
    rulesetKey,
  }));
  const usage = placementsByRuleset([{ ...funnel, steps }], []);
  const placement = [{ key: "final-offer", label: "Step 0", href: "/blocks" }];
  expect(Object.entries(usage)).toEqual([
    ["constructor", placement],
    ["tea", placement],
  ]);
  const ruleset = { ...sample.rulesets[0]!, id: "constructor" };
  expect(render(<Sandbox rulesets={[ruleset]} />)).toContain("Not used in any placement");
});

it("falls back to the slug for an untitled landing page and links each kind of usage", () => {
  const [page] = sample.landingPages;
  const [block] = sample.blocks.filter((b) => b.rulesetKey === "pairings");
  const usedBy = placementsByRuleset(
    [block!],
    [
      { ...page!, rulesetKey: "pairings" },
      { ...page!, key: "untitled", title: "", slug: "winter-edit", rulesetKey: "pairings" },
      { ...page!, key: "unrelated", title: "Unrelated page" },
    ],
  );
  const html = render(<Sandbox rulesets={[sample.rulesets[0]!]} usedBy={usedBy} />);
  expect(html).toContain('<a href="/blocks">Used in 1 placement</a>: ');
  expect(html).toContain(
    '<a href="/landing-pages">Used in 2 landing pages</a>: The studio collection, winter-edit',
  );
  expect(html).not.toMatch(/Unrelated page|Not used in any placement/);
});

it("formats slots for merchants", () => {
  expect(formatSlot("thank_you_after_details")).toBe("Thank-you page, after details");
  expect(formatSlot("order_status_after_details")).toBe("Order status page, after details");
  expect(formatSlot("after_items")).toBe("After items");
  expect(formatSlot("purchase.checkout.post-purchase.render")).toBe("After checkout");
  expect(formatSlot("thank_you_")).toBe("Thank you ");
});

it("keeps the sample size calculator collapsed on Overview", async () => {
  const html = render(await Dashboard());
  expect(html).toMatch(/<details class="plan-experiment"><summary>Plan experiment<\/summary>/);
  expect(html).toContain("Sample size calculator");
  expect(html).toContain("Smallest relative lift to detect (%)");
  expect(html).toContain("Significance level");
  expect(html).not.toContain("Error margin");
  expect(html).toContain("Tests a move from 4.0% to 4.6% conversion.");
  expect(html).toContain(">Inspect offers</a>");
});

it("marks every preview page as sample data and never shows the sample store as verified", async () => {
  for (const [name, Page] of Object.entries(pages)) {
    const html = render(await Page());
    expect(html, name).toContain("Sample data");
    expect(html, name).not.toContain("Store: ");
    expect(text(html), name).not.toMatch(/[\u2013\u2014]/);
  }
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
  expect(text(html)).toContain("UTM sources · -");
  expect(text(html)).toContain("Countries · -");
  expect(text(html)).toContain("Split test · -");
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
  const preview = render(await Promos({}))
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
  expect(preview).toContain("Promo bar Enabled +1 more message");
  expect(preview).toContain("Countdown · Fixed, active until Jan 11, 2027");
  expect(preview).toContain("Experiment · studio-edit · running");
  expect(preview).toContain("Free shipping on the studio collection Promo bar");
  expect(preview).toContain("Technical details Key: studio-weekend-shipping");
  expect(preview).toContain("Overlay Disabled Triggers · Scroll to 60%");
  expect(preview).toContain("Get the next restock announcement Overlay");
  clock.mockReturnValue(deadline);
  const ended = text(render(await Promos({})));
  expect(ended).toContain("Countdown · Fixed, ended Jan 11, 2027");
  expect(ended).toContain("Enabled");
});

const openOverview = async (searchParams: { edit?: string | string[]; new?: string }) =>
  text(render(await Dashboard({ searchParams: Promise.resolve(searchParams) })));

it("offers in-place editing on every sample experiment and a focused editor by URL", async () => {
  const index = render(await Dashboard());
  for (const { key } of sample.experiments) {
    expect(index).toContain(`href="/?edit=${key}"`);
    for (const action of ["Edit", "Pause", "Duplicate"])
      expect(index).toContain(`aria-label="${action} ${key}"`);
  }
  expect(index).toMatch(/href="\/\?new=1"[^>]*>\+ New experiment<\/a>/);
  expect(index).not.toMatch(/Draft and other experiments|Remove draft|Draft changes/);

  expect(await openOverview({ edit: "checkout-pair" })).toMatch(
    /Overview.*Edit experiment.*checkout-pair/,
  );
  expect(await openOverview({ new: "1" })).toContain("New experiment");
  expect(await openOverview({ edit: ["a", "b"] })).toContain("Checkout pairings");
});

const openPromos = async (query: { edit?: string | string[]; new?: string }) =>
  text(render(await Promos({ searchParams: Promise.resolve(query) })));

it("offers in-place editing on every sample promo and a focused editor by URL", async () => {
  const index = render(await Promos({}));
  for (const key of ["studio-weekend-shipping", "tableware-restock"]) {
    expect(index).toContain(`href="/promos?edit=${key}"`);
    expect(index).toContain(`aria-label="Duplicate ${key}"`);
  }
  expect(index).toMatch(/href="\/promos\?new=1"[^>]*>\+ New promo<\/a>/);

  expect(await openPromos({ edit: "tableware-restock" })).toMatch(
    /Promos.*Edit promo.*tableware-restock/,
  );
  expect(await openPromos({ new: "1" })).toContain("New promo");
  expect(await openPromos({ edit: ["a", "b"] })).toContain("Get the next restock announcement");
});

const openSurveys = async (searchParams: { edit?: string | string[]; new?: string }) =>
  text(render(await Surveys({ searchParams: Promise.resolve(searchParams) })));

it("offers in-place editing on the sample survey and a focused editor by URL", async () => {
  const index = render(await Surveys());
  expect(index).toContain('href="/surveys?edit=discovery"');
  expect(index).toContain('aria-label="Duplicate discovery"');
  expect(index).toMatch(/href="\/surveys\?new=1"[^>]*>\+ New survey<\/a>/);

  expect(await openSurveys({ edit: "discovery" })).toMatch(/Surveys.*Edit survey.*discovery/);
  expect(await openSurveys({ new: "1" })).toContain("New survey");
  expect(await openSurveys({ edit: ["a", "b"] })).toContain("How did you first hear about");
});

const openPage = async (
  Page: typeof Blocks | typeof Landing | typeof Rulesets,
  searchParams: { edit?: string | string[]; new?: string },
) => text(render(await Page({ searchParams: Promise.resolve(searchParams) })));

it("offers in-place editing on every sample block and a focused editor by URL", async () => {
  const index = render(await Blocks());
  for (const { key } of sample.blocks) {
    expect(index).toContain(`href="/blocks?edit=${key}"`);
    expect(index).toContain(`aria-label="Edit ${key}"`);
    expect(index).toContain(`aria-label="Duplicate ${key}"`);
  }
  expect(index).toMatch(/href="\/blocks\?new=1"[^>]*>\+ New block<\/a>/);

  expect(await openPage(Blocks, { edit: "pair" })).toMatch(/Blocks.*Edit block.*pair/);
  expect(await openPage(Blocks, { new: "1" })).toContain("New block");
  expect(await openPage(Blocks, { edit: ["a", "b"] })).toContain("Complete the set");
});

it("offers in-place editing on the sample landing page and a focused editor by URL", async () => {
  const index = render(await Landing());
  expect(index).toContain('href="/landing-pages?edit=studio"');
  expect(index).toContain('aria-label="Duplicate studio"');
  expect(index).toMatch(/href="\/landing-pages\?new=1"[^>]*>\+ New landing page<\/a>/);

  expect(await openPage(Landing, { edit: "studio" })).toMatch(
    /Landing pages.*Edit landing page.*studio/,
  );
  expect(await openPage(Landing, { new: "1" })).toContain("New landing page");
  expect(await openPage(Landing, { edit: ["a", "b"] })).toContain("The studio collection");
});

it("offers in-place editing on every sample ruleset and a focused editor by URL", async () => {
  const index = render(await Rulesets());
  for (const { id } of sample.rulesets) {
    expect(index).toContain(`href="/rulesets?edit=${id}"`);
    expect(index).toContain(`aria-label="Edit ${id}"`);
    expect(index).toContain(`aria-label="Duplicate ${id}"`);
  }
  expect(index).toMatch(/href="\/rulesets\?new=1"[^>]*>\+ New ruleset<\/a>/);

  expect(await openPage(Rulesets, { edit: "pairings" })).toMatch(
    /Rulesets.*Edit ruleset.*pairings/,
  );
  expect(await openPage(Rulesets, { new: "1" })).toContain("New ruleset");
  expect(await openPage(Rulesets, { edit: ["a", "b"] })).toContain("Tableware pairings");
});
