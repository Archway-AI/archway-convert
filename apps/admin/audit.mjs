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
  [320, 780],
];
const routes = Object.entries({
  "/": "Traffic mismatch",
  "/experiments": "Checkout pairings",
  "/rulesets": "Tableware pairings",
  "/blocks": "Complete the set",
  "/promos": "Free shipping on the studio collection",
  "/surveys": "Thank-you page, after details",
  "/landing-pages": "The studio collection",
  "/config": "No changes to publish",
});

const routeLabels = {
  "/": "Overview",
  "/experiments": "Experiments",
  "/rulesets": "Offer rules",
  "/config?view=activity": "Activity",
  "/blocks": "Blocks",
  "/promos": "Promos",
  "/surveys": "Surveys",
  "/landing-pages": "Landing pages",
  "/config": "Publish",
};

let axePath;
try {
  axePath = createRequire(import.meta.url).resolve("axe-core");
} catch (error) {
  if (error.code !== "MODULE_NOT_FOUND") throw error;
  console.log("axe-core unavailable, running built-in accessibility checks");
}

const editKey = (url) =>
  url.pathname.startsWith("/experiments/")
    ? url.pathname.split("/").pop()
    : url.searchParams.get("edit");
const more = (page, key) =>
  page
    .getByRole("link", { name: "Edit " + key, exact: true })
    .locator("..")
    .locator("summary")
    .click();
