import { chromium } from "playwright";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { themePrePaintScript } from "@archwayai/ui/persistence";
import { FORBIDDEN_CLIENT_BRAND_RE } from "../../scripts/client-brand.mjs";

// Default: standalone, dark and ?embedded=1 suites. `--embedded-env`: a server started with
// CONVERT_ADMIN_EMBEDDED=1, where every route is the Tier-1 workspace with clean links.
const args = process.argv.slice(2);
const flags = new Set(args.filter((arg) => arg.startsWith("--")));
const [origin, folder] = args.filter((arg) => !arg.startsWith("--"));
for (const flag of flags) assert.equal(flag, "--embedded-env", "Unknown flag " + flag);
const envEmbeddedMode = flags.has("--embedded-env");
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
assert(folder, "Usage: node audit.mjs <origin> <folder> [--embedded-env]");
const excluded = [FORBIDDEN_CLIENT_BRAND_RE];
const extraPattern = process.env.ADMIN_EXCLUDED_BRANDS;
if (extraPattern !== undefined) {
  assert(extraPattern.trim(), "Empty ADMIN_EXCLUDED_BRANDS pattern");
  try {
    excluded.push(new RegExp(extraPattern, "i"));
  } catch {
    throw new Error("Invalid ADMIN_EXCLUDED_BRANDS pattern");
  }
}

// The client bundle must carry no excluded brands, server settings or database code.
const leaks =
  /CONVERT_API_URL|CONVERT_ADMIN_ORIGIN|CONVERT_ADMIN_EMBEDDED|CONVERT_CONSOLE_URL|CONVERT_ADMIN_BASE_PATH|CONVERT_SHOPIFY_API_KEY|CONVERT_SHOPIFY_API_SECRET|CONVERT_SHOPIFY_ADMIN_AUTH_ENABLED|CONVERT_CONFIG_APPLY_URL|CONVERT_TENANT_ID|CONVERT_CONFIG_EXPORT_URL|convert-db|pg-protocol|Bearer [A-Za-z0-9._-]{8,}/;
const staticDir = new URL("./dist/static/", import.meta.url);
for (const file of readdirSync(staticDir, { recursive: true })) {
  if (!/\.(js|css|html|json)$/.test(file)) continue;
  const text = readFileSync(new URL(file, staticDir), "utf8");
  assert(!excluded.some((pattern) => pattern.test(text)), "Excluded brand in " + file);
  assert(!leaks.test(text), "Server data in " + file);
}
console.log("static bundle scan ok");

const sans = /^"Instrument Sans( Variable)?"/;
const mono = /^"Geist Mono( Variable)?"/;
const viewports = [
  [1440, 900],
  [390, 844],
  [375, 812],
];
const routes = Object.entries({
  "/": "Traffic mismatch",
  "/rulesets": "linen-towel",
  "/blocks": "PCI-safe",
  "/promos": "Free shipping on the studio collection",
  "/surveys": "Thank-you page, after details",
  "/landing-pages": "The studio collection",
  "/config": "convert-profile.json",
});

const routeLabels = {
  "/": "Overview",
  "/rulesets": "Rulesets",
  "/blocks": "Blocks",
  "/promos": "Promos",
  "/surveys": "Surveys",
  "/landing-pages": "Landing pages",
  "/config": "Configuration",
};

let axePath;
try {
  axePath = createRequire(import.meta.url).resolve("axe-core");
} catch (error) {
  if (error.code !== "MODULE_NOT_FOUND") throw error;
  console.log("axe-core unavailable, running built-in accessibility checks");
}

async function checkAccessibility(page) {
  const main = page.getByRole("main");
  const nav = page.getByRole("navigation", { name: "Primary" });
  assert(await main.isVisible(), "Missing main landmark");
  assert(await main.getByRole("heading", { level: 1, name: /\S/ }).isVisible(), "Missing named h1");
  const mobileMenu = await checkMobileMenu(page);
  if (mobileMenu) await mobileMenu.open();
  assert(await nav.isVisible(), "Missing primary navigation");
  assert.equal(await nav.getByRole("link", { name: /\S/ }).count(), routes.length);
  for (const role of [
    "button",
    "link",
    "textbox",
    "spinbutton",
    "combobox",
    "checkbox",
    "radio",
    "meter",
  ]) {
    assert.equal(await page.getByRole(role, { name: /^\s*$/ }).count(), 0, "Unnamed " + role);
  }
  await checkAxe(page);
  if (mobileMenu) await mobileMenu.close();
}

async function checkAxe(page) {
  if (!axePath) return;
  await page.addScriptTag({ path: axePath });
  const violations = await page.evaluate(async () =>
    (await window.axe.run()).violations.map(({ id, nodes }) => [id, nodes.map((n) => n.target)]),
  );
  assert.deepEqual(violations, []);
}

/**
 * At <= 930px the standalone rail collapses to a compact bar with a Menu toggle. Checks the closed
 * bar and returns the open/close steps, or null where the nav is always visible.
 */
async function checkMobileMenu(page) {
  const { width } = page.viewportSize();
  const aside = page.locator("aside");
  const toggle = page.locator("button.mobile-nav-toggle");
  if (width > 930 || (await aside.count()) === 0) {
    assert.equal(await toggle.isVisible(), false, "Menu toggle outside mobile at " + width);
    return null;
  }
  const nav = page.locator("#primary-nav");
  const named = page.getByRole("button", { name: "Menu", exact: true });
  assert(await named.isVisible(), "Missing mobile menu toggle");
  assert.equal(await toggle.getAttribute("aria-controls"), "primary-nav");
  const expectClosed = async (state) => {
    assert.equal(await toggle.getAttribute("aria-expanded"), "false", "Menu expanded " + state);
    assert.equal(await nav.isVisible(), false, "Menu visible " + state);
    const { height } = await aside.boundingBox();
    assert(height <= 110, `Mobile rail is ${height}px tall ${state}`);
  };
  await expectClosed("at rest");
  return {
    async open() {
      await toggle.click();
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      assert.equal(await nav.getAttribute("aria-label"), "Primary");
      const links = nav.getByRole("link");
      assert.equal(await links.count(), routes.length);
      for (const link of await links.all()) assert(await link.isVisible(), "Hidden menu link");
      const overflow = await page.evaluate(horizontalOverflow);
      assert(overflow <= 0, `Open menu overflows by ${overflow}px at ${width}`);
    },
    async close() {
      await page.keyboard.press("Escape");
      await expectClosed("after Escape");
      await toggle.click();
      await toggle.click();
      await expectClosed("after toggling");
    },
  };
}

function horizontalOverflow() {
  return Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - innerWidth;
}

const browser = await chromium.launch({
  env: { HOME: process.env.HOME, PATH: process.env.PATH },
});
const errors = [];
let passed = 0;

/** A preview-only browser context: errors are recorded, other origins and redirects are refused. */
async function openContext(width, height, options = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    serviceWorkers: "block",
    ...options,
  });
  const page = await context.newPage();
  const record = (message) => {
    const detail = width + " " + new URL(page.url()).pathname + " " + message;
    console.error(detail);
    errors.push(detail);
  };
  page.on("pageerror", (error) => record(error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") record(msg.text());
  });
  await context.route("**/*", async (route) => {
    if (new URL(route.request().url()).origin !== origin) {
      record("Blocked non-preview request");
      return route.abort();
    }
    // Playwright only routes the first request in a redirect chain.
    const response = await route.fetch({ maxRedirects: 0 });
    try {
      if (response.status() >= 300 && response.status() < 400 && response.headers().location) {
        record("Unexpected preview redirect");
        await route.abort();
        return;
      }
      await route.fulfill({ response });
    } finally {
      await response.dispose();
    }
  });
  await context.routeWebSocket("**/*", (socket) => {
    record("Unexpected WebSocket");
    return socket.close();
  });
  return { context, page };
}

async function checkIcon() {
  const icon = await fetch(origin + "/icon.svg");
  assert.equal(icon.status, 200, "icon.svg status");
  assert.match(icon.headers.get("content-type") ?? "", /^image\/svg\+xml/);
  const iconDark = (await icon.text()).match(
    /@media \(prefers-color-scheme: dark\)\s*\{([\s\S]*?)\n\s*\}/,
  )?.[1];
  assert(iconDark, "icon.svg dark media query");
  assert(iconDark.toLowerCase().includes("#09090b"), "icon.svg dark mark is Obsidian");
  for (const banned of ["#0c0a09", "#141210", "#1c1917", "#24211f", "#292524"])
    assert(!iconDark.toLowerCase().includes(banned), "icon.svg dark Stone-900 " + banned);
  console.log("icon.svg ok");
}

/** In-flight Next prefetches can still be inside the route handler; let them drop quietly. */
async function closeContext(context) {
  await context.unrouteAll({ behavior: "ignoreErrors" });
  await context.close();
}

/** The raw editor starts collapsed on /config, below the change plan and the guided builders. */
async function openSourceJson(page) {
  assert.equal(await page.locator("#profile").isVisible(), false, "Source JSON starts collapsed");
  await page.locator("summary", { hasText: /^Source JSON$/ }).click();
  await page.locator("#profile").waitFor({ state: "visible" });
  await page.waitForURL((url) => url.searchParams.get("view") === "source", { timeout: 2000 });
}
const monoLoaded = () =>
  [...document.fonts].some((f) => f.status === "loaded" && f.family.includes("Geist Mono"));
