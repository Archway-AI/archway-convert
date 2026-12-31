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
  expect(html.match(/Comparison group/g)).toHaveLength(3);
  expect(html).toContain("Traffic mismatch");
  expect(html).toContain("64.0%");
  expect(html).toContain("67.8%");
  expect(html).toContain("Wilson/Newcombe");
  expect(html).toContain("p-value");
  expect(html.match(/<dt[^>]*>/g)).toHaveLength(4);
  expect(text(html)).toContain("Survey response rate Not known");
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
    "New block",
    "Checkout",
    "Thank-you page",
    "Order status page",
    "Smart Cart",
    "Post-purchase",
    "Attribution survey",
  ])
    expect(html).toContain(label);
  expect(html).toContain("Checkout, after items");
});

it("leads blocks with merchant copy and links straight to their ruleset", async () => {
  const html = render(await Blocks());
  for (const title of [
    "Complete the set",
    "Comparison group (no offer)",
    "Stoneware care",
    "Add a matching teapot",
  ])
    expect(html).toContain(title);
  expect(html).toContain('href="/surveys">How did you first hear about Fieldwork Goods?</a>');
  expect(html).toContain("Thank-you page, after details");
  expect(html).toContain('href="/blocks?edit=pair"');
  expect(html.match(/aria-label="Duplicate /g)).toHaveLength(sample.blocks.length);
  expect(html.match(/href="\/rulesets\?edit=pairings">Tableware pairings/g)).toHaveLength(2);
  const rulesets = render(await Rulesets());
  expect(rulesets).toContain('href="/rulesets?edit=pairings"');
  expect(text(rulesets)).toContain("Complete the set, Pairs well with");
  expect(text(rulesets)).not.toContain("Used in 2 placements:");
  expect(text(rulesets)).toContain("Gift packagingSuggests 1 product");
  expect(text(rulesets)).toContain("Not used");
});

it("uses the main menu instead of duplicate offer tabs", async () => {
  const rulesets = render(await Rulesets());
  expect(render(await Blocks())).not.toContain("Offers views");
  expect(rulesets).not.toContain("Offers views");
  expect(rulesets).toContain('href="/rulesets?check=1"');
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
  expect(html).toContain(">Plan experiment</button>");
  expect(html).not.toContain("Sample size calculator");
  expect(html).toContain('href="/experiments"');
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
  const html = render(await Surveys({ searchParams: Promise.resolve({ report: "discovery" }) }));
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
  const table = render(await Landing());
  expect(table).toContain("winter-studio");
  expect(table).toContain("studio-collection");
  expect(table).toMatch(/data-tone="ok"[^>]*>Live</);
  const details = render(
    <LandingPage
      page={sample.landingPages[0]!}
      experiments={sample.experiments}
      domain={sample.host.shopDomain!}
    />,
  );
  for (const label of [
    "studio/tableware",
    "collections/studio",
    "winter-studio",
    "stoneware-mug",
    "50%",
    "running",
  ])
    expect(details).toContain(label);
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
  expect(html).toMatch(/data-tone="ok"[^>]*>On</);
  expect(html).toMatch(/data-tone="idle"[^>]*>Off</);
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
  expect(preview).toContain(
    "Free shipping on the studio collection Bar at the top of every page Countdown",
  );
  expect(preview).toContain("11 Jan On");
  expect(preview).toContain("Get the next restock announcement Pop-up Pop-up");
  expect(preview).toContain("No end Off");
  clock.mockReturnValue(deadline);
  const ended = text(render(await Promos({})));
  expect(ended).toContain("Fixed, ended Jan 11, 2027");
  expect(ended).toContain("On");
});

const openOverview = async (searchParams: { edit?: string | string[]; new?: string }) =>
  text(render(await Dashboard({ searchParams: Promise.resolve(searchParams) })));

it("offers in-place editing on every sample experiment and a focused editor by URL", async () => {
  const index = render(await Dashboard());
  for (const { key } of sample.experiments) {
    expect(index).toContain(`href="/experiments/${key}"`);
    for (const action of ["Edit", "Pause", "Duplicate"])
      expect(index).toContain(`aria-label="${action} ${key}"`);
  }
  expect(index).toMatch(/href="\/experiments"[^>]*>Experiments<\/a>/);
  expect(index).not.toMatch(/Draft and other experiments|Remove draft|Draft changes/);

  expect(await openOverview({ edit: "checkout-pair" })).toMatch(/Experiments.*Checkout pairings/);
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
  expect(index).toMatch(/href="\/promos\?new=1"[^>]*>New promo<\/a>/);

  expect(await openPromos({ edit: "tableware-restock" })).toMatch(/Promos.*Edit promo/);
  expect(await openPromos({ new: "1" })).toContain("New promo");
  expect(await openPromos({ edit: ["a", "b"] })).toContain("Get the next restock announcement");
});

const openSurveys = async (searchParams: { edit?: string | string[]; new?: string }) =>
  text(render(await Surveys({ searchParams: Promise.resolve(searchParams) })));

it("offers in-place editing on the sample survey and a focused editor by URL", async () => {
  const index = render(await Surveys());
  expect(index).toContain('href="/surveys?edit=discovery"');
  expect(index).toContain('aria-label="Duplicate discovery"');
  expect(index).toMatch(/href="\/surveys\?new=1"[^>]*>New survey<\/a>/);

  expect(await openSurveys({ edit: "discovery" })).toMatch(/Surveys.*Edit survey/);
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
  expect(index).toMatch(/href="\/blocks\?new=1"[^>]*>New block<\/a>/);

  expect(await openPage(Blocks, { edit: "pair" })).toMatch(/Blocks.*Complete the set/);
  expect(await openPage(Blocks, { new: "1" })).toContain("New block");
  expect(await openPage(Blocks, { edit: ["a", "b"] })).toContain("Complete the set");
});

it("offers in-place editing on the sample landing page and a focused editor by URL", async () => {
  const index = render(await Landing());
  expect(index).toContain('href="/landing-pages?edit=studio"');
  expect(index).toContain('aria-label="Duplicate studio"');
  expect(index).toMatch(/href="\/landing-pages\?new=1"[^>]*>New landing page<\/a>/);

  expect(await openPage(Landing, { edit: "studio" })).toMatch(
    /Landing pages.*The studio collection/,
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
  expect(index).toMatch(/href="\/rulesets\?new=1"[^>]*>New rule set<\/a>/);

  expect(await openPage(Rulesets, { edit: "pairings" })).toMatch(/Offer rules.*Tableware pairings/);
  expect(await openPage(Rulesets, { new: "1" })).toContain("New rule set");
  expect(await openPage(Rulesets, { edit: ["a", "b"] })).toContain("Tableware pairings");
});