const token = (page, name) =>
  page.evaluate((variable) => {
    const probe = document.createElement("span");
    probe.style.color = "var(" + variable + ")";
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, name);
async function choose(trigger, value) {
  const label =
    (await trigger
      .locator("xpath=ancestor::label")
      .locator("option")
      .evaluateAll(
        (options, id) => options.find((o) => o.value === "v" + id)?.textContent,
        value,
      )) ??
    {
      "tableware-restock": "tableware-restock",
      US: "United States",
      CA: "Canada",
      before: "Before submitting",
      submitted: "After submitting",
    }[value];
  assert(label, "Missing option " + value);
  await trigger.click();
  await trigger.page().getByRole("option", { name: label, exact: true }).click();
}
async function checkAccessibility(page) {
  const main = page.getByRole("main");
  assert(await main.isVisible(), "Missing main landmark");
  const h1 = page.getByRole("heading", { level: 1, name: /\S/ });
  assert.equal(await h1.count(), 1, "One named h1");
  assert(await h1.isVisible(), "Missing named h1");
  if (await isFramed(page)) await checkFrameMenu(page);
  else {
    const nav = page.getByRole("navigation", { name: "Primary" });
    assert(await nav.isVisible(), "Missing primary navigation");
    assert.equal(
      await nav.getByRole("link", { name: /\S/ }).count(),
      Object.keys(routeLabels).length,
    );
  }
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
}

async function checkAxe(page) {
  if (!axePath) return;
  await page.addScriptTag({ path: axePath });
  const violations = await page.evaluate(async () =>
    (await window.axe.run()).violations.map(({ id, nodes }) => [id, nodes.map((n) => n.target)]),
  );
  assert.deepEqual(violations, []);
}

/** The shared menu, in served HTML. */
const FRAME = /class="aui-frame"/;
const isFramed = async (page) => (await page.locator(".aui-frame").count()) > 0;

/** The shared menu lists every page: in the left column or in the phone menu. */
async function checkFrameMenu(page) {
  const { width } = page.viewportSize();
  const phone = width < 768;
  if (phone) await page.getByRole("button", { name: "Open menu" }).click();
  const menu = phone
    ? page.getByRole("dialog", { name: "Menu" })
    : page.getByRole("navigation", { name: "Convert" });
  await menu.waitFor();
  for (const [path, label] of Object.entries(routeLabels)) {
    const link = menu.getByRole("link", { name: label, exact: true });
    assert.equal(await link.getAttribute("href"), path);
    assert(await link.isVisible(), `Missing ${label} in the menu at ${width}`);
    assert((await link.innerText()).includes(label), `${label} label at ${width}`);
  }
  const overflow = await page.evaluate(horizontalOverflow);
  assert(overflow <= 0, `Menu overflows by ${overflow}px at ${width}`);
  if (!phone) return;
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
}

/** Switches light and dark, from the account menu or the embedded header. */
async function switchMode(page, mode) {
  if (await isFramed(page)) {
    await page.getByRole("button", { name: /^Account/ }).click();
    await page.getByRole("menuitemradio", { name: mode, exact: false }).click();
    await page.keyboard.press("Escape");
  } else await page.getByRole("button", { name: `Switch to ${mode} mode` }).click();
}

function horizontalOverflow() {
  return Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - innerWidth;
}

const browser = await chromium.launch({
  ...(process.env.CONVERT_AUDIT_CHROMIUM
    ? { executablePath: process.env.CONVERT_AUDIT_CHROMIUM }
    : {}),
  env: { HOME: process.env.HOME, PATH: process.env.PATH },
});
const errors = [];

/** A preview-only browser context: errors are recorded, other origins and redirects are refused. */
async function openContext(width, height, log, options) {
  const context = await browser.newContext({
    viewport: { width, height },
    serviceWorkers: "block",
    ...options,
  });
  const page = await context.newPage();
  const record = (message) => {
    const detail = width + " " + new URL(page.url()).pathname + " " + message;
    log(detail);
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

/** In-flight Next prefetches can still be inside the route handler; wait for them before closing the context. */
async function closeContext(context) {
  await context.unrouteAll({ behavior: "wait" });
  await context.close();
}

// Wait for the preview header and its fonts, independent of background prefetches.
async function visit(page, url) {
  const response = url ? await page.goto(url) : await page.reload();
  if (response.status() === 200) {
    await page.getByText("Sample data", { exact: true }).first().waitFor();
    await page.evaluate(() => document.fonts.ready);
  }
  return response;
}

async function runRoutes({ mode, sizes, paths }, check) {
  const jobs = sizes.flatMap(([width, height]) => paths.map((route) => ({ width, height, route })));
  const options = mode === "dark" ? { colorScheme: "dark" } : {};
  let failure;

  async function worker() {
    while (jobs.length && !failure) {
      const { width, height, route } = jobs.shift();
      const label = [mode, width, route].join(" ");
      const lines = ["Checking " + label];
      const log = (...parts) => lines.push(parts.join(" "));
      try {
        const { context, page } = await openContext(width, height, log, options);
        try {
          await check(page, width, route, log);
        } finally {
          await closeContext(context);
        }
      } catch (cause) {
        log("Failed", label, cause);
        failure ??= new Error("Audit failed at " + label, { cause });
      } finally {
        console.log(lines.join("\n"));
      }
    }
  }

  // Drain in-flight checks before closing the browser, even on failure.
  await Promise.all(Array.from({ length: 3 }, worker));
  if (failure) throw failure;
}

/** The raw editor starts collapsed on /config, below the change plan and the guided builders. */
async function openSourceJson(page) {
  assert.equal(await page.locator("#profile").isVisible(), false, "Source JSON starts collapsed");
  if (!(await page.getByRole("button", { name: "Source JSON", exact: true }).isVisible()))
    await page.locator("summary", { hasText: "For developers" }).click();
  await page.getByRole("button", { name: "Source JSON", exact: true }).click();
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
    .filter({ has: page.locator(`strong:text-is(${JSON.stringify(path)})`) })
    .or(
      scope
        .locator(".publish-plan-row")
        .filter({ has: page.locator("p.muted").filter({ hasText: path.toLowerCase() }) }),
    );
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
  if (!(await page.locator("#profile").isVisible())) await openSourceJson(page);
  await page.locator("code.digest").waitFor({ state: "visible" });
}

async function discardAll(page) {
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review changes" });
  await review.getByText("All checks passed", { exact: true }).waitFor();
  const publish = review.getByRole("button", { name: /^Publish \d+ changes?$/ });
  assert.equal(
    await publish.evaluate((button) => !!button.closest(".aui-frame__heading")),
    false,
    "The header must not demote the primary action inside review",
  );
  const confirmation = page.waitForEvent("dialog").then(async (prompt) => {
    assert.match(prompt.message(), /Discard all \d+ draft changes? from .+\?/);
    await prompt.accept();
  });
  await Promise.all([
    review.getByRole("button", { name: "Discard all", exact: true }).click(),
    confirmation,
  ]);
}
const frameCount = (page) => page.locator(".aui-frame").count();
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
  assert.equal(await frameCount(page), 0, "Shared menu " + label);
  assert.deepEqual(await unsuffixedLinks(page), [], "Link drops ?embedded=1 " + label);
}

async function expectEnvEmbedded(page, label) {
  await page.locator('[data-embedded="true"] h1').first().waitFor();
  assert(await page.locator('[data-embedded="true"]').isVisible(), "Workspace " + label);
  assert.equal(await frameCount(page), 0, "Shared menu " + label);
  assert.equal(new URL(page.url()).searchParams.has("embedded"), false, "URL " + label);
  assert.deepEqual(await suffixedLinks(page), [], "Link carries embedded= " + label);
}

/** Back on an area's list: its title shows, and no editor is open. */
async function expectList(page, name) {
  await page.getByRole("heading", { level: 1, name }).waitFor();
  await page.locator(".back-link").waitFor({ state: "detached" });
}

/** The stored draft of the sample workspace, or null when there is none. */
const storedDraft = (page) =>
  page.evaluate(() => JSON.parse(sessionStorage.getItem("archway-convert:draft:v1:sample")));

/** Both sample promos can be edited and duplicated in place, and there is no draft yet. */
async function checkPromoControls(page, label) {
  const main = page.getByRole("main");
  for (const key of ["studio-weekend-shipping", "tableware-restock"]) {
    assert(await main.getByRole("link", { name: "Edit " + key }).isVisible(), "Edit " + label);
    await more(page, key);
    const duplicate = main.getByRole("button", { name: "Duplicate " + key });
    assert(await duplicate.isVisible(), "Duplicate " + label);
    await more(page, key);
    const expand = main
      .getByRole("row")
      .filter({
        has: page.getByRole("link", { name: "Edit " + key, exact: true }),
      })
      .locator(".aui-table__expand button");
    await expand.click();
    await checkTechnicalDetails(page, [key], label);
    if (key === "studio-weekend-shipping") {
      // The sample deadline passes in January 2027, so either state is correct.
      assert.match(await main.innerText(), /Fixed, (?:active until|ended) Jan 11, 2027/);
    }
    await expand.click();
  }
  assert(await main.getByRole("link", { name: "New promo" }).isVisible(), "New promo " + label);
  assert.equal(await page.locator(".save-bar").count(), 0, "Save bar without changes " + label);
}

/** Edit, preview, stage, review and discard one promo, ending back on a clean /promos. */
async function openDeviceComparison(page) {
  const compare = page.getByRole("button", { name: "Compare devices" });
  if (!(await compare.isVisible())) {
    const menu = page
      .locator(".device-heading summary, form > details:has(.editor-extras button) > summary")
      .first();
    if (!(await menu.evaluate((el) => el.parentElement.open))) await menu.click();
  }
  await compare.click();
  const dialog = page.getByRole("dialog", { name: "Compare devices" });
  await dialog.waitFor();
  return dialog;
}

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
  await page.getByRole("heading", { level: 1, name: /shipping|restock|copy/i }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("edit"), "studio-weekend-shipping");
  const back = page.getByRole("main").getByRole("link", { name: "Promos", exact: true });
  assert(await back.isVisible(), "Missing back link");
  assert(await back.getAttribute("href"), "Back link destination");
  await page.getByRole("heading", { name: "Preview", exact: true }).waitFor();
  await noOverflow("on open");

  await page.getByLabel("Message", { exact: true }).fill(message);
  const frames = page.locator(".preview-frame");
  await frames.getByText(message).waitFor();
  await page.getByLabel(/Free shipping threshold/).fill("80");
  await page
    .getByLabel("Message below the threshold", { exact: true })
    .fill("Spend {remaining} more");
  await frames.getByText("Spend $40.00 more").waitFor();
  assert.equal(await frames.locator("progress").getAttribute("value"), "50");
  const comparison = await openDeviceComparison(page);
  const comparedFrames = comparison.locator(".preview-frame");
  assert.equal(await comparedFrames.count(), 2, "Compare devices shows both frames");
  const [desktop, mobile] = await Promise.all(
    [0, 1].map((i) => comparedFrames.nth(i).boundingBox()),
  );
  if (mobile.y === desktop.y) assert(mobile.x >= desktop.x + desktop.width, "Devices side by side");
  else assert(mobile.y >= desktop.y + desktop.height, "Devices stacked");
  assert(mobile.width <= 390, "Phone frame width " + mobile.width);
  await noOverflow("comparing devices");
  await comparison.getByRole("button", { name: "Close", exact: true }).click();
  await comparison.waitFor({ state: "detached" });

  await page.locator(".device-heading summary:focus, .editor-extras button:focus").waitFor();
  const threshold = page.getByLabel(/Free shipping threshold/);
  await threshold.clear();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  assert(
    await threshold.evaluate((field) => field === document.activeElement),
    "Next edit keeps focus",
  );
  assert.equal(await threshold.inputValue(), "");
  await page.getByLabel("Message", { exact: true }).fill(message);

  await page.getByRole("button", { name: "Save draft" }).click();
  const bar = page.locator(".save-bar");
  await bar.getByText("1 change not published yet", { exact: true }).waitFor();
  await noOverflow("with the save bar");
  await shot("staged");
  assert.deepEqual(await page.evaluate(bannedFonts), [], "Banned font in promo editor");
  for (const role of ["button", "link", "textbox", "combobox", "checkbox"])
    assert.equal(await page.getByRole(role, { name: /^\s*$/ }).count(), 0, "Unnamed " + role);

  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Review changes" });
  await checkChange(page, dialog, "Message 1", "Free shipping on the studio collection", message);
  assert(
    await dialog.getByRole("button", { name: "Publish 1 change" }).isDisabled(),
    "Preview apply",
  );
  assert(await dialog.getByText("Publish is unavailable in preview.").isVisible());
  await noOverflow("reviewing");
  await checkDialogOverflow(dialog, width);
  await page.screenshot({ path: join(folder, `${prefix}-review-${width}.png`) });
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });

  await discardAll(page);
  await page.waitForURL(start);
  await expectList(page, "Promos");
  await bar.waitFor({ state: "detached" });
  assert.equal(await storedDraft(page), null, "Draft left in storage");

  // A duplicate opens in the editor, and going back lists it without opening it again.
  await more(page, "tableware-restock");
  await page.getByRole("button", { name: "Duplicate tableware-restock" }).click();
  await page.waitForURL((url) => url.searchParams.get("edit") === "tableware-restock-copy");
  await page.getByRole("heading", { level: 1, name: /shipping|restock|copy/i }).waitFor();
  await back.click();
  await page.waitForURL(start);
  await more(page, "tableware-restock-copy");
  await page.getByRole("button", { name: "Remove draft of tableware-restock-copy" }).waitFor();
  await noOverflow("listing a draft");
  await discardAll(page);
  await bar.waitFor({ state: "detached" });
  await checkPromoControls(page, "after Discard at " + width);
  await noOverflow("after Discard");
}