/** Raw ids start hidden. Enter opens their disclosure in the mono font, and Space closes it. */
async function checkTechnicalDetails(page, values, label) {
  const main = page.getByRole("main");
  for (const value of values) {
    const details = main
      .locator("details.technical")
      .filter({ has: page.locator("code", { hasText: value }) })
      .first();
    const code = details.locator("code", { hasText: value }).first();
    assert.equal(await code.isVisible(), false, `${value} starts hidden ${label}`);
    const summary = details.locator("summary");
    await summary.focus();
    await page.keyboard.press("Enter");
    await code.waitFor({ state: "visible" });
    assert.match(await code.evaluate((n) => getComputedStyle(n).fontFamily), mono);
    await page.waitForFunction(monoLoaded, null, { timeout: 5000 });
    const overflow = await page.evaluate(horizontalOverflow);
    assert(overflow <= 0, `Technical details overflow by ${overflow}px ${label}`);
    await page.keyboard.press("Space");
    await code.waitFor({ state: "hidden" });
  }
}
/** One field of the change plan, with its name and both values in their own elements. */
async function checkChange(page, scope, path, before, after) {
  const line = scope
    .locator(".changes > li")
    .filter({ has: page.locator(`strong:text-is(${JSON.stringify(path)})`) });
  await line.waitFor({ timeout: 5000 });
  assert.deepEqual(
    await line.locator("dt, dd").allTextContents(),
    ["Before", before, "After", after],
    "Change to " + path,
  );
}
/** The dialog scrolls on its own, so page overflow does not cover it. */
async function checkDialogOverflow(dialog, width) {
  const overflow = await dialog.evaluate((n) => n.scrollWidth - n.clientWidth);
  assert(overflow <= 0, `Review dialog overflows by ${overflow}px at ${width}`);
}
async function openTechnicalDetails(page) {
  await page.locator("summary", { hasText: "Technical details" }).click();
  await page.locator("code.digest").waitFor({ state: "visible" });
}

const asideCount = (page) => page.locator("aside").count();
/** Every in-app link on the page must carry ?embedded=1. */
const unsuffixedLinks = (page) =>
  page
    .locator('a[href^="/"]')
    .evaluateAll((links) =>
      links
        .map((a) => a.getAttribute("href"))
        .filter((href) => new URL(href, location.origin).searchParams.get("embedded") !== "1"),
    );

/** In-app links that carry an embedded= query, which an env-embedded host never needs. */
const suffixedLinks = (page) =>
  page
    .locator('a[href^="/"]')
    .evaluateAll((links) =>
      links
        .map((a) => a.getAttribute("href"))
        .filter((href) => new URL(href, location.origin).searchParams.has("embedded")),
    );

async function expectEmbedded(page, label) {
  await page.locator('[data-embedded="true"] h1').first().waitFor();
  assert.equal(await asideCount(page), 0, "Sidebar " + label);
  assert.deepEqual(await unsuffixedLinks(page), [], "Link drops ?embedded=1 " + label);
}

async function expectEnvEmbedded(page, label) {
  await page.locator('[data-embedded="true"] h1').first().waitFor();
  assert(await page.locator('[data-embedded="true"]').isVisible(), "Workspace " + label);
  assert.equal(await page.locator("aside").count(), 0, "Sidebar " + label);
  assert.equal(new URL(page.url()).searchParams.has("embedded"), false, "URL " + label);
  assert.deepEqual(await suffixedLinks(page), [], "Link carries embedded= " + label);
}

/** The stored draft of the sample workspace, or null when there is none. */
const storedDraft = (page) =>
  page.evaluate(() => JSON.parse(sessionStorage.getItem("archway-convert:draft:v1:sample")));

/** Both sample promos can be edited and duplicated in place, and there is no draft yet. */
async function checkPromoControls(page, label) {
  const main = page.getByRole("main");
  for (const key of ["studio-weekend-shipping", "tableware-restock"]) {
    assert(await main.getByRole("link", { name: "Edit " + key }).isVisible(), "Edit " + label);
    const duplicate = main.getByRole("button", { name: "Duplicate " + key });
    assert(await duplicate.isVisible(), "Duplicate " + label);
  }
  // The sample deadline passes in January 2027, so either state is correct.
  assert.match(await main.innerText(), /Fixed, (?:active until|ended) Jan 11, 2027/);
  await checkTechnicalDetails(page, ["studio-weekend-shipping", "tableware-restock"], label);
  assert(await main.getByRole("link", { name: "+ New promo" }).isVisible(), "New promo " + label);
  assert.equal(await page.locator(".save-bar").count(), 0, "Save bar without changes " + label);
}

/** Edit, preview, stage, review and discard one promo, ending back on a clean /promos. */
async function auditPromoEditor(page, width, prefix) {
  const noOverflow = async (state) => {
    const overflow = await page.evaluate(horizontalOverflow);
    assert(overflow <= 0, `Promo editor overflows by ${overflow}px ${state} at ${width}`);
  };
  const shot = (name) =>
    page.screenshot({ path: join(folder, `${prefix}-${name}-${width}.png`), fullPage: true });
  const start = page.url();
  const message = "Free shipping ends Sunday";

  await page.getByRole("link", { name: "Edit studio-weekend-shipping" }).click();
  await page.getByRole("heading", { level: 1, name: "Edit promo" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("edit"), "studio-weekend-shipping");
  const back = page.getByRole("main").getByRole("link", { name: "Promos", exact: true });
  assert(await back.isVisible(), "Missing back link");
  assert.equal(await back.locator("svg").count(), 1, "Back link icon");
  assert.equal(await page.locator("aside").isVisible(), false, "Rail visible while editing");
  await page.getByRole("heading", { name: "Storefront preview" }).waitFor();
  await noOverflow("on open");

  await page.getByLabel("Message", { exact: true }).fill(message);
  const frames = page.locator(".preview-frame");
  await frames.getByText(message).waitFor();
  await page.getByLabel("Free shipping threshold (optional)").fill("80");
  await page.getByLabel("Message", { exact: true }).fill("Spend {remaining} more");
  await frames.getByText("Spend $40.00 more").waitFor();
  assert.equal(await frames.locator("progress").getAttribute("value"), "50");
  await page.getByRole("button", { name: "Compare devices" }).click();
  assert.equal(await frames.count(), 2, "Compare devices shows both frames");
  const [desktop, mobile] = await Promise.all([0, 1].map((i) => frames.nth(i).boundingBox()));
  if (width >= 1200) assert(mobile.x >= desktop.x + desktop.width, "Devices side by side");
  else assert(mobile.y >= desktop.y + desktop.height, "Devices stacked");
  assert(mobile.width <= 390, "Phone frame width " + mobile.width);
  await noOverflow("comparing devices");
  await page.getByLabel("Free shipping threshold (optional)").fill("");
  await page.getByLabel("Message", { exact: true }).fill(message);

  await page.getByRole("button", { name: "Save draft" }).click();
  const bar = page.locator(".save-bar");
  await bar.getByText("1 draft change", { exact: true }).waitFor();
  assert.equal(await page.locator("main .save-bar").count(), 0, "Save bar inside main");
  await noOverflow("with the save bar");
  await shot("staged");
  assert.deepEqual(await page.evaluate(bannedFonts), [], "Banned font in promo editor");
  for (const role of ["button", "link", "textbox", "combobox", "checkbox"])
    assert.equal(await page.getByRole(role, { name: /^\s*$/ }).count(), 0, "Unnamed " + role);

  await bar.getByRole("button", { name: "Review and publish" }).click();
  const dialog = page.getByRole("dialog", { name: "Review and publish" });
  await checkChange(page, dialog, "messages[1]", "Free shipping on the studio collection", message);
  assert(
    await dialog.getByRole("button", { name: "Apply 1 change" }).isDisabled(),
    "Preview apply",
  );
  assert(await dialog.getByText("Apply is unavailable in preview.").isVisible());
  await noOverflow("reviewing");
  await checkDialogOverflow(dialog, width);
  await page.screenshot({ path: join(folder, `${prefix}-review-${width}.png`) });
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });

  await bar.getByRole("button", { name: "Discard" }).click();
  await page.waitForURL(start);
  await page.getByRole("heading", { level: 1, name: "Promos" }).waitFor();
  await bar.waitFor({ state: "detached" });
  assert.equal(await storedDraft(page), null, "Draft left in storage");

  // A duplicate opens in the editor, and going back lists it without opening it again.
  await page.getByRole("button", { name: "Duplicate tableware-restock" }).click();
  await page.waitForURL((url) => url.searchParams.get("edit") === "tableware-restock-copy");
  await page.getByRole("heading", { level: 1, name: "Edit promo" }).waitFor();
  await back.click();
  await page.waitForURL(start);
  await page.getByRole("button", { name: "Remove draft of tableware-restock-copy" }).waitFor();
  await noOverflow("listing a draft");
  await bar.getByRole("button", { name: "Discard" }).click();
  await bar.waitFor({ state: "detached" });
  await checkPromoControls(page, "after Discard at " + width);
  await noOverflow("after Discard");
}

/** The sample survey can be edited and duplicated in place, and there is no draft yet. */
async function checkSurveyControls(page, label) {
  const main = page.getByRole("main");
  assert(await main.getByRole("link", { name: "Edit discovery" }).isVisible(), "Edit " + label);
  assert(
    await main.getByRole("button", { name: "Duplicate discovery" }).isVisible(),
    "Duplicate " + label,
  );
  await checkTechnicalDetails(page, ["discovery", "archway_convert.attribution_source"], label);
  assert(await main.getByRole("link", { name: "+ New survey" }).isVisible(), "New survey " + label);
  assert.equal(await page.locator(".save-bar").count(), 0, "Save bar without changes " + label);
}