/** The sample survey can be edited and duplicated in place, and there is no draft yet. */
async function checkSurveyControls(page, label) {
  const main = page.getByRole("main");
  assert(await main.getByRole("link", { name: "Edit discovery" }).isVisible(), "Edit " + label);
  await more(page, "discovery");
  assert(
    await main.getByRole("button", { name: "Duplicate discovery" }).isVisible(),
    "Duplicate " + label,
  );
  await more(page, "discovery");
  const start = page.url();
  await main.getByRole("link", { name: /^Open answers for / }).click();
  await checkTechnicalDetails(page, ["discovery", "archway_convert.attribution_source"], label);
  await main.getByRole("link", { name: "Surveys", exact: true }).click();
  await page.waitForURL(start);
  assert(await main.getByRole("link", { name: "New survey" }).isVisible(), "New survey " + label);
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
  await page.waitForURL((url) => url.searchParams.get("edit") === "discovery");
  await page.getByRole("heading", { level: 1, name: /hear/i }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("edit"), "discovery");
  const back = page.getByRole("main").getByRole("link", { name: "Surveys", exact: true });
  assert(await back.isVisible(), "Missing back link");
  assert(await back.getAttribute("href"), "Back link destination");
  await page.getByRole("heading", { name: "Preview", exact: true }).waitFor();
  await noOverflow("on open");

  const frames = page.locator(".preview-frame");
  await page.getByLabel("Question", { exact: true }).fill(prompt);
  await frames.getByText(prompt).waitFor();
  await page.getByLabel("Option 1", { exact: true }).fill("Search engine");
  await page.getByRole("button", { name: "Add answer" }).click();
  await page.getByLabel("Option 5", { exact: true }).fill("Trade show");
  await frames.getByText("Trade show").waitFor();
  await page.getByLabel("Thank-you code (optional)").fill("THANKS10");
  await page.getByLabel("Code label").fill("10% off your next order");
  const type = page.getByLabel("Kind");
  for (const [value, control] of [
    ["multi_response", "[role=checkbox]"],
    ["nps", '[aria-label="Score from 0 to 10"]'],
    ["open_ended", "textarea"],
    ["date", '[placeholder="Choose date"]'],
    ["single_choice", "[type=radio]"],
  ]) {
    await choose(type, value);
    await frames.locator(control).first().waitFor();
    await noOverflow("previewing " + value);
  }
  const comparison = await openDeviceComparison(page);
  const comparedFrames = comparison.locator(".preview-frame");
  assert.equal(await comparedFrames.count(), 2, "Compare devices shows both frames");
  const [desktop, mobile] = await Promise.all(
    [0, 1].map((i) => comparedFrames.nth(i).boundingBox()),
  );
  if (mobile.y === desktop.y) assert(mobile.x >= desktop.x + desktop.width, "Devices side by side");
  else assert(mobile.y >= desktop.y + desktop.height, "Devices stacked");
  assert(mobile.width <= 390, "Phone frame width " + mobile.width);
  await noOverflow("comparing devices");
  await comparison.getByRole("button", { name: "Close", exact: true }).click();
  await choose(page.getByLabel("Show the preview as"), "submitted");
  await frames.getByText("THANKS10").waitFor();
  await noOverflow("after submitting");
  await choose(page.getByLabel("Show the preview as"), "before");

  await page.getByRole("button", { name: "Save draft" }).click();
  const bar = page.locator(".save-bar");
  await bar.getByText("1 change not published yet", { exact: true }).waitFor();
  await noOverflow("with the save bar");
  await shot("staged");
  assert.deepEqual(await page.evaluate(bannedFonts), [], "Banned font in survey editor");
  for (const role of ["button", "link", "textbox", "combobox", "checkbox", "radio"])
    assert.equal(await page.getByRole(role, { name: /^\s*$/ }).count(), 0, "Unnamed " + role);

  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Review changes" });
  for (const [path, before, after] of [
    ["Prompt", "How did you first hear about Fieldwork Goods?", prompt],
    ["Answer 1 · Label", "Search", "Search engine"],
    ["Incentive · Coupon code", "not set", "THANKS10"],
  ])
    await checkChange(page, dialog, path, before, after);
  assert.equal(
    await dialog.locator("details code", { hasText: "options.search.label" }).count(),
    1,
  );
  assert(
    await dialog.getByRole("button", { name: "Publish 1 change" }).isDisabled(),
    "Preview apply",
  );
  assert(await dialog.getByText("Publish is unavailable in preview.").isVisible());
  await noOverflow("reviewing");
  await checkDialogOverflow(dialog, width);
  await page.screenshot({ path: join(folder, `${prefix}-review-${width}.png`) });
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });

  await discardAll(page);
  await page.waitForURL(start);
  await expectList(page, "Surveys");
  await bar.waitFor({ state: "detached" });
  assert.equal(await storedDraft(page), null, "Draft left in storage");

  // A duplicate opens in the editor, and going back lists it without opening it again.
  await more(page, "discovery");
  await page.getByRole("button", { name: "Duplicate discovery" }).click();
  await page.waitForURL((url) => url.searchParams.get("edit") === "discovery-copy");
  await page.getByRole("heading", { level: 1, name: /hear|survey/i }).waitFor();
  await back.click();
  await page.waitForURL(start);
  await more(page, "discovery-copy");
  await page.getByRole("button", { name: "Remove draft of discovery-copy" }).waitFor();
  await noOverflow("listing a draft");
  await shot("list-draft");
  await discardAll(page);
  await bar.waitFor({ state: "detached" });
  await checkSurveyControls(page, "after Discard at " + width);
  await noOverflow("after Discard");
}

/** Every entry of a list can be edited and duplicated in place, and there is no draft yet. */
async function checkEntryControls(page, { keys, codes, create }, label) {
  const main = page.getByRole("main");
  for (const key of keys) {
    const edit = main.getByRole("link", { name: "Edit " + key, exact: true });
    await edit.waitFor({ state: "visible" });
    assert(await edit.isVisible(), `Edit ${key} ${label}`);
    await more(page, key);
    const duplicate = main.getByRole("button", { name: "Duplicate " + key, exact: true });
    assert(await duplicate.isVisible(), `Duplicate ${key} ${label}`);
    await more(page, key);
  }
  if (create.includes("landing")) {
    const expand = main.locator(".aui-table__expand button").first();
    await expand.click();
    await checkTechnicalDetails(page, codes, label);
    await expand.click();
  } else
    for (const code of codes)
      assert(!(await main.getByText(code, { exact: true }).count()), "Raw ID on list " + code);
  assert(await main.getByRole("link", { name: create }).isVisible(), create + " " + label);
  assert.equal(await page.locator(".save-bar").count(), 0, "Save bar without changes " + label);
}
const checkBlockControls = (page, label) =>
  checkEntryControls(
    page,
    {
      keys: ["pair", "baseline", "source", "care", "cart-offer", "final-offer"],
      codes: ["pair", "survey_card"],
      create: "New block",
    },
    label,
  );
const checkLandingPageControls = (page, label) =>
  checkEntryControls(
    page,
    { keys: ["studio"], codes: ["studio/tableware"], create: "New landing page" },
    label,
  );

const checkRulesetControls = (page, label) =>
  checkEntryControls(
    page,
    {
      keys: ["pairings", "wrapping"],
      codes: ["pairings", "linen", "coasters"],
      create: "New rule set",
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

  if (noun === "experiment") await revealExperimentActions(page, key);
  await main.getByRole("link", { name: "Edit " + key, exact: true }).click();
  await page.locator(".focused-form form").waitFor();
  assert.equal(editKey(new URL(page.url())), key);
  checkUrl("editing " + key);
  const back = main.getByRole("link", { name: list, exact: true });
  assert(await back.isVisible(), "Missing back link");
  assert(await back.getAttribute("href"), "Back link destination");
  if (noun === "experiment") await page.getByLabel(preview, { exact: true }).waitFor();
  else await page.getByRole("heading", { name: preview, exact: true }).waitFor();
  await noOverflow("on open");

  const frames = page.locator(".preview-frame");
  await change(page, frames);
  await noOverflow("after changes");
  // A simulator has no device frames to compare.
  if (devices) {
    const comparison = await openDeviceComparison(page);
    const comparedFrames = comparison.locator(".preview-frame");
    assert.equal(await comparedFrames.count(), 2, "Compare devices shows both frames");
    const [desktop, mobile] = await Promise.all(
      [0, 1].map((i) => comparedFrames.nth(i).boundingBox()),
    );
    if (mobile.y === desktop.y)
      assert(mobile.x >= desktop.x + desktop.width, "Devices side by side");
    else assert(mobile.y >= desktop.y + desktop.height, "Devices stacked");
    assert(mobile.width <= 390, "Phone frame width " + mobile.width);
    // The frame clips its content, so page overflow does not cover it.
    const clipped = await comparedFrames.evaluateAll((nodes) =>
      nodes.map((n) => n.scrollWidth - n.clientWidth),
    );
    assert(Math.max(...clipped) <= 0, `${noun} preview clips content by ${clipped} at ${width}`);
    await noOverflow("comparing devices");
    await comparison.getByRole("button", { name: "Close", exact: true }).click();
  }

  await page.getByRole("button", { name: "Save draft" }).click();
  const bar = page.locator(".save-bar");
  await bar.getByText("1 change not published yet", { exact: true }).waitFor();
  await noOverflow("with the save bar");
  await shot("staged");
  assert.deepEqual(await page.evaluate(bannedFonts), [], `Banned font in ${noun} editor`);
  for (const role of ["button", "link", "textbox", "spinbutton", "combobox", "checkbox"])
    assert.equal(await page.getByRole(role, { name: /^\s*$/ }).count(), 0, "Unnamed " + role);
  await checkAxe(page);

  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Review changes" });
  for (const [path, before, after] of reviewed)
    await checkChange(page, dialog, path, before, after);
  assert(
    await dialog.getByRole("button", { name: "Publish 1 change" }).isDisabled(),
    "Preview apply",
  );
  assert(await dialog.getByText("Publish is unavailable in preview.").isVisible());
  await noOverflow("reviewing");
  await checkDialogOverflow(dialog, width);
  await page.screenshot({ path: join(folder, `${prefix}-review-${width}.png`) });
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });

  await discardAll(page);
  await page.waitForURL(start);
  await expectList(page, list);
  await bar.waitFor({ state: "detached" });
  assert.equal(await storedDraft(page), null, "Draft left in storage");

  // A duplicate opens in the editor, and going back lists it without opening it again.
  const copy = key + "-copy";
  if (noun === "experiment") await revealExperimentActions(page, key);
  await more(page, key);
  await page.getByRole("button", { name: "Duplicate " + key, exact: true }).click();
  await page.waitForURL((url) => editKey(url) === copy);
  await page.locator(".focused-form form").waitFor();
  checkUrl("editing " + copy);
  await back.click();
  await page.waitForURL(start);
  if (noun === "experiment") await revealExperimentActions(page, copy);
  await more(page, copy);
  await page.getByRole("button", { name: "Remove draft of " + copy }).waitFor();
  await noOverflow("listing a draft");
  await shot("list-draft");
  await discardAll(page);
  await bar.waitFor({ state: "detached" });
  await checkControls(page, "after Discard at " + width);
  await noOverflow("after Discard");
}

const auditBlockEditor = (page, width, prefix) =>
  auditEntryEditor(page, width, prefix, {
    key: "pair",
    list: "Blocks",
    noun: "block",
    preview: "Preview",
    async change(editor, frames) {
      await editor.getByLabel("Heading", { exact: true }).fill("Finish the table");
      await frames.getByText("Finish the table").waitFor();
      await editor.getByLabel("Quantity breaks (optional)").fill("2:10, 4:15");
      await frames.getByText("Buy 4+: 15% off").waitFor();
      await editor.getByLabel("Most products").fill("3");
      await editor.getByLabel(/Sample cart subtotal/).fill("9200");
      await frames.getByText("linen-towel").waitFor();
      assert.equal(await frames.locator(".preview-offer-card").count(), 1);
    },
    reviewed: [
      ["Heading", "Complete the set", "Finish the table"],
      ["Most products", "1", "3"],
    ],
    checkControls: checkBlockControls,
  });

const auditLandingPageEditor = (page, width, prefix) =>
  auditEntryEditor(page, width, prefix, {
    key: "studio",
    list: "Landing pages",
    noun: "landing page",
    preview: "Preview",
    async change(editor, frames) {
      await editor.getByLabel("Title", { exact: true }).fill("The winter studio");
      await frames.getByText("The winter studio").waitFor();
      await editor.getByLabel("Page path", { exact: true }).fill("winter-studio");
      await frames.getByText("example.myshopify.com/pages/winter-studio").waitFor();
      await editor.getByLabel("Badge (optional)").first().fill("New");
      await frames.getByText("New", { exact: true }).waitFor();
    },
    reviewed: [
      ["Title", "The studio collection", "The winter studio"],
      ["Page path", "studio-collection", "winter-studio"],
      ["Offer slots · featured · Badge", "not set", "New"],
    ],
    checkControls: checkLandingPageControls,
  });

/** The outcome of the simulated cart, once it reads as expected. */
const simulated = (page, text) =>
  page.locator('.promo-preview [aria-live="polite"]', { hasText: text }).waitFor();
const simulatedVariant = (page, id) =>
  page.locator(".editor-extras code.offer-id", { hasText: id }).waitFor({ state: "attached" });

async function auditRulesetEditor(page, width, prefix) {
  await auditEntryEditor(page, width, prefix, {
    key: "pairings",
    list: "Offer rules",
    noun: "ruleset",
    preview: "Try a cart Draft rules",
    devices: false,
    async change(editor) {
      await simulatedVariant(editor, "linen-towel");
      const minimum = editor.getByLabel("Minimum subtotal (USD)").first();
      assert.equal(await minimum.inputValue(), "50.00");
      await minimum.fill("100");
      await simulatedVariant(editor, "coaster-set");
      const country = editor.getByRole("combobox", { name: "Country", exact: true });
      await choose(country, "CA");
      await simulated(editor, "No rule matched this simulated cart.");
      await choose(country, "US");
      await editor
        .locator(".editor-cards form > details.technical > summary")
        .filter({ hasText: /^For developers$/ })
        .click();
    },
    reviewed: [["Rules · linen · Condition 1 · Minimum subtotal", "$50.00", "$100.00"]],
    checkControls: checkRulesetControls,
  });

  // A new ruleset saves to the draft, reopens with the same settings, and Discard removes it.
  const main = page.getByRole("main");
  const start = page.url();
  await main.getByRole("link", { name: "New rule set" }).click();
  await page.getByRole("heading", { name: "New rule set" }).waitFor();
  await page.locator(".editor-cards form > details.technical > summary").click();
  await page.getByLabel("Rule set ID", { exact: true }).fill("audit-rules");
  await page.getByLabel("Name", { exact: true }).fill("Audit rules");
  await choose(page.getByRole("combobox", { name: "Recommended products" }), ":manual:");
  assert(await page.getByLabel("Recommended variant IDs").isVisible());
  await page.getByLabel("Recommended variant IDs").fill("teapot");
  await simulatedVariant(page, "teapot");
  await page.getByRole("button", { name: "Add rule", exact: true }).click();
  await page.getByText("1 rule is not finished").waitFor();
  const second = page.getByRole("group", { name: "Rule 2", exact: true });
  await choose(second.getByLabel("Condition type"), "customer_tag");
  await second.getByRole("textbox", { name: "Customer tags" }).fill("vip");
  await choose(second.getByLabel("Action type"), "no_products");
  await second.getByRole("button", { name: "Rule 2 options" }).click();
  await page.getByRole("button", { name: "Move up rule 2" }).click();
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
  await main.getByRole("link", { name: "Offer rules", exact: true }).click();
  await page.waitForURL(start);
  await main.getByRole("link", { name: "Edit audit-rules", exact: true }).click();
  await page.locator(".focused-form form").waitFor();
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "Audit rules");
  assert.equal(await page.getByRole("textbox", { name: "Customer tags" }).inputValue(), "vip");
  assert.equal(
    await page.getByRole("combobox", { name: "Recommended products" }).innerText(),
    "teapot",
  );
  assert.equal(await main.getByRole("alert").count(), 0, "Problem on the reopened ruleset");
  await discardAll(page);
  await page.waitForURL(start);
  await page.locator(".save-bar").waitFor({ state: "detached" });
  assert.equal(await storedDraft(page), null, "Draft left in storage");
  await checkRulesetControls(page, "after the new ruleset at " + width);
}