/** Edit, preview, stage, review and discard one survey, ending back on a clean /surveys. */
async function auditSurveyEditor(page, width, prefix) {
  const noOverflow = async (state) => {
    const overflow = await page.evaluate(horizontalOverflow);
    assert(overflow <= 0, `Survey editor overflows by ${overflow}px ${state} at ${width}`);
  };
  const shot = (name) =>
    page.screenshot({ path: join(folder, `${prefix}-${name}-${width}.png`), fullPage: true });
  const start = page.url();
  const prompt = "Where did you find our studio?";

  await page.getByRole("link", { name: "Edit discovery" }).click();
  await page.getByRole("heading", { level: 1, name: "Edit survey" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("edit"), "discovery");
  const back = page.getByRole("main").getByRole("link", { name: "Surveys", exact: true });
  assert(await back.isVisible(), "Missing back link");
  assert.equal(await back.locator("svg").count(), 1, "Back link icon");
  assert.equal(await page.locator("aside").isVisible(), false, "Rail visible while editing");
  await page.getByRole("heading", { name: "Checkout survey preview" }).waitFor();
  await noOverflow("on open");

  const frames = page.locator(".preview-frame");
  await page.getByLabel("Prompt", { exact: true }).fill(prompt);
  await frames.getByText(prompt).waitFor();
  await page.getByLabel("Option 1", { exact: true }).fill("Search engine");
  await page.getByRole("button", { name: "+ Add option" }).click();
  await page.getByLabel("Option 5", { exact: true }).fill("Trade show");
  await frames.getByText("Trade show").waitFor();
  await page.getByLabel("Incentive coupon code (optional)").fill("THANKS10");
  await page.getByLabel("Incentive label (optional)").fill("10% off your next order");
  const type = page.getByLabel("Question type");
  for (const [value, control] of [
    ["multi_response", "[type=checkbox]"],
    ["nps", ".preview-scores button"],
    ["open_ended", "textarea"],
    ["date", "[type=date]"],
    ["single_choice", "[type=radio]"],
  ]) {
    await type.selectOption(value);
    await frames.locator(control).first().waitFor();
    await noOverflow("previewing " + value);
  }
  await page.getByRole("button", { name: "Compare devices" }).click();
  assert.equal(await frames.count(), 2, "Compare devices shows both frames");
  const [desktop, mobile] = await Promise.all([0, 1].map((i) => frames.nth(i).boundingBox()));
  if (width >= 1200) assert(mobile.x >= desktop.x + desktop.width, "Devices side by side");
  else assert(mobile.y >= desktop.y + desktop.height, "Devices stacked");
  assert(mobile.width <= 390, "Phone frame width " + mobile.width);
  await noOverflow("comparing devices");
  await page.getByLabel("Shopper state").selectOption("submitted");
  await frames.nth(1).getByText("THANKS10").waitFor();
  await noOverflow("after submitting");
  await page.getByLabel("Shopper state").selectOption("before");

  await page.getByRole("button", { name: "Save draft" }).click();
  const bar = page.locator(".save-bar");
  await bar.getByText("1 draft change", { exact: true }).waitFor();
  assert.equal(await page.locator("main .save-bar").count(), 0, "Save bar inside main");
  await noOverflow("with the save bar");
  await shot("staged");
  assert.deepEqual(await page.evaluate(bannedFonts), [], "Banned font in survey editor");
  for (const role of ["button", "link", "textbox", "combobox", "checkbox", "radio"])
    assert.equal(await page.getByRole(role, { name: /^\s*$/ }).count(), 0, "Unnamed " + role);

  await bar.getByRole("button", { name: "Review and publish" }).click();
  const dialog = page.getByRole("dialog", { name: "Review and publish" });
  for (const [path, before, after] of [
    ["prompt", "How did you first hear about Fieldwork Goods?", prompt],
    ["options.search.label", "Search", "Search engine"],
    ["incentive.couponCode", "not set", "THANKS10"],
  ])
    await checkChange(page, dialog, path, before, after);
  assert(
    await dialog.getByRole("button", { name: "Apply 1 change" }).isDisabled(),
    "Preview apply",
  );
  assert(await dialog.getByText("Apply is unavailable in preview.").isVisible());
  await noOverflow("reviewing");
  await checkDialogOverflow(dialog, width);
  await page.screenshot({ path: join(folder, `${prefix}-review-${width}.png`) });
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });

  await bar.getByRole("button", { name: "Discard" }).click();
  await page.waitForURL(start);
  await page.getByRole("heading", { level: 1, name: "Surveys" }).waitFor();
  await bar.waitFor({ state: "detached" });
  assert.equal(await storedDraft(page), null, "Draft left in storage");

  // A duplicate opens in the editor, and going back lists it without opening it again.
  await page.getByRole("button", { name: "Duplicate discovery" }).click();
  await page.waitForURL((url) => url.searchParams.get("edit") === "discovery-copy");
  await page.getByRole("heading", { level: 1, name: "Edit survey" }).waitFor();
  await back.click();
  await page.waitForURL(start);
  await page.getByRole("button", { name: "Remove draft of discovery-copy" }).waitFor();
  await noOverflow("listing a draft");
  await shot("list-draft");
  await bar.getByRole("button", { name: "Discard" }).click();
  await bar.waitFor({ state: "detached" });
  await checkSurveyControls(page, "after Discard at " + width);
  await noOverflow("after Discard");
}

/** Every entry of a list can be edited and duplicated in place, and there is no draft yet. */
async function checkEntryControls(page, { keys, codes, create }, label) {
  const main = page.getByRole("main");
  for (const key of keys) {
    const edit = main.getByRole("link", { name: "Edit " + key, exact: true });
    assert(await edit.isVisible(), `Edit ${key} ${label}`);
    const duplicate = main.getByRole("button", { name: "Duplicate " + key, exact: true });
    assert(await duplicate.isVisible(), `Duplicate ${key} ${label}`);
  }
  await checkTechnicalDetails(page, codes, label);
  assert(await main.getByRole("link", { name: create }).isVisible(), create + " " + label);
  assert.equal(await page.locator(".save-bar").count(), 0, "Save bar without changes " + label);
}
const checkBlockControls = (page, label) =>
  checkEntryControls(
    page,
    {
      keys: ["pair", "baseline", "source", "care", "cart-offer", "final-offer"],
      codes: ["pair", "survey_card"],
      create: "+ New block",
    },
    label,
  );
const checkLandingPageControls = (page, label) =>
  checkEntryControls(
    page,
    { keys: ["studio"], codes: ["studio/tableware"], create: "+ New landing page" },
    label,
  );

const checkRulesetControls = (page, label) =>
  checkEntryControls(
    page,
    {
      keys: ["pairings", "wrapping"],
      codes: ["pairings", "linen", "coasters"],
      create: "+ New ruleset",
    },
    label,
  );

/** Edit, preview, stage, review, discard and duplicate one entry, ending back on a clean list. */
async function auditEntryEditor(page, width, prefix, editor) {
  const { key, list, noun, preview, change, reviewed, checkControls, devices = true } = editor;
  const { checkUrl = () => {} } = editor;
  const noOverflow = async (state) => {
    const overflow = await page.evaluate(horizontalOverflow);
    assert(overflow <= 0, `${noun} editor overflows by ${overflow}px ${state} at ${width}`);
  };
  const shot = (name) =>
    page.screenshot({ path: join(folder, `${prefix}-${name}-${width}.png`), fullPage: true });
  const start = page.url();
  const main = page.getByRole("main");

  await main.getByRole("link", { name: "Edit " + key, exact: true }).click();
  await page.getByRole("heading", { level: 1, name: "Edit " + noun }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("edit"), key);
  checkUrl("editing " + key);
  const back = main.getByRole("link", { name: list, exact: true });
  assert(await back.isVisible(), "Missing back link");
  assert.equal(await back.locator("svg").count(), 1, "Back link icon");
  assert.equal(await page.locator("aside").isVisible(), false, "Rail visible while editing");
  await page.getByRole("heading", { name: preview }).waitFor();
  await noOverflow("on open");

  const frames = page.locator(".preview-frame");
  await change(page, frames);
  await noOverflow("after changes");
  // A simulator has no device frames to compare.
  if (devices) {
    await page.getByRole("button", { name: "Compare devices" }).click();
    assert.equal(await frames.count(), 2, "Compare devices shows both frames");
    const [desktop, mobile] = await Promise.all([0, 1].map((i) => frames.nth(i).boundingBox()));
    if (width >= 1200) assert(mobile.x >= desktop.x + desktop.width, "Devices side by side");
    else assert(mobile.y >= desktop.y + desktop.height, "Devices stacked");
    assert(mobile.width <= 390, "Phone frame width " + mobile.width);
    // The frame clips its content, so page overflow does not cover it.
    const clipped = await frames.evaluateAll((nodes) =>
      nodes.map((n) => n.scrollWidth - n.clientWidth),
    );
    assert(Math.max(...clipped) <= 0, `${noun} preview clips content by ${clipped} at ${width}`);
    await noOverflow("comparing devices");
  }

  await page.getByRole("button", { name: "Save draft" }).click();
  const bar = page.locator(".save-bar");
  await bar.getByText("1 draft change", { exact: true }).waitFor();
  assert.equal(await page.locator("main .save-bar").count(), 0, "Save bar inside main");
  await noOverflow("with the save bar");
  await shot("staged");
  assert.deepEqual(await page.evaluate(bannedFonts), [], `Banned font in ${noun} editor`);
  for (const role of ["button", "link", "textbox", "spinbutton", "combobox", "checkbox"])
    assert.equal(await page.getByRole(role, { name: /^\s*$/ }).count(), 0, "Unnamed " + role);
  await checkAxe(page);

  await bar.getByRole("button", { name: "Review and publish" }).click();
  const dialog = page.getByRole("dialog", { name: "Review and publish" });
  for (const [path, before, after] of reviewed)
    await checkChange(page, dialog, path, before, after);
  assert(
    await dialog.getByRole("button", { name: "Apply 1 change" }).isDisabled(),
    "Preview apply",
  );
  assert(await dialog.getByText("Apply is unavailable in preview.").isVisible());
  await noOverflow("reviewing");
  await checkDialogOverflow(dialog, width);
  await page.screenshot({ path: join(folder, `${prefix}-review-${width}.png`) });
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });

  await bar.getByRole("button", { name: "Discard" }).click();
  await page.waitForURL(start);
  await page.getByRole("heading", { level: 1, name: list }).waitFor();
  await bar.waitFor({ state: "detached" });
  assert.equal(await storedDraft(page), null, "Draft left in storage");

  // A duplicate opens in the editor, and going back lists it without opening it again.
  const copy = key + "-copy";
  await page.getByRole("button", { name: "Duplicate " + key, exact: true }).click();
  await page.waitForURL((url) => url.searchParams.get("edit") === copy);
  await page.getByRole("heading", { level: 1, name: "Edit " + noun }).waitFor();
  checkUrl("editing " + copy);
  await back.click();
  await page.waitForURL(start);
  await page.getByRole("button", { name: "Remove draft of " + copy }).waitFor();
  await noOverflow("listing a draft");
  await shot("list-draft");
  await bar.getByRole("button", { name: "Discard" }).click();
  await bar.waitFor({ state: "detached" });
  await checkControls(page, "after Discard at " + width);
  await noOverflow("after Discard");
}

const auditBlockEditor = (page, width, prefix) =>
  auditEntryEditor(page, width, prefix, {
    key: "pair",
    list: "Blocks",
    noun: "block",
    preview: "Block preview",
    async change(editor, frames) {
      await editor.getByLabel("Heading", { exact: true }).fill("Finish the table");
      await frames.getByText("Finish the table").waitFor();
      await editor.getByLabel("Quantity breaks (optional)").fill("2:10, 4:15");
      await frames.getByText("Buy 4+: 15% off").waitFor();
      await editor.getByLabel("Maximum items").fill("3");
      await frames.getByText("Sample product 3").waitFor();
    },
    reviewed: [
      ["heading", "Complete the set", "Finish the table"],
      ["maxItems", "1", "3"],
    ],
    checkControls: checkBlockControls,
  });

const auditLandingPageEditor = (page, width, prefix) =>
  auditEntryEditor(page, width, prefix, {
    key: "studio",
    list: "Landing pages",
    noun: "landing page",
    preview: "Landing page preview",
    async change(editor, frames) {
      await editor.getByLabel("Title", { exact: true }).fill("The winter studio");
      await frames.getByText("The winter studio").waitFor();
      await editor.getByLabel("Page path", { exact: true }).fill("winter-studio");
      await frames.getByText("example.myshopify.com/winter-studio").waitFor();
      await editor.getByLabel("Badge (optional)").first().fill("New");
      await frames.getByText("New", { exact: true }).waitFor();
    },
    reviewed: [
      ["title", "The studio collection", "The winter studio"],
      ["slug", "studio-collection", "winter-studio"],
      ["offerBindings.featured.badge", "not set", "New"],
    ],
    checkControls: checkLandingPageControls,
  });

/** The outcome of the simulated cart, once it reads as expected. */
const simulated = (page, text) =>
  page.locator('.promo-preview p[aria-live="polite"]', { hasText: text }).waitFor();

async function auditRulesetEditor(page, width, prefix) {
  await auditEntryEditor(page, width, prefix, {
    key: "pairings",
    list: "Rulesets",
    noun: "ruleset",
    preview: "Live rule simulator",
    devices: false,
    async change(editor) {
      await simulated(editor, "linen-towel via linen");
      const minimum = editor.getByLabel("Minimum subtotal (USD)").first();
      assert.equal(await minimum.inputValue(), "50.00");
      await minimum.fill("100");
      await simulated(editor, "coaster-set via coasters");
      const country = editor.getByRole("combobox", { name: "Country", exact: true });
      await country.selectOption("CA");
      await simulated(editor, "No rule matched this simulated cart.");
      await country.selectOption("US");
      await editor.getByText("More cart and customer inputs").click();
    },
    reviewed: [["rules.linen.conditions[1].minCents", "5,000 minor units", "10,000 minor units"]],
    checkControls: checkRulesetControls,
  });

  // A new ruleset saves to the draft, reopens with the same settings, and Discard removes it.
  const main = page.getByRole("main");
  const start = page.url();
  await main.getByRole("link", { name: "+ New ruleset" }).click();
  await page.getByRole("heading", { level: 1, name: "New ruleset" }).waitFor();
  await page.getByLabel("Ruleset ID", { exact: true }).fill("audit-rules");
  await page.getByLabel("Name", { exact: true }).fill("Audit rules");
  await page.getByLabel("Recommended variant IDs").fill("teapot");
  await simulated(page, "teapot via rule-1");
  await page.getByRole("button", { name: "+ Add rule", exact: true }).click();
  await page.getByText("1 rule is not finished").waitFor();
  const second = page.getByRole("group", { name: "Rule 2", exact: true });
  await second.getByLabel("Condition type").selectOption("customer_tag");
  await second.getByRole("textbox", { name: "Customer tags" }).fill("vip");
  await second.getByLabel("Action type").selectOption("no_products");
  await page.getByRole("button", { name: "Move up rule 2" }).click();
  await page.getByText("More cart and customer inputs").click();
  await page.getByLabel("Shopper tags").fill("vip");
  await simulated(page, "turns off recommendations for this cart");
  const overflow = await page.evaluate(horizontalOverflow);
  assert(overflow <= 0, `New ruleset overflows by ${overflow}px at ${width}`);
  await page.screenshot({ path: join(folder, `${prefix}-new-${width}.png`), fullPage: true });
  await page.getByRole("button", { name: "Save draft" }).click();
  await page.waitForURL((url) => url.searchParams.get("edit") === "audit-rules");
  const { entry } = (await storedDraft(page)).rulesets["audit-rules"];
  assert.deepEqual(
    entry.rules.map(({ priority, action }) => [priority, action.type]),
    [
      [1, "no_products"],
      [2, "static_variants"],
    ],
  );
  await main.getByRole("link", { name: "Rulesets", exact: true }).click();
  await page.waitForURL(start);
  await main.getByRole("link", { name: "Edit audit-rules", exact: true }).click();
  await page.getByRole("heading", { level: 1, name: "Edit ruleset" }).waitFor();
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "Audit rules");
  assert.equal(await page.getByRole("textbox", { name: "Customer tags" }).inputValue(), "vip");
  assert.equal(await page.getByLabel("Recommended variant IDs").inputValue(), "teapot");
  assert.equal(await main.getByRole("alert").count(), 0, "Problem on the reopened ruleset");
  await page.locator(".save-bar").getByRole("button", { name: "Discard" }).click();
  await page.waitForURL(start);
  await page.locator(".save-bar").waitFor({ state: "detached" });
  assert.equal(await storedDraft(page), null, "Draft left in storage");
  await checkRulesetControls(page, "after the new ruleset at " + width);
}

/** Every sample experiment can be edited, paused and duplicated in place, and there is no draft. */
async function checkOverviewControls(page, label) {
  const main = page.getByRole("main");
  for (const key of ["checkout-pair", "cart-pair", "studio-edit"]) {
    const edit = main.getByRole("link", { name: "Edit " + key, exact: true });
    assert(await edit.isVisible(), `Edit ${key} ${label}`);
    for (const action of ["Pause", "Duplicate"]) {
      const button = main.getByRole("button", { name: `${action} ${key}`, exact: true });
      assert(await button.isVisible(), `${action} ${key} ${label}`);
    }
  }
  assert(await main.getByRole("link", { name: "+ New experiment" }).isVisible(), "New " + label);
  assert.equal(await main.getByText("Draft and other experiments").count(), 0, "Drafts " + label);
  assert.equal(await page.locator(".save-bar").count(), 0, "Save bar without changes " + label);
}

/** The split bar has to be drawn as wide as the weights say. */
async function checkSplit(page, control, variant) {
  await page.locator(".split-legend", { hasText: `Variant: ${variant}%` }).waitFor();
  const widths = await page
    .locator(".split-bar > span")
    .evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().width));
  assert.equal(widths.length, 2, "Split bar arms");
  const share = (100 * widths[0]) / (widths[0] + widths[1]);
  assert(Math.abs(share - control) < 1, `Split bar shows ${share}% for control, not ${control}%`);
}