/** Results come from the current workspace, with names for keys and links for actions. */
async function checkSearch(page) {
  await page.getByRole("button", { name: "Search Convert", exact: true }).focus();
  await page.keyboard.press("Meta+k");
  const dialog = page.getByRole("dialog");
  const input = dialog.locator("input");
  await dialog.getByText("Do", { exact: true }).waitFor();
  await dialog.getByText("Convert", { exact: true }).waitFor();
  for (const [query, result] of [
    ["checkout-pair", "Checkout pairings"],
    ["Tableware pairings", "Tableware pairings"],
    ["Complete the set", "Complete the set"],
    ["tableware-restock", "Get the next restock announcement"],
    ["discovery", "How did you first hear"],
    ["studio", "The studio collection"],
    ["activity", "Activity"],
    ["check an", "Check an offer"],
  ]) {
    await input.fill(query);
    await dialog.getByText(result).first().waitFor();
    await dialog.getByText(/^Convert [1-9]\d*$/).waitFor();
  }
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await page.waitForFunction(
    () => document.activeElement?.getAttribute("aria-label") === "Search Convert",
    null,
    { timeout: 2000 },
  );
}
/** Every sample experiment can be edited, paused and duplicated in place, and there is no draft. */
async function revealExperimentActions(page, key) {
  await page.locator(`tr[data-row-id="${key}"]`).waitFor();
  const expand = page.locator(
    `tr[data-row-id="${key}"] .aui-table__expand button[aria-expanded="false"]`,
  );
  if (
    (await expand.count()) &&
    !(await page.getByRole("link", { name: "Edit " + key, exact: true }).isVisible())
  )
    await expand.click();
}
async function checkOverviewControls(page, label) {
  const main = page.getByRole("main");
  for (const key of ["checkout-pair", "cart-pair", "studio-edit"]) {
    await revealExperimentActions(page, key);
    const edit = main.getByRole("link", { name: "Edit " + key, exact: true });
    await edit.waitFor({ state: "visible" });
    assert(await edit.isVisible(), `Edit ${key} ${label}`);
    await more(page, key);
    for (const action of ["Pause", "Duplicate"]) {
      const button = main.getByRole("button", { name: `${action} ${key}`, exact: true });
      assert(await button.isVisible(), `${action} ${key} ${label}`);
    }
    await more(page, key);
  }
  assert(await main.getByRole("link", { name: "New experiment" }).isVisible(), "New " + label);
  assert.equal(await main.getByText("Draft and other experiments").count(), 0, "Drafts " + label);
  assert.equal(await page.locator(".save-bar").count(), 0, "Save bar without changes " + label);
}

/** Check both shares, the editable value and the actual fill on the range input. */
async function checkSplit(page, control, variant) {
  const slider = page.getByRole("slider", { name: "Version B traffic slider" });
  await slider.waitFor();
  assert(await slider.isVisible());
  await page.locator(".split-legend", { hasText: `Version B: ${variant}%` }).waitFor();
  assert.equal(await slider.inputValue(), String(variant));
  const rows = await page.locator(".traffic-fields .between").allTextContents();
  assert.match(rows[0], new RegExp("^Comparison group.*" + control + "%$"));
  assert.match(rows[1], new RegExp("^Version B.*" + variant + "%$"));
  const fill = await slider.evaluate((node) => getComputedStyle(node).backgroundImage);
  assert.equal(100 - control, variant);
  assert.equal(Number(fill.match(/(\d+)%/)?.[1]), control, "Split fill " + fill);
  assert(fill.includes(await token(page, "--ds-chart-teal")), "Split color " + fill);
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
    list: "Experiments",
    noun: "experiment",
    preview: "Experiment summary",
    devices: false,
    async change(editor) {
      if (width >= 768 && (await page.locator(".aui-frame").count())) {
        const parent = page.locator(".aui-frame__back");
        assert.equal(await parent.innerText(), "Experiments");
        assert.deepEqual(
          await parent.evaluate((link) => {
            const style = getComputedStyle(link);
            return [style.fontSize, style.fontWeight];
          }),
          ["18px", "400"],
        );
      }
      await checkSplit(editor, 50, 50);
      assert(
        await editor.getByRole("heading", { name: "Promotion checks", exact: true }).isVisible(),
      );
      assert(await editor.getByText(/Leave blank to use the built-in checks/).isVisible());
      assert.equal(await editor.getByLabel("Minimum visitors per version").inputValue(), "");
      await editor.getByRole("button", { name: "Plan experiment" }).click();
      assert(await editor.getByLabel("Conversion rate today (%)").isVisible(), "Calculator");
      await editor.keyboard.press("Escape");
      await editor.getByRole("slider", { name: "Version B traffic slider" }).press("ArrowRight");
      await checkSplit(editor, 49, 51);
      await editor.getByRole("spinbutton", { name: "Version B traffic (%)" }).fill("70");
      await checkSplit(editor, 30, 70);
      await editor.getByLabel("Minimum visitors per version").fill("1000");
      const chance = editor.getByLabel("Chance to beat comparison (%)");
      await chance.fill("95.5");
      assert(await chance.isVisible());
      assert.equal(await chance.inputValue(), "95.5");
      await editor
        .getByText("At least 95.5% chance to beat comparison")
        .waitFor({ state: "attached" });
    },
    reviewed: [
      ["minimum visitors per arm", "not set", "1,000"],
      ["minimum chance to beat control", "not set", "95.5%"],
    ],
    checkControls: checkOverviewControls,
    checkUrl,
  });

  // Pausing from the list only drafts the change.
  await revealExperimentActions(page, "checkout-pair");
  await more(page, "checkout-pair");
  await main.getByRole("button", { name: "Pause checkout-pair" }).click();
  await bar.getByText("1 draft change", { exact: true }).waitFor();
  await main.getByRole("button", { name: "Resume checkout-pair" }).waitFor();
  const { changedFields } = (await storedDraft(page)).experiments["checkout-pair"];
  assert.deepEqual(changedFields, { status: "paused" });
  await noOverflow("with a paused experiment");
  await page.screenshot({ path: join(folder, `${prefix}-paused-${width}.png`), fullPage: true });
  await discardAll(page);
  await bar.waitFor({ state: "detached" });
  await checkOverviewControls(page, "after pausing at " + width);

  // A new experiment saves to the draft, reopens with the same settings, and Discard removes it.
  await main.getByRole("link", { name: "New experiment" }).click();
  await page.getByRole("heading", { name: "New experiment" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("new"), "1");
  checkUrl("on a new experiment");
  await page.locator(".editor-cards form > details.technical > summary").click();
  await page.getByLabel("Experiment ID", { exact: true }).fill("audit-test");
  await page.getByLabel("Name", { exact: true }).fill("Audit test");
  await choose(page.getByRole("combobox", { name: "Status", exact: true }), "running");
  await main.getByRole("alert").filter({ hasText: "checkout upsell block" }).waitFor();
  await choose(page.getByRole("combobox", { name: "Location", exact: true }), "cart");
  assert.match(
    await page.getByRole("combobox", { name: "Placement", exact: true }).innerText(),
    /Before total/,
  );
  await page.getByRole("spinbutton", { name: "Version B traffic (%)" }).fill("20");
  await checkSplit(page, 80, 20);
  await noOverflow("on a new experiment");
  await page.screenshot({ path: join(folder, `${prefix}-new-${width}.png`), fullPage: true });
  await page.getByRole("button", { name: "Save draft" }).click();
  await page.waitForURL((url) => editKey(url) === "audit-test");
  checkUrl("after saving a new experiment");
  const { entry } = (await storedDraft(page)).experiments["audit-test"];
  assert.deepEqual(
    [entry.surface, entry.slot, entry.status, entry.variants.map(({ weight }) => weight)],
    ["cart", "before_total", "running", [80, 20]],
  );
  await main.getByRole("link", { name: "Experiments", exact: true }).click();
  await page.waitForURL(start);
  await main.getByText("Audit test", { exact: true }).waitFor();
  await noOverflow("listing a new experiment");
  await revealExperimentActions(page, "audit-test");
  await main.getByRole("link", { name: "Edit audit-test", exact: true }).click();
  await page.locator(".focused-form form").waitFor();
  assert.equal(editKey(new URL(page.url())), "audit-test");
  checkUrl("reopening a new experiment");
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "Audit test");
  await checkSplit(page, 80, 20);
  assert.equal(await main.getByRole("alert").count(), 0, "Problem on the reopened experiment");
  await discardAll(page);
  await page.waitForURL(start);
  await bar.waitFor({ state: "detached" });
  assert.equal(await storedDraft(page), null, "Draft left in storage");
  await checkOverviewControls(page, "after the new experiment at " + width);
}