/** `embedded` is the value the embedded query must have at every editor URL, or null for none. */
async function auditExperimentEditor(page, width, prefix, embedded) {
  const checkUrl = (state) =>
    assert.deepEqual(
      new URL(page.url()).searchParams.getAll("embedded"),
      embedded === null ? [] : [embedded],
      `Embedded query ${state} at ${width}: ${page.url()}`,
    );
  const main = page.getByRole("main");
  const bar = page.locator(".save-bar");
  const start = page.url();
  const noOverflow = async (state) => {
    const overflow = await page.evaluate(horizontalOverflow);
    assert(overflow <= 0, `Experiments overflow by ${overflow}px ${state} at ${width}`);
  };
  await auditEntryEditor(page, width, prefix, {
    key: "checkout-pair",
    list: "Overview",
    noun: "experiment",
    preview: "Experiment summary",
    devices: false,
    async change(editor) {
      await checkSplit(editor, 50, 50);
      assert(await editor.getByText("Uses store defaults", { exact: true }).isVisible());
      assert(await editor.getByLabel("Baseline conversion rate (%)").isVisible(), "Calculator");
      await editor.getByRole("slider", { name: "Variant traffic slider" }).press("ArrowRight");
      await checkSplit(editor, 49, 51);
      await editor.getByRole("spinbutton", { name: "Variant traffic (%)" }).fill("70");
      await checkSplit(editor, 30, 70);
      await editor.getByLabel("Minimum visitors per arm").fill("1000");
      await editor.getByLabel("Minimum chance to beat control (%)").fill("95.5");
      await editor.getByText("At least 95.5% chance to beat control").waitFor();
    },
    reviewed: [
      ["minimum visitors per arm", "not set", "1,000"],
      ["minimum chance to beat control", "not set", "95.5%"],
    ],
    checkControls: checkOverviewControls,
    checkUrl,
  });

  // Pausing from the list only drafts the change.
  await main.getByRole("button", { name: "Pause checkout-pair" }).click();
  await bar.getByText("1 draft change", { exact: true }).waitFor();
  await main.getByRole("button", { name: "Resume checkout-pair" }).waitFor();
  const { changedFields } = (await storedDraft(page)).experiments["checkout-pair"];
  assert.deepEqual(changedFields, { status: "paused" });
  await noOverflow("with a paused experiment");
  await page.screenshot({ path: join(folder, `${prefix}-paused-${width}.png`), fullPage: true });
  await bar.getByRole("button", { name: "Discard" }).click();
  await bar.waitFor({ state: "detached" });
  await checkOverviewControls(page, "after pausing at " + width);

  // A new experiment saves to the draft, reopens with the same settings, and Discard removes it.
  await main.getByRole("link", { name: "+ New experiment" }).click();
  await page.getByRole("heading", { level: 1, name: "New experiment" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("new"), "1");
  checkUrl("on a new experiment");
  await page.getByLabel("Experiment key", { exact: true }).fill("audit-test");
  await page.getByLabel("Name", { exact: true }).fill("Audit test");
  await page.getByRole("combobox", { name: "Status", exact: true }).selectOption("running");
  await main.getByRole("alert").filter({ hasText: "checkout upsell block" }).waitFor();
  await page.getByRole("combobox", { name: "Location", exact: true }).selectOption("cart");
  assert.equal(await page.getByLabel("Placement slot").inputValue(), "before_total");
  await page.getByRole("spinbutton", { name: "Variant traffic (%)" }).fill("20");
  await checkSplit(page, 80, 20);
  await noOverflow("on a new experiment");
  await page.screenshot({ path: join(folder, `${prefix}-new-${width}.png`), fullPage: true });
  await page.getByRole("button", { name: "Save draft" }).click();
  await page.waitForURL((url) => url.searchParams.get("edit") === "audit-test");
  checkUrl("after saving a new experiment");
  const { entry } = (await storedDraft(page)).experiments["audit-test"];
  assert.deepEqual(
    [entry.surface, entry.slot, entry.status, entry.variants.map(({ weight }) => weight)],
    ["cart", "before_total", "running", [80, 20]],
  );
  await main.getByRole("link", { name: "Overview", exact: true }).click();
  await page.waitForURL(start);
  await main.getByRole("heading", { name: "Draft and other experiments" }).waitFor();
  await noOverflow("listing a new experiment");
  await main.getByRole("link", { name: "Edit audit-test", exact: true }).click();
  await page.getByRole("heading", { level: 1, name: "Edit experiment" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("edit"), "audit-test");
  checkUrl("reopening a new experiment");
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "Audit test");
  await checkSplit(page, 80, 20);
  assert.equal(await main.getByRole("alert").count(), 0, "Problem on the reopened experiment");
  await bar.getByRole("button", { name: "Discard" }).click();
  await page.waitForURL(start);
  await bar.waitFor({ state: "detached" });
  assert.equal(await storedDraft(page), null, "Draft left in storage");
  await checkOverviewControls(page, "after the new experiment at " + width);
}

/** Every type of new block fits the page while its settings are filled in. */
async function auditNewBlock(page, width, prefix) {
  const frames = page.locator(".preview-frame");
  await page.getByRole("main").getByRole("link", { name: "+ New block" }).click();
  await page.getByRole("heading", { level: 1, name: "New block" }).waitFor();
  const type = page.getByLabel("Block type");
  const steps = [
    ["callout_banner", [], "Good to know"],
    ["survey_card", [["Survey", "discovery"]], "How did you first hear about"],
    ["control_holdout", [["Experiment", "checkout-pair"]], "Control holdout (no offer)"],
    ["smart_cart_progress_bar", [["Currency code", "EUR"]], "\u20ac25.00 away from Free shipping"],
    ["smart_cart_cross_sell", [], "Sample product 3"],
    ["smart_cart_addon", [["Variant ID", "gift-wrap"]], "gift-wrap"],
    ["post_purchase_funnel", [["Variant ID", "teapot"]], "Accept offer"],
    ["upsell_offer", [], "Sample product 3"],
  ];
  for (const [value, fields, expected] of steps) {
    await type.selectOption(value);
    for (const [label, entry] of fields) {
      // A select's label also holds its option text, so only its role gives an exact name.
      const select = page.getByRole("combobox", { name: label, exact: true });
      if (await select.count()) await select.selectOption(entry);
      else await page.getByLabel(label, { exact: true }).fill(entry);
    }
    await frames.getByText(expected).first().waitFor();
    if (value === "smart_cart_progress_bar") {
      await page.getByLabel("Sample cart subtotal (EUR)").fill("60");
      await frames.getByText("All rewards unlocked").waitFor();
    }
    const overflow = await page.evaluate(horizontalOverflow);
    assert(overflow <= 0, `New ${value} overflows by ${overflow}px at ${width}`);
    await page.screenshot({
      path: join(folder, `${prefix}-${value}-${width}.png`),
      fullPage: true,
    });
  }
  const back = page.getByRole("main").getByRole("link", { name: "Blocks", exact: true });
  const list = page.getByRole("heading", { level: 1, name: "Blocks" });
  await back.click();
  await list.waitFor();
  await auditSavedBlocks(page, width, prefix, { back, list });
}

const POST_PURCHASE_SLOT = "purchase.checkout.post-purchase.render";
/** The settings of `from` that `like` names. */
const pick = (from, like) => Object.fromEntries(Object.keys(like).map((k) => [k, from[k]]));

/** New blocks save to the draft, reopen with the same settings, and leave nothing after Discard. */
async function auditSavedBlocks(page, width, prefix, { back, list }) {
  const main = page.getByRole("main");
  const bar = page.locator(".save-bar");
  const created = [
    {
      key: "audit-funnel",
      type: "post_purchase_funnel",
      fields: [
        ["Variant ID", "teapot"],
        ["Percent off (optional)", "15"],
        ["Timer in seconds (optional)", "90"],
      ],
      saved: { slot: POST_PURCHASE_SLOT, surface: "post_purchase" },
      row: ["steps", { variantId: "teapot", discountPercent: 15, timerSeconds: 90 }],
    },
    ...[
      ["JPY", "5000", 5000],
      ["KWD", "12.345", 12345],
    ].map(([currencyCode, threshold, thresholdCents]) => ({
      key: "audit-bar-" + currencyCode.toLowerCase(),
      type: "smart_cart_progress_bar",
      fields: [
        ["Currency code", currencyCode],
        ["Cart threshold", threshold],
      ],
      saved: { slot: "before_total", currencyCode },
      row: ["tiers", { thresholdCents, rewardType: "free_shipping" }],
    })),
  ];
  for (const [index, { key, type, fields, saved, row }] of created.entries()) {
    await main.getByRole("link", { name: "+ New block" }).click();
    await page.getByRole("heading", { level: 1, name: "New block" }).waitFor();
    await page.getByLabel("Block type").selectOption(type);
    await page.getByLabel("Block key", { exact: true }).fill(key);
    for (const [label, value] of fields) await page.getByLabel(label, { exact: true }).fill(value);
    await page.getByRole("button", { name: "Save draft" }).click();
    await page.waitForURL((url) => url.searchParams.get("edit") === key);
    const count = index + 1;
    await bar
      .getByText(`${count} draft ${count === 1 ? "change" : "changes"}`, { exact: true })
      .waitFor();

    const { entry } = (await storedDraft(page)).blocks[key];
    const [rows, expected] = row;
    assert.deepEqual(pick(entry, saved), saved, "Saved " + key);
    assert.deepEqual(pick(entry[rows][0], expected), expected, `Saved ${rows} of ${key}`);

    await back.click();
    await list.waitFor();
    await main.getByRole("link", { name: "Edit " + key, exact: true }).click();
    await page.getByRole("heading", { level: 1, name: "Edit block" }).waitFor();
    for (const [label, value] of [["Placement slot", saved.slot], ...fields])
      assert.equal(
        await page.getByLabel(label, { exact: true }).inputValue(),
        value,
        `${label} of reopened ${key}`,
      );
    assert.equal(await main.getByRole("alert").count(), 0, "Problem on reopened " + key);
    const overflow = await page.evaluate(horizontalOverflow);
    assert(overflow <= 0, `Saved ${key} overflows by ${overflow}px at ${width}`);
    await page.screenshot({
      path: join(folder, `${prefix}-${key}-${width}.png`),
      fullPage: true,
    });
    await back.click();
    await list.waitFor();
  }
  await bar.getByRole("button", { name: "Discard" }).click();
  await bar.waitFor({ state: "detached" });
  assert.equal(await storedDraft(page), null, "Draft left in storage");
  for (const { key } of created)
    assert.equal(await main.getByRole("link", { name: "Edit " + key }).count(), 0, "Left " + key);
  await checkBlockControls(page, "after saving new blocks at " + width);
}

/** One group of peer tabs, with exactly one marked current. */
async function expectPeerTab(page, name, labels, current) {
  const nav = page.getByRole("main").getByRole("navigation", { name, exact: true });
  await nav.locator('a[aria-current="page"]', { hasText: current }).waitFor();
  assert.deepEqual(await nav.getByRole("link").allTextContents(), labels, name);
  assert.equal(await nav.locator("a[aria-current]").count(), 1, name + " current tab");
  const [active, idle] = await Promise.all(
    ["a[aria-current]", "a:not([aria-current])"].map((selector) =>
      nav
        .locator(selector)
        .first()
        .evaluate((n) => getComputedStyle(n).borderBottomColor),
    ),
  );
  assert.notEqual(active, idle, name + " active underline");
  const overflow = await page.evaluate(horizontalOverflow);
  assert(overflow <= 0, `${name} overflows by ${overflow}px on ${current}`);
  return nav;
}

/** Placements and Rulesets link to each other. `query` is the embedded query the URL must keep. */
async function checkOffersTabs(page, query = "") {
  const labels = ["Placements", "Rulesets"];
  await page.goto(origin + "/blocks" + query, { waitUntil: "networkidle" });
  const placements = await expectPeerTab(page, "Offers views", labels, "Placements");
  await placements.getByRole("link", { name: "Rulesets" }).click();
  await page.waitForURL(origin + "/rulesets" + query);
  const rulesets = await expectPeerTab(page, "Offers views", labels, "Rulesets");
  // The live check calls the store, so the sample workspace never offers it.
  assert.equal(await page.getByRole("button", { name: "Run live check" }).count(), 0);
  await rulesets.getByRole("link", { name: "Placements" }).click();
  await page.waitForURL(origin + "/blocks" + query);
  await expectPeerTab(page, "Offers views", labels, "Placements");
}

/** The activity log is its own view, and leaving it restores the default configuration page. */
async function checkConfigActivity(page, width, prefix, embedded = false) {
  const labels = ["Review and publish", "Activity"];
  const review = origin + "/config" + (embedded ? "?embedded=1" : "");
  const activity = origin + "/config?view=activity" + (embedded ? "&embedded=1" : "");
  const response = await page.goto(activity, { waitUntil: "networkidle" });
  assert.equal(response.status(), 200);
  const main = page.getByRole("main");
  const tabs = await expectPeerTab(page, "Configuration views", labels, "Activity");
  assert.deepEqual(await main.locator("h2").allInnerTexts(), ["Activity log"]);
  assert.match(await main.innerText(), /Connect a live store to view history\./);
  assert.equal(await main.locator("form, button, textarea").count(), 0, "Activity is read-only");
  assert.deepEqual(await page.evaluate(bannedFonts), [], "Banned font in activity");
  await checkAccessibility(page);
  await page.screenshot({
    path: join(folder, `${prefix}config-activity-${width}.png`),
    fullPage: true,
  });
  await tabs.getByRole("link", { name: "Review and publish" }).click();
  await page.waitForURL(review);
  const back = await expectPeerTab(page, "Configuration views", labels, "Review and publish");
  assert.deepEqual(
    await main.locator("h2").allInnerTexts(),
    ["Change plan", "Guided builders", "convert-profile.json"],
    "Config section order after activity",
  );
  await back.getByRole("link", { name: "Activity" }).click();
  await page.waitForURL(activity);
  await expectPeerTab(page, "Configuration views", labels, "Activity");
}

const htmlMode = (page) => page.locator("html").getAttribute("data-ds-mode");
const background = (page, selector) =>
  page
    .locator(selector)
    .first()
    .evaluate((n) => getComputedStyle(n).backgroundColor);

/** Visible elements whose font stack names Inter or Instrument Serif. */
function bannedFonts() {
  return [...document.querySelectorAll("body *")]
    .filter((el) => el.getClientRects().length)
    .map((el) => getComputedStyle(el).fontFamily)
    .filter((family) => /\bInter\b|Instrument Serif/i.test(family));
}

// Stone-900 family fills are banned in Archway New v3 dark mode (Obsidian/Carbon only).
const STONE_900 = [
  "rgb(12, 10, 9)",
  "rgb(20, 18, 16)",
  "rgb(28, 25, 23)",
  "rgb(36, 33, 31)",
  "rgb(41, 37, 36)",
];
function stoneFills(banned) {
  const hits = [];
  for (const el of [document.documentElement, ...document.querySelectorAll("body, body *")]) {
    if (el !== document.documentElement && !el.getClientRects().length) continue;
    const fill = getComputedStyle(el).backgroundColor;
    if (banned.includes(fill)) hits.push(el.tagName + "." + el.className + " " + fill);
  }
  return hits;
}

try {
  if (envEmbeddedMode) await auditEnvEmbedded();
  else await auditDefault();
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}

async function auditDefault() {
  for (const [width, height] of viewports) {
    const { context, page } = await openContext(width, height);
    for (const [route, content] of routes) {
      console.log("Checking", width, route);
      const response = await page.goto(origin + route, { waitUntil: "networkidle" });
      assert.equal(response.status(), 200);
      await page.locator('[data-ds-surface="app"] h1').first().waitFor();
      const body = await page.locator("body").innerText();
      assert(body.includes(content), route);
      assert(body.includes("Sample workspace"), "Expected preview workspace");
      assert(body.includes("Sample data"), "Preview badge on " + route);
      assert.equal(
        await page.locator("header .breadcrumb").textContent(),
        "Convert / " + routeLabels[route],
        "Breadcrumb",
      );
      assert(!excluded.some((pattern) => pattern.test(body)), "Excluded brand on " + route);
      assert.equal(await page.evaluate(() => innerWidth), width);
      await checkAccessibility(page);
      assert.equal(await page.locator("html").getAttribute("data-ds-surface"), "app");
      if (route === "/") {
        assert.equal(await page.locator(".kpi").count(), 5);
        assert.equal(
          await page
            .locator(".kpi")
            .evaluateAll((nodes) =>
              nodes.every(
                (n) =>
                  getComputedStyle(n).fontWeight === "600" &&
                  !getComputedStyle(n).fontFamily.includes("Mono"),
              ),
            ),
          true,
        );
      }
      const report = await page.evaluate(
        async ([sansSource, monoSource]) => {
          const sansFont = new RegExp(sansSource);
          const monoFont = new RegExp(monoSource);
          await document.fonts.ready;
          const violations = [];
          const fonts = new Set();
          for (const el of document.querySelectorAll("body *")) {
            if (!el.getClientRects().length) continue;
            const style = getComputedStyle(el);
            if (style.visibility === "hidden") continue;
            fonts.add(style.fontFamily);
            const code = el.matches("code,pre,textarea");
            if (
              !(code ? monoFont : sansFont).test(style.fontFamily) ||
              /\bInter\b|Instrument Serif/i.test(style.fontFamily) ||
              (!code && !style.fontVariantNumeric.includes("tabular-nums"))
            )
              violations.push(el.tagName + " " + style.fontFamily);
          }
          const typography = Object.fromEntries(
            Object.entries({
              body: "body",
              h1: "h1",
              nav: "nav a",
              badge: '[data-slot="badge"]',
            }).map(([name, selector]) => {
              const node = document.querySelector(selector);
              return [name, node ? getComputedStyle(node).fontWeight : null];
            }),
          );
          typography.bodySpacing = getComputedStyle(document.body).letterSpacing;
          if (typography.body !== "400" || typography.bodySpacing !== "normal")
            violations.push("body typography " + JSON.stringify(typography));
          if (typography.h1 !== "600") violations.push("h1 weight " + typography.h1);
          if (typography.nav !== "500") violations.push("nav weight " + typography.nav);
          for (const pill of document.querySelectorAll('[data-slot="badge"]')) {
            if (getComputedStyle(pill).borderTopWidth !== "1px")
              violations.push("pill without border " + pill.textContent);
          }
          return {
            fonts: [...fonts],
            // Browsers fetch the mono face only once some visible text needs it.
            usesMono: [...document.querySelectorAll("code,pre,textarea")].some((el) =>
              el.checkVisibility(),
            ),
            loaded: [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family),
            typography,
            violations: [...new Set(violations)],
          };
        },
        [sans.source, mono.source],
      );
      report.overflow = await page.evaluate(horizontalOverflow);
      console.log(width, route, JSON.stringify(report));
      if (
        report.violations.length ||
        report.overflow > 0 ||
        !report.loaded.some((f) => f.includes("Instrument Sans")) ||
        (report.usesMono && !report.loaded.some((f) => f.includes("Geist Mono")))
      )
        errors.push(route + " " + width);

      await page.screenshot({
        path: join(folder, (route.slice(1) || "overview") + "-" + width + ".png"),
        fullPage: true,
      });
      async function checkOverflow(state) {
        const overflow = await page.evaluate(horizontalOverflow);
        assert(overflow <= 0, `${route} overflows by ${overflow}px after ${state} at ${width}`);
      }
      if (route === "/promos") {
        assert(body.includes("Get the next restock announcement"), "Missing preview overlay");
        const current = page.locator('nav[aria-label="Primary"] a[aria-current="page"]');
        assert.equal(await current.textContent(), "Promos");
        await checkPromoControls(page, "at " + width);
        await checkOverflow("rendering promo controls");
        await auditPromoEditor(page, width, "promo-editor");
      }
      if (route === "/surveys") {
        await checkSurveyControls(page, "at " + width);
        await auditSurveyEditor(page, width, "survey-editor");
      }
      if (route === "/blocks") {
        await checkBlockControls(page, "at " + width);
        await auditBlockEditor(page, width, "block-editor");
        await auditNewBlock(page, width, "new-block");
      }
      if (route === "/landing-pages") {
        await checkLandingPageControls(page, "at " + width);
        await auditLandingPageEditor(page, width, "landing-page-editor");
      }
      if (route === "/") {
        const calculator = page.getByLabel("Baseline conversion rate (%)");
        assert.equal(await calculator.isVisible(), false, "Calculator starts collapsed");
        await page.locator("summary", { hasText: /^Plan experiment$/ }).click();
        await calculator.waitFor({ state: "visible" });
        assert(await page.getByText("Tests a move from 4.0% to 4.6% conversion.").isVisible());
        await checkOverflow("opening Plan experiment");
        const wrapped = await page
          .locator('td[data-label="Lift"], td[data-label="p-value"], .range')
          .evaluateAll((nodes) =>
            nodes
              .filter((n) => getComputedStyle(n).whiteSpace !== "nowrap")
              .map((n) => n.textContent),
          );
        assert.deepEqual(wrapped, [], "Numbers may wrap");
        const method = page.getByText(/Wilson\/Newcombe 95%/);
        assert.equal(await method.isVisible(), false, "Method notes start collapsed");
        await page.locator("summary", { hasText: /^How results are calculated$/ }).click();
        await method.waitFor({ state: "visible" });
        await checkOverflow("opening How results are calculated");
        await checkOverviewControls(page, "at " + width);
        await auditExperimentEditor(page, width, "experiment-editor", null);
      }
      if (route === "/blocks") {
        const link = page.getByRole("link", { name: "Ruleset: Tableware pairings" }).first();
        await link.click();
        await page.waitForURL(origin + "/rulesets#ruleset-pairings");
        const target = page.locator("#ruleset-pairings");
        await target.waitFor();
        await page.waitForFunction(
          () =>
            getComputedStyle(document.getElementById("ruleset-pairings")).outlineStyle === "solid",
          null,
          { timeout: 2000 },
        );
        assert.match(await target.innerText(), /Used in 2 placements/);
        await checkOverflow("following a ruleset link");
        if (width <= 930) {
          await page.getByRole("button", { name: "Menu", exact: true }).click();
          await page.locator("#primary-nav a", { hasText: "Blocks" }).click();
          await page.waitForURL(origin + "/blocks");
          assert.equal(await page.locator("#primary-nav").isVisible(), false, "Menu after link");
        }
        await checkOffersTabs(page);
      }
      if (route === "/rulesets") {
        await page.getByLabel("Quantity").fill("1");
        const output = page.locator("p[aria-live]").first();
        assert.match(await output.innerText(), /coaster-set/);
        const sentence =
          "When subtotal is at least $50.00 and country is US, recommend linen-towel";
        assert(await page.getByText(sentence).isVisible(), "Rule reads as a sentence");
        await checkOverflow("quantity change");
        await page.getByLabel("Country").selectOption("CA");
        assert.match(await output.innerText(), /No match/);
        await checkOverflow("country change");
        await checkRulesetControls(page, "at " + width);
        await auditRulesetEditor(page, width, "ruleset-editor");
      }
      if (route === "/config") {
        assert.deepEqual(
          await page.locator("main h2").allInnerTexts(),
          ["Change plan", "Guided builders", "convert-profile.json"],
          "Config section order",
        );
        const saved = page.getByRole("button", { name: "Edit existing", exact: true });
        await saved.click();
        await page.getByLabel("Existing placement").selectOption("tableware-restock");
        assert.equal(await page.getByRole("checkbox", { name: "Enabled" }).isChecked(), false);
        await checkOverflow("editing a placement");
        await page.getByRole("tab", { name: "Survey", exact: true }).click();
        await saved.click();
        await page.getByRole("button", { name: "+ Add option" }).click();
        await checkOverflow("editing a survey");
        await checkAccessibility(page);
        await page.screenshot({
          path: join(folder, "config-edit-" + width + ".png"),
          fullPage: true,
        });
        await openTechnicalDetails(page);
        await openSourceJson(page);
        const editor = page.locator("#profile");
        assert.equal(await editor.evaluate((n) => getComputedStyle(n).whiteSpace), "pre");
        const [validate, reviewFill] = await Promise.all(
          ["Validate", "Review changes"].map((name) =>
            page
              .getByRole("button", { name, exact: true })
              .evaluate((n) => getComputedStyle(n).backgroundColor),
          ),
        );
        assert.notEqual(validate, reviewFill, "Validate must not share the primary fill");
        assert.equal(reviewFill, "rgb(15, 118, 110)");
        assert.match(
          await page.locator("code.digest").evaluate((n) => getComputedStyle(n).fontFamily),
          mono,
        );
        const profile = JSON.parse(await editor.inputValue());
        await editor.fill("{");
        await page.getByRole("button", { name: "Validate", exact: true }).click();
        await page
          .getByText(/invalid|malformed|syntax|valid JSON/i)
          .first()
          .waitFor({ timeout: 3000 });
        await checkOverflow("invalid JSON");
        profile.landingPages[0].enabled = false;
        await editor.fill(JSON.stringify(profile));
        await page.getByRole("button", { name: "Review changes", exact: true }).click();
        await checkChange(page, page.getByRole("main"), "enabled", "on", "off");
        await openTechnicalDetails(page);
        await page
          .locator("code")
          .filter({ hasText: /[a-f0-9]{64}/ })
          .first()
          .waitFor({ timeout: 5000 });
        assert.match(await page.locator("main").innerText(), /1 updated/);
        await checkOverflow("reviewing changes");
        await checkConfigActivity(page, width, "");
      }
      passed++;
    }
    await closeContext(context);
  }
  const expected = viewports.length * routes.length;
  assert.equal(passed, expected);
  console.log(`${passed}/${expected} light route checks passed`);

  await checkIcon();

  // The proxy resolves ?embedded=1 before render, so no sidebar is ever served; a caller cannot
  // fake the forwarded header.
  const rawEmbedded = await (await fetch(origin + "/?embedded=1")).text();
  assert(!/<aside\b/i.test(rawEmbedded), "SSR sidebar for ?embedded=1");
  assert(rawEmbedded.includes('data-embedded="true"'), "SSR embedded workspace");
  const spoofed = await (
    await fetch(origin + "/", { headers: { "x-archway-convert-embed-query": "1" } })
  ).text();
  assert(/<aside\b/i.test(spoofed), "Spoofed embed header must be ignored");
  console.log("embedded SSR ok");

  const darkRoutes = [
    "/",
    "/?edit=checkout-pair",
    "/surveys",
    "/rulesets?edit=pairings",
    "/config",
  ];
  let darkPassed = 0;
  for (const [width, height] of viewports.slice(0, 2)) {
    const { context, page } = await openContext(width, height, { colorScheme: "dark" });
    for (const route of darkRoutes) {
      console.log("Checking dark", width, route);
      const response = await page.goto(origin + route, { waitUntil: "networkidle" });
      assert.equal(response.status(), 200);
      // The CSP-hashable pre-paint script must run from <head>, before the body paints.
      const served = await response.text();
      const head = served.slice(0, served.indexOf("<body"));
      assert(head.includes("<script>" + themePrePaintScript + "</script>"), "Theme pre-paint");
      await page.locator('[data-ds-surface="app"] h1').first().waitFor();
      assert.equal(await htmlMode(page), "dark", `${route} dark at ${width}`);
      assert.equal(await background(page, "body"), "rgb(9, 9, 11)");
      assert.equal(await background(page, ".panel"), "rgb(22, 22, 26)");
      assert.deepEqual(await page.evaluate(stoneFills, STONE_900), [], "Stone-900 fill");
      assert.deepEqual(await page.evaluate(bannedFonts), [], "Banned font");
      assert((await page.evaluate(horizontalOverflow)) <= 0, `${route} dark overflow at ${width}`);
      if (route.includes("?edit=")) {
        // Focused editing hides the navigation and theme switch that the other routes check.
        const noun = route.startsWith("/rulesets") ? "ruleset" : "experiment";
        if (noun === "ruleset") await simulated(page, "linen-towel via linen");
        else {
          await checkSplit(page, 50, 50);
          assert.equal(await background(page, ".split-treatment"), "rgb(94, 234, 212)");
        }
        await checkAxe(page);
        await page.screenshot({
          path: join(folder, `dark-${noun}-editor-${width}.png`),
          fullPage: true,
        });
        darkPassed++;
        continue;
      }
      await checkAccessibility(page);
      if (route === "/config") {
        await openSourceJson(page);
        const reviewFill = await background(page, 'main button:text-is("Review changes")');
        assert.equal(reviewFill, "rgb(94, 234, 212)", "Dark primary fill");
        const ink = await page
          .getByRole("button", { name: "Review changes", exact: true })
          .evaluate((n) => getComputedStyle(n).color);
        assert.equal(ink, "rgb(9, 9, 11)", "Dark primary ink");
      }
      await page.screenshot({
        path: join(folder, "dark-" + (route.slice(1) || "overview") + "-" + width + ".png"),
        fullPage: true,
      });

      await page.getByRole("button", { name: "Switch to light mode" }).click();
      assert.equal(await htmlMode(page), "light");
      assert.equal(await background(page, "body"), "rgb(248, 247, 245)");
      await page.getByRole("button", { name: "Switch to dark mode" }).click();
      assert.equal(await htmlMode(page), "dark");
      assert.equal(await background(page, "body"), "rgb(9, 9, 11)");
      assert.equal(await page.evaluate(() => localStorage.getItem("archway-shell:theme")), "dark");

      if (width === 1440 && route === "/") {
        const toggle = page.getByRole("button", { name: "Collapse sidebar" });
        assert.equal(await toggle.getAttribute("aria-expanded"), "true");
        await toggle.click();
        const rail = () => page.locator("aside").evaluate((n) => n.getBoundingClientRect().width);
        assert.equal(await page.locator("html").getAttribute("data-sidebar"), "collapsed");
        assert.equal(await rail(), 72);
        await page.reload({ waitUntil: "networkidle" });
        assert.equal(await page.locator("html").getAttribute("data-sidebar"), "collapsed");
        assert.equal(await rail(), 72, "Collapsed rail persists");
        await checkAccessibility(page);
        const expand = page.getByRole("button", { name: "Expand sidebar" });
        assert.equal(await expand.getAttribute("aria-expanded"), "false");
        await expand.click();
        assert.equal(await page.locator("html").getAttribute("data-sidebar"), "expanded");
        assert.equal(await rail(), 248);
      }
      darkPassed++;
    }
    await closeContext(context);
  }
  console.log(`${darkPassed}/${2 * darkRoutes.length} dark route checks passed`);

  const embeddedRoutes = [
    "/",
    "/promos",
    "/surveys",
    "/blocks",
    "/rulesets",
    "/landing-pages",
    "/config",
  ];

  let embeddedPassed = 0;
  for (const [width, height] of viewports) {
    const { context, page } = await openContext(width, height);
    for (const route of embeddedRoutes) {
      console.log("Checking embedded", width, route);
      const response = await page.goto(origin + route + "?embedded=1", {
        waitUntil: "networkidle",
      });
      assert.equal(response.status(), 200);
      assert(!/<aside\b/i.test(await response.text()), `SSR sidebar on ${route} at ${width}`);
      await expectEmbedded(page, route);
      const body = await page.locator("body").innerText();
      assert(body.includes(routes.find(([path]) => path === route)[1]), route);
      assert(body.includes("Sample workspace"), "Expected preview workspace");
      await checkAccessibility(page);
      assert.deepEqual(await page.evaluate(bannedFonts), [], "Banned font");
      assert(
        (await page.evaluate(horizontalOverflow)) <= 0,
        `${route} embedded overflow at ${width}`,
      );
      await page.screenshot({
        path: join(folder, "embedded-" + (route.slice(1) || "overview") + "-" + width + ".png"),
        fullPage: true,
      });
      if (route === "/promos") {
        await checkPromoControls(page, "embedded at " + width);
        await auditPromoEditor(page, width, "embedded-promo-editor");
      }
      if (route === "/surveys") {
        await checkSurveyControls(page, "embedded at " + width);
        await auditSurveyEditor(page, width, "embedded-survey-editor");
      }
      if (route === "/rulesets") {
        await checkRulesetControls(page, "embedded at " + width);
        await auditRulesetEditor(page, width, "embedded-ruleset-editor");
      }
      if (route === "/landing-pages") {
        await checkLandingPageControls(page, "embedded at " + width);
        await auditLandingPageEditor(page, width, "embedded-landing-page-editor");
      }
      if (route === "/") {
        await checkOverviewControls(page, "embedded at " + width);
        await auditExperimentEditor(page, width, "embedded-experiment-editor", "1");
        await expectEmbedded(page, "after editing an experiment");

        // Primary nav keeps the host-provided embedded mode.
        await page
          .getByRole("navigation", { name: "Primary" })
          .getByRole("link", { name: "Rulesets", exact: true })
          .click();
        await page.waitForURL(origin + "/rulesets?embedded=1");
        await expectEmbedded(page, "after primary nav");

        // So do page content links, across a full reload.
        await page.goto(origin + "/?embedded=1", { waitUntil: "networkidle" });
        await page.getByRole("link", { name: /Inspect offers/ }).click();
        await page.waitForURL(origin + "/rulesets?embedded=1");
        await expectEmbedded(page, "after Inspect offers");
        await page.reload({ waitUntil: "networkidle" });
        await expectEmbedded(page, "after reload");

        // Dropping the query client-side restores the standalone shell without a reload.
        await page.goto(origin + "/?embedded=1", { waitUntil: "networkidle" });
        await expectEmbedded(page, "before pushState");
        await page.evaluate(() => history.pushState({}, "", "/"));
        await page.locator("aside").waitFor({ timeout: 2000 });
        assert.equal(await asideCount(page), 1, "Standalone sidebar after pushState");
        assert.equal(await page.locator('[data-embedded="true"]').count(), 0);
        assert((await page.evaluate(horizontalOverflow)) <= 0, `pushState overflow at ${width}`);
      }
      if (route === "/config") {
        // Toggling embedding client-side must keep the page mounted, so an unsaved draft survives.
        await openSourceJson(page);
        const editor = page.locator("#profile");
        const draft = (await editor.inputValue()).replace(/\s*$/, "\n") + "unsaved draft " + width;
        await editor.fill(draft);
        await page.evaluate(() => history.pushState({}, "", "/config"));
        await page.locator("aside").waitFor({ timeout: 2000 });
        assert.equal(await asideCount(page), 1, "Standalone sidebar after pushState on /config");
        assert.equal(await editor.inputValue(), draft, "Draft lost entering standalone");
        await page.evaluate(() => history.pushState({}, "", "/config?embedded=1"));
        await page.locator("aside").waitFor({ state: "detached", timeout: 2000 });
        assert.equal(await asideCount(page), 0, "Sidebar after returning to ?embedded=1");
        assert.equal(await editor.inputValue(), draft, "Draft lost re-entering embedded");
        console.log("config draft preserved across embedded toggles at", width);
        await checkConfigActivity(page, width, "embedded-", true);
      }
      if (route === "/blocks") {
        await checkBlockControls(page, "embedded at " + width);
        await auditBlockEditor(page, width, "embedded-block-editor");
        const hrefs = [
          ...new Set(
            await page
              .locator('main a[href^="/"]')
              .evaluateAll((links) => links.map((a) => a.getAttribute("href"))),
          ),
        ];
        const targets = hrefs.map((href) => new URL(href, origin).searchParams);
        assert(
          targets.some((query) => query.get("edit") === "pair") &&
            targets.some((query) => query.get("new") === "1"),
          "Blocks content links " + JSON.stringify(hrefs),
        );
        for (const href of hrefs) {
          await page.goto(origin + "/blocks?embedded=1", { waitUntil: "networkidle" });
          await page.locator(`main a[href="${href}"]`).first().click();
          await page.waitForURL(origin + href);
          assert.equal(new URL(page.url()).searchParams.get("embedded"), "1", href);
          await expectEmbedded(page, "after " + href);
        }
        await checkOffersTabs(page, "?embedded=1");
      }
      embeddedPassed++;
    }
    await closeContext(context);
  }
  const embeddedExpected = viewports.length * embeddedRoutes.length;
  assert.equal(embeddedPassed, embeddedExpected);
  console.log(`${embeddedPassed}/${embeddedExpected} embedded route checks passed`);
}

/** CONVERT_ADMIN_EMBEDDED=1: every route is the Tier-1 workspace and in-app links stay clean. */
async function auditEnvEmbedded() {
  await checkIcon();
  for (const route of ["/", "/blocks"]) {
    const raw = await (await fetch(origin + route)).text();
    assert(!/<aside\b/i.test(raw), "SSR sidebar on " + route);
    assert(raw.includes('data-embedded="true"'), "SSR embedded workspace on " + route);
  }
  console.log("env-embedded SSR ok");

  const embeddedRoutes = [
    "/",
    "/promos",
    "/surveys",
    "/blocks",
    "/rulesets",
    "/landing-pages",
    "/config",
  ];

  let envPassed = 0;
  for (const [width, height] of viewports) {
    const { context, page } = await openContext(width, height);
    for (const route of embeddedRoutes) {
      console.log("Checking env-embedded", width, route);
      const response = await page.goto(origin + route, { waitUntil: "networkidle" });
      assert.equal(response.status(), 200);
      assert(!/<aside\b/i.test(await response.text()), `SSR sidebar on ${route} at ${width}`);
      await expectEnvEmbedded(page, route);
      const body = await page.locator("body").innerText();
      assert(body.includes(routes.find(([path]) => path === route)[1]), route);
      assert(body.includes("Sample workspace"), "Expected preview workspace");
      assert(!excluded.some((pattern) => pattern.test(body)), "Excluded brand on " + route);
      await checkAccessibility(page);
      assert.deepEqual(await page.evaluate(bannedFonts), [], "Banned font");
      assert((await page.evaluate(horizontalOverflow)) <= 0, `${route} env overflow at ${width}`);
      await page.screenshot({
        path: join(folder, "env-" + (route.slice(1) || "overview") + "-" + width + ".png"),
        fullPage: true,
      });
      if (route === "/promos") {
        await checkPromoControls(page, "env-embedded at " + width);
        await auditPromoEditor(page, width, "env-promo-editor");
      }
      if (route === "/surveys") {
        await checkSurveyControls(page, "env-embedded at " + width);
        await auditSurveyEditor(page, width, "env-survey-editor");
      }
      if (route === "/rulesets") {
        await checkRulesetControls(page, "env-embedded at " + width);
        await auditRulesetEditor(page, width, "env-ruleset-editor");
      }
      if (route === "/landing-pages") {
        await checkLandingPageControls(page, "env-embedded at " + width);
        await auditLandingPageEditor(page, width, "env-landing-page-editor");
      }
      if (route === "/") {
        await checkOverviewControls(page, "env-embedded at " + width);
        await auditExperimentEditor(page, width, "env-experiment-editor", null);
        await expectEnvEmbedded(page, "after editing an experiment");
        await page.getByRole("link", { name: /Inspect offers/ }).click();
        await page.waitForURL(origin + "/rulesets");
        await expectEnvEmbedded(page, "after Inspect offers");
        await page.reload({ waitUntil: "networkidle" });
        await expectEnvEmbedded(page, "after reload");
      }
      if (route === "/blocks") {
        await checkBlockControls(page, "env-embedded at " + width);
        await auditBlockEditor(page, width, "env-block-editor");
        const hrefs = [
          ...new Set(
            await page
              .locator('main a[href^="/"]')
              .evaluateAll((links) => links.map((a) => a.getAttribute("href"))),
          ),
        ];
        const targets = hrefs.map((href) => new URL(href, origin).searchParams);
        assert(
          targets.some((query) => query.get("edit") === "pair") &&
            targets.some((query) => query.get("new") === "1"),
          "Blocks content links " + JSON.stringify(hrefs),
        );
        for (const href of hrefs) {
          await page.goto(origin + "/blocks", { waitUntil: "networkidle" });
          await page.locator(`main a[href="${href}"]`).first().click();
          await page.waitForURL(origin + href);
          await expectEnvEmbedded(page, "after " + href);
        }
        await checkOffersTabs(page);
      }
      if (route === "/config") await checkConfigActivity(page, width, "env-");
      envPassed++;
    }
    await closeContext(context);
  }
  const expected = viewports.length * embeddedRoutes.length;
  assert.equal(envPassed, expected);
  console.log(`${envPassed}/${expected} env-embedded route checks passed`);
}