/** Every type of new block fits the page while its settings are filled in. */
async function auditNewBlock(page, width, prefix) {
  const frames = page.locator(".preview-frame");
  await page.getByRole("main").getByRole("link", { name: "New block" }).click();
  await page.getByRole("heading", { name: "New block" }).waitFor();
  const type = page.getByLabel("Kind");
  const steps = [
    ["callout_banner", [], "Good to know"],
    ["survey_card", [["Survey", "discovery"]], "How did you first hear about"],
    ["control_holdout", [["Experiment", "checkout-pair"]], "Comparison group (no offer)"],
    ["smart_cart_progress_bar", [["Currency", "EUR"]], "\u20ac25.00 to free shipping"],
    [
      "smart_cart_cross_sell",
      [
        ["Heading", "Finish the table"],
        ["Rule set", "pairings"],
      ],
      "linen-towel",
    ],
    [
      "smart_cart_addon",
      [
        ["Variant ID", "gift-wrap"],
        ["Heading", "Gift wrapping"],
      ],
      "Gift wrapping",
    ],
    ["post_purchase_funnel", [["Variant ID", "teapot"]], "Add one more to your order"],
    [
      "upsell_offer",
      [
        ["Heading", "Finish the table"],
        ["Rule set", "pairings"],
      ],
      "linen-towel",
    ],
  ];
  for (const [value, fields, expected] of steps) {
    await choose(type, value);
    for (const [label, entry] of fields) {
      if (label === "Variant ID")
        await choose(page.getByRole("combobox", { name: "Product", exact: true }), ":manual:");
      // A select's label also holds its option text, so only its role gives an exact name.
      const select = page.getByRole("combobox", { name: label, exact: true });
      if (await select.count()) await choose(select, entry);
      else await page.getByLabel(label, { exact: true }).fill(entry);
    }
    if (expected === "linen-towel") await page.getByLabel(/Sample cart subtotal/).fill("9200");
    await frames.getByText(expected).first().waitFor();
    if (value === "smart_cart_addon") {
      assert.equal(await frames.getByText("gift-wrap").count(), 0);
      await frames.getByRole("checkbox").waitFor();
    }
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
  const leave = page.getByRole("dialog", { name: "Leave without saving?" });
  await leave.getByRole("button", { name: "Leave", exact: true }).click();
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
      ["CHF", "12.34", 1234],
      ["USD", "12.34", 1234],
    ].map(([currencyCode, threshold, thresholdCents]) => ({
      key: "audit-bar-" + currencyCode.toLowerCase(),
      type: "smart_cart_progress_bar",
      fields: [
        ["Currency", currencyCode],
        ["Cart threshold", threshold],
      ],
      saved: { slot: "before_total", currencyCode },
      row: ["tiers", { thresholdCents, rewardType: "free_shipping" }],
    })),
  ];
  for (const [index, { key, type, fields, saved, row }] of created.entries()) {
    await main.getByRole("link", { name: "New block" }).click();
    await page.getByRole("heading", { name: "New block" }).waitFor();
    await choose(page.getByLabel("Kind"), type);
    await page.locator(".editor-cards form > details.technical > summary").click();
    await page.getByLabel("Block key", { exact: true }).fill(key);
    if (type === "post_purchase_funnel")
      await choose(page.getByRole("combobox", { name: "Product", exact: true }), ":manual:");
    for (const [label, value] of fields)
      await page.getByLabel(label, { exact: label !== "Cart threshold" }).fill(value);
    await page.getByRole("button", { name: "Save draft" }).click();
    await page.waitForURL((url) => url.searchParams.get("edit") === key);
    const count = index + 1;
    await bar
      .getByText(`${count} ${count === 1 ? "change" : "changes"} not published yet`, {
        exact: true,
      })
      .waitFor();

    const { entry } = (await storedDraft(page)).blocks[key];
    const [rows, expected] = row;
    assert.deepEqual(pick(entry, saved), saved, "Saved " + key);
    assert.deepEqual(pick(entry[rows][0], expected), expected, `Saved ${rows} of ${key}`);

    await back.click();
    await list.waitFor();
    await main.getByRole("link", { name: "Edit " + key, exact: true }).click();
    await page.locator(".focused-form form").waitFor();
    if (type === "post_purchase_funnel")
      await choose(page.getByRole("combobox", { name: "Product", exact: true }), ":manual:");
    for (const [label, value] of [["Placement slot", saved.slot], ...fields])
      assert.equal(
        await page.getByLabel(label, { exact: label !== "Cart threshold" }).inputValue(),
        value,
        `${label} of reopened ${key}`,
      );
    if (saved.currencyCode) {
      const gap = await page.getByLabel("Cart threshold").evaluate((input) => {
        const symbol = input.previousElementSibling.getBoundingClientRect();
        const start =
          input.getBoundingClientRect().left + parseFloat(getComputedStyle(input).paddingLeft);
        return start - symbol.right;
      });
      assert(gap > 0, `${saved.currencyCode} overlaps the threshold at ${width}`);
    }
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
  await discardAll(page);
  await bar.waitFor({ state: "detached" });
  assert.equal(await storedDraft(page), null, "Draft left in storage");
  for (const { key } of created)
    assert.equal(await main.getByRole("link", { name: "Edit " + key }).count(), 0, "Left " + key);
  await checkBlockControls(page, "after saving new blocks at " + width);
}

/** The frame and embedded menu mark the same page current. */
async function expectMenu(page, name, labels, current) {
  const framed = await isFramed(page);
  const phone = framed && page.viewportSize().width < 768;
  if (phone && !(await page.getByRole("dialog", { name: "Menu" }).isVisible()))
    await page.getByRole("button", { name: "Open menu" }).click();
  const nav = phone
    ? page.getByRole("dialog", { name: "Menu" })
    : page.getByRole("navigation", { name: framed ? "Convert" : "Primary" });
  await nav.locator('a[aria-current="page"]', { hasText: current }).waitFor();
  for (const label of labels)
    assert(await nav.getByRole("link", { name: label, exact: true }).isVisible(), name);
  assert.equal(await nav.locator("a[aria-current]").count(), 1, name);
  assert((await page.evaluate(horizontalOverflow)) <= 0, name);
  return nav;
}
async function checkOffersMenu(page, query = "") {
  const labels = ["Blocks", "Offer rules"];
  await visit(page, origin + "/blocks" + query);
  const placements = await expectMenu(page, "Offer menu", labels, "Blocks");
  await placements.getByRole("link", { name: "Offer rules" }).click();
  await page.waitForURL(origin + "/rulesets" + query);
  const rulesets = await expectMenu(page, "Offer menu", labels, "Offer rules");
  // The live check calls the store, so the sample workspace never offers it.
  assert.equal(await page.getByRole("button", { name: "Run live check" }).count(), 0);
  await rulesets.getByRole("link", { name: "Blocks" }).click();
  await page.waitForURL(origin + "/blocks" + query);
  await expectMenu(page, "Offer menu", labels, "Blocks");
}

/** The activity log is its own view, and leaving it restores the default configuration page. */
async function checkConfigActivity(page, width, prefix, embedded = false) {
  const labels = ["Publish", "Activity"];
  const review = origin + "/config" + (embedded ? "?embedded=1" : "");
  const activity = origin + "/config?view=activity" + (embedded ? "&embedded=1" : "");
  if (page.url().includes("view=source"))
    page.once("dialog", async (d) => {
      assert.equal(d.type(), "beforeunload");
      await d.accept();
    });
  const response = await visit(page, activity);
  assert.equal(response.status(), 200);
  const main = page.getByRole("main");
  assert((await main.innerText()).includes("No activity yet"));
  assert.match(
    await main.innerText(),
    /Connect a live store to view publishes and winner promotions\./,
  );
  assert.equal(
    await main.locator(".collection form, .collection button, textarea").count(),
    0,
    "Activity is read-only",
  );
  assert.deepEqual(await page.evaluate(bannedFonts), [], "Banned font in activity");
  await checkAccessibility(page);
  await page.screenshot({
    path: join(folder, `${prefix}config-activity-${width}.png`),
    fullPage: true,
  });
  const tabs = await expectMenu(page, "Check menu", labels, "Activity");
  await tabs.getByRole("link", { name: "Publish" }).click();
  await page.waitForURL(review);
  await main.getByText("No changes to publish", { exact: true }).waitFor();
  const back = await expectMenu(page, "Check menu", labels, "Publish");
  await back.getByRole("link", { name: "Activity" }).click();
  await page.waitForURL(activity);
  await expectMenu(page, "Check menu", labels, "Activity");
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
  for (const context of browser.contexts()) await closeContext(context);
  await browser.close();
}

async function auditDefault() {
  let passed = 0;
  await runRoutes(
    { mode: "light", sizes: viewports, paths: routes.map(([route]) => route) },
    async (page, width, route, log) => {
      const content = routes.find(([path]) => path === route)[1];
      const response = await visit(page, origin + route);
      assert.equal(response.status(), 200);
      await page.locator('[data-ds-surface="app"] h1').first().waitFor();
      await page.getByText("Sample data", { exact: true }).first().waitFor();
      const body = await page.locator("body").innerText();
      assert(body.includes(content), route);
      assert(body.includes("Sample data"), "Preview badge on " + route);
      assert.equal(await page.locator("h1").innerText(), routeLabels[route], "Title");
      assert(!excluded.some((pattern) => pattern.test(body)), "Excluded brand on " + route);
      assert.equal(await page.evaluate(() => innerWidth), width);
      await checkAccessibility(page);
      assert.equal(await page.locator("html").getAttribute("data-ds-surface"), "app");
      if (route === "/") {
        assert.equal(await page.locator('[data-slot="metric-strip"] .aui-num').count(), 4);
        assert.equal(
          await page
            .locator('[data-slot="metric-strip"] .aui-num')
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
              (el.matches(".aui-num, [data-kpi], .change-values dd") &&
                !style.fontVariantNumeric.includes("tabular-nums"))
            )
              violations.push(el.tagName + " " + style.fontFamily);
          }
          const typography = Object.fromEntries(
            Object.entries({
              body: "body",
              h1: "h1",
              nav: 'nav a[aria-current="page"]',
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
            if (!pill.textContent.trim()) violations.push("badge without text " + pill.textContent);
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
      log(width, route, JSON.stringify(report));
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
        if (width >= 768) {
          const current = page.locator('.aui-frame__column a[aria-current="page"]');
          assert.equal(await current.innerText(), "Promos");
        }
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
        const moreReports = page.locator("summary", { hasText: /^More$/ });
        const surveys = page.getByRole("link", { name: "View surveys" });
        assert(!(await surveys.isVisible()));
        await moreReports.click();
        assert(await surveys.isVisible());
        assert(
          await moreReports.locator("..").getByText("Last 30 days", { exact: true }).isVisible(),
        );
        await checkOverflow("opening More");
        await moreReports.click();
        const calculator = page.getByLabel("Conversion rate today (%)");
        assert.equal(await calculator.isVisible(), false, "Calculator starts collapsed");
        await page.getByRole("button", { name: "Plan experiment" }).click();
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
        await page.keyboard.press("Escape");
        const method = page.getByText(/Wilson\/Newcombe 95%/);
        assert.equal(await method.isVisible(), false, "Method notes start collapsed");
        await page.locator("details.technical > summary", { hasText: /^More$/ }).click();
        await method.waitFor({ state: "visible" });
        await checkOverflow("opening How results are calculated");
      }
      if (route === "/experiments") {
        await checkSearch(page);
        await checkOverviewControls(page, "at " + width);
        await auditExperimentEditor(page, width, "experiment-editor", null);
      }
      if (route === "/blocks") {
        const link = page.getByRole("link", { name: "Tableware pairings" }).first();
        await link.click();
        await page.waitForURL(origin + "/rulesets?edit=pairings");
        await page.locator(".rule-card").first().waitFor();
        assert.equal(
          await page.getByLabel("Name", { exact: true }).inputValue(),
          "Tableware pairings",
        );
        await checkOverflow("following a ruleset link");
        const name = page.getByRole("textbox", { name: /^Name(?: Enter a name\.)?$/ });
        await name.fill("");
        const cancel = page.waitForEvent("dialog").then(async (prompt) => {
          assert.equal(prompt.type(), "confirm");
          await prompt.dismiss();
        });
        await page.evaluate(() => history.back());
        await cancel;
        await page.waitForURL(origin + "/rulesets?edit=pairings");
        assert.equal(await name.inputValue(), "", "Cancelled Back preserves invalid edits");
        await name.fill("Tableware pairings");
        if (width < 768) {
          await page.getByRole("button", { name: "Open menu" }).click();
          await page
            .getByRole("dialog", { name: "Menu" })
            .getByRole("link", { name: "Blocks" })
            .click();
          await page.waitForURL(origin + "/blocks");
          await page.getByRole("dialog", { name: "Menu" }).waitFor({ state: "detached" });
        }
        await checkOffersMenu(page);
      }
      if (route === "/rulesets") {
        await page.getByRole("link", { name: "Check an offer" }).click();
        await page.getByLabel("Quantity").fill("1");
        const output = page.locator("p[aria-live]").first();
        assert.match(await output.innerText(), /a selected product \(name unavailable\)/);
        await page
          .locator("code[data-offered-variant]", { hasText: "coaster-set" })
          .waitFor({ state: "attached" });
        const sentence =
          "When subtotal is at least $50.00 and country is US, recommend a selected product (name unavailable)";
        assert(await page.getByText(sentence).isVisible(), "Rule reads as a sentence");
        await checkOverflow("quantity change");
        await choose(page.getByLabel("Country"), "CA");
        assert.match(await output.innerText(), /No match/);
        await checkOverflow("country change");
        await visit(page, origin + "/rulesets");
        await checkRulesetControls(page, "at " + width);
        await auditRulesetEditor(page, width, "ruleset-editor");
      }
      if (route === "/config") {
        await page.getByText("No changes to publish", { exact: true }).waitFor();
        if (!(await page.getByRole("heading", { name: "Guided builders" }).isVisible()))
          await page.locator("summary", { hasText: "For developers" }).click();
        await page.getByRole("heading", { name: "Guided builders" }).waitFor();
        const saved = page.getByRole("button", { name: "Edit existing", exact: true });
        await saved.click();
        await choose(page.getByLabel("Existing placement"), "tableware-restock");
        assert.equal(await page.getByRole("switch", { name: "Off" }).isChecked(), false);
        await checkOverflow("editing a placement");
        await page.getByRole("tab", { name: "Surveys", exact: true }).click();
        await saved.click();
        await page.getByRole("button", { name: "Add answer" }).click();
        await checkOverflow("editing a survey");
        await checkAccessibility(page);
        await page.screenshot({
          path: join(folder, "config-edit-" + width + ".png"),
          fullPage: true,
        });
        await openSourceJson(page);
        await openTechnicalDetails(page);
        const editor = page.locator("#profile");
        assert.equal(await editor.evaluate((n) => getComputedStyle(n).whiteSpace), "pre");
        const [validate, reviewFill] = await Promise.all(
          ["Validate", "Publish"].map((name) =>
            page
              .getByRole("button", { name, exact: true })
              .evaluate((n) => getComputedStyle(n).backgroundColor),
          ),
        );
        assert.notEqual(validate, reviewFill, "Validate must not share the primary fill");
        assert.notEqual(reviewFill, "rgba(0, 0, 0, 0)");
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
        await checkChange(page, page.getByRole("main"), "Status", "on", "off");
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
    },
  );
  const expected = viewports.length * routes.length;
  assert.equal(passed, expected);
  console.log(`${passed}/${expected} light route checks passed`);

  await checkIcon();

  // The proxy resolves ?embedded=1 before render, so no shared menu is ever served; a caller cannot
  // fake the forwarded header.
  const rawEmbedded = await (await fetch(origin + "/?embedded=1")).text();
  assert(!FRAME.test(rawEmbedded), "SSR shared menu for ?embedded=1");
  assert(rawEmbedded.includes('data-embedded="true"'), "SSR embedded workspace");
  const spoofed = await (
    await fetch(origin + "/", { headers: { "x-archway-convert-embed-query": "1" } })
  ).text();
  assert(FRAME.test(spoofed), "Spoofed embed header must be ignored");
  console.log("embedded SSR ok");

  const darkRoutes = [
    "/",
    "/?edit=checkout-pair",
    "/surveys",
    "/rulesets?edit=pairings",
    "/config",
  ];
  let darkPassed = 0;
  await runRoutes(
    { mode: "dark", sizes: viewports.slice(0, 2), paths: darkRoutes },
    async (page, width, route) => {
      const response = await visit(page, origin + route);
      assert.equal(response.status(), 200);
      // The CSP-hashable pre-paint script must run from <head>, before the body paints.
      const served = await response.text();
      const head = served.slice(0, served.indexOf("<body"));
      assert(head.includes("<script>" + themePrePaintScript + "</script>"), "Theme pre-paint");
      await page.locator('[data-ds-surface="app"] h1').first().waitFor();
      assert.equal(await htmlMode(page), "dark", `${route} dark at ${width}`);
      assert.equal(await background(page, "body"), await token(page, "--ds-ground"));
      if (route === "/config") {
        await page.getByText("No changes to publish", { exact: true }).waitFor();
      } else {
        if (route === "/")
          assert.equal(
            await background(page, ".experiment-notice"),
            await token(page, "--ds-rail"),
          );
        assert.equal(
          await background(page, '[data-slot="card"], .panel:not(.experiment-notice)'),
          await token(page, "--ds-card"),
        );
      }
      assert.deepEqual(await page.evaluate(stoneFills, STONE_900), [], "Stone-900 fill");
      assert.deepEqual(await page.evaluate(bannedFonts), [], "Banned font");
      assert((await page.evaluate(horizontalOverflow)) <= 0, `${route} dark overflow at ${width}`);
      if (route.includes("?edit=")) {
        // Focused editing hides the navigation and theme switch that the other routes check.
        const noun = route.startsWith("/rulesets") ? "ruleset" : "experiment";
        if (noun === "ruleset") await simulatedVariant(page, "linen-towel");
        else {
          await checkSplit(page, 50, 50);
        }
        await checkAxe(page);
        await page.screenshot({
          path: join(folder, `dark-${noun}-editor-${width}.png`),
          fullPage: true,
        });
        darkPassed++;
        return;
      }
      await checkAccessibility(page);
      if (route === "/config") {
        await openSourceJson(page);
        // Closing the phone menu can still be transitioning the primary action.
        const publish = page.getByRole("button", { name: "Publish", exact: true });
        await publish.evaluate(async (button) => {
          await Promise.allSettled(button.getAnimations().map((animation) => animation.finished));
        });
        const reviewFill = await background(page, 'main button:text-is("Publish")');
        assert.equal(reviewFill, await token(page, "--ds-foreground"), "Dark primary fill");
        const ink = await publish.evaluate((n) => getComputedStyle(n).color);
        assert.equal(ink, await token(page, "--ds-on-ink"), "Dark primary ink");
      }
      await page.screenshot({
        path: join(folder, "dark-" + (route.slice(1) || "overview") + "-" + width + ".png"),
        fullPage: true,
      });

      await switchMode(page, "light");
      assert.equal(await htmlMode(page), "light");
      assert.equal(await background(page, "body"), await token(page, "--ds-ground"));
      await switchMode(page, "dark");
      assert.equal(await htmlMode(page), "dark");
      assert.equal(await background(page, "body"), await token(page, "--ds-ground"));
      assert.equal(await page.evaluate(() => localStorage.getItem("archway-shell:theme")), "dark");
      darkPassed++;
    },
  );
  console.log(`${darkPassed}/${2 * darkRoutes.length} dark route checks passed`);

  const embeddedRoutes = [
    "/",
    "/experiments",
    "/promos",
    "/surveys",
    "/blocks",
    "/rulesets",
    "/landing-pages",
    "/config",
  ];

  let embeddedPassed = 0;
  await runRoutes(
    { mode: "embedded", sizes: viewports, paths: embeddedRoutes },
    async (page, width, route, log) => {
      const response = await visit(page, origin + route + "?embedded=1");
      assert.equal(response.status(), 200);
      assert(!FRAME.test(await response.text()), `SSR shared menu on ${route} at ${width}`);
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
      if (route === "/experiments") {
        await checkOverviewControls(page, "embedded at " + width);
        await auditExperimentEditor(page, width, "embedded-experiment-editor", "1");
        await expectEmbedded(page, "after editing an experiment");

        // Primary nav keeps the host-provided embedded mode.
        await page
          .getByRole("navigation", { name: "Primary" })
          .getByRole("link", { name: "Offer rules", exact: true })
          .click();
        await page.waitForURL(origin + "/rulesets?embedded=1");
        await expectEmbedded(page, "after primary nav");

        // So do page content links, across a full reload.
        await visit(page, origin + "/?embedded=1");
        await page.locator("summary", { hasText: /^More$/ }).click();
        await page
          .getByRole("main")
          .getByRole("link", { name: "Experiments", exact: true })
          .click();
        await page.waitForURL(origin + "/experiments?embedded=1");
        await expectEmbedded(page, "after navigation");
        await visit(page);
        await expectEmbedded(page, "after reload");

        // The layout a window opened with stays when the address changes.
        await visit(page, origin + "/?embedded=1");
        await expectEmbedded(page, "before pushState");
        await page.evaluate(() => history.pushState({}, "", "/"));
        await expectEmbedded(page, "after pushState");
        assert((await page.evaluate(horizontalOverflow)) <= 0, `pushState overflow at ${width}`);
      }
      if (route === "/config") {
        // A changed address must keep the page mounted, so an unsaved draft survives.
        await openSourceJson(page);
        const editor = page.locator("#profile");
        const draft = (await editor.inputValue()).replace(/\s*$/, "\n") + "unsaved draft " + width;
        await editor.fill(draft);
        for (const url of ["/config", "/config?embedded=1"]) {
          await page.evaluate((to) => history.pushState({}, "", to), url);
          await expectEmbedded(page, "after pushState to " + url);
          assert.equal(await editor.inputValue(), draft, "Draft lost at " + url);
        }
        log("config draft preserved across address changes at", width);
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
          await visit(page, origin + "/blocks?embedded=1");
          await page.locator(`main a[href="${href}"]`).first().click();
          await page.waitForURL(origin + href);
          assert.equal(new URL(page.url()).searchParams.get("embedded"), "1", href);
          await expectEmbedded(page, "after " + href);
        }
        await checkOffersMenu(page, "?embedded=1");
      }
      embeddedPassed++;
    },
  );
  const embeddedExpected = viewports.length * embeddedRoutes.length;
  assert.equal(embeddedPassed, embeddedExpected);
  console.log(`${embeddedPassed}/${embeddedExpected} embedded route checks passed`);
}

/** CONVERT_ADMIN_EMBEDDED=1: every route is the Tier-1 workspace and in-app links stay clean. */
async function auditEnvEmbedded() {
  await checkIcon();
  for (const route of ["/", "/blocks"]) {
    const raw = await (await fetch(origin + route)).text();
    assert(!FRAME.test(raw), "SSR shared menu on " + route);
    assert(raw.includes('data-embedded="true"'), "SSR embedded workspace on " + route);
  }
  console.log("env-embedded SSR ok");

  const embeddedRoutes = [
    "/",
    "/experiments",
    "/promos",
    "/surveys",
    "/blocks",
    "/rulesets",
    "/landing-pages",
    "/config",
  ];

  let envPassed = 0;
  await runRoutes(
    { mode: "env-embedded", sizes: viewports, paths: embeddedRoutes },
    async (page, width, route) => {
      const response = await visit(page, origin + route);
      assert.equal(response.status(), 200);
      assert(!FRAME.test(await response.text()), `SSR shared menu on ${route} at ${width}`);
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
      if (route === "/experiments") {
        await checkOverviewControls(page, "env-embedded at " + width);
        await auditExperimentEditor(page, width, "env-experiment-editor", null);
        await expectEnvEmbedded(page, "after editing an experiment");
        await page
          .getByRole("navigation", { name: "Primary" })
          .getByRole("link", { name: "Offer rules" })
          .click();
        await page.waitForURL(origin + "/rulesets");
        await expectEnvEmbedded(page, "after navigation");
        await visit(page);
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
          await visit(page, origin + "/blocks");
          await page.locator(`main a[href="${href}"]`).first().click();
          await page.waitForURL(origin + href);
          await expectEnvEmbedded(page, "after " + href);
        }
        await checkOffersMenu(page);
      }
      if (route === "/config") await checkConfigActivity(page, width, "env-");
      envPassed++;
    },
  );
  const expected = viewports.length * embeddedRoutes.length;
  assert.equal(envPassed, expected);
  console.log(`${envPassed}/${expected} env-embedded route checks passed`);
}
