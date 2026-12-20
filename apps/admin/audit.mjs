import { chromium } from "playwright";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { themePrePaintScript } from "@archwayai/ui/persistence";
import { FORBIDDEN_CLIENT_BRAND_RE } from "../../scripts/client-brand.mjs";

const [origin, folder] = process.argv.slice(2);
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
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
  /CONVERT_API_URL|CONVERT_ADMIN_ORIGIN|CONVERT_ADMIN_EMBEDDED|CONVERT_CONSOLE_URL|CONVERT_CONFIG_APPLY_URL|CONVERT_TENANT_ID|CONVERT_CONFIG_EXPORT_URL|convert-db|pg-protocol|Bearer [A-Za-z0-9._-]{8,}/;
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
  "/": "SRM warning",
  "/rulesets": "linen-towel",
  "/blocks": "PCI-safe",
  "/promos": "studio-weekend-shipping",
  "/surveys": "archway_convert.attribution_source",
  "/landing-pages": "studio/tableware",
  "/config": "convert-profile.json",
});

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
  if (axePath) {
    await page.addScriptTag({ path: axePath });
    const violations = await page.evaluate(async () =>
      (await window.axe.run()).violations.map(({ id, nodes }) => [id, nodes.map((n) => n.target)]),
    );
    assert.deepEqual(violations, []);
  }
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
        !report.loaded.some((f) => f.includes("Geist Mono"))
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
        assert(body.includes("tableware-restock"), "Missing preview overlay");
        const promos = page.getByRole("link", { name: "Promos", exact: true });
        assert.equal(await promos.getAttribute("aria-current"), "page");
        assert.equal(
          await page.locator("main form, main button").count(),
          0,
          "Promos is read-only",
        );
      }
      if (route === "/rulesets") {
        await page.getByLabel("Quantity").fill("1");
        const output = page.locator("p[aria-live]").first();
        assert.match(await output.innerText(), /coaster-set/);
        await checkOverflow("quantity change");
        await page.getByLabel("Country").selectOption("CA");
        assert.match(await output.innerText(), /No match/);
        await checkOverflow("country change");
      }
      if (route === "/config") {
        const editor = page.locator("textarea");
        assert.equal(await editor.evaluate((n) => getComputedStyle(n).whiteSpace), "pre");
        const [validate, dryRun] = await Promise.all(
          ["Validate", "Dry-run plan"].map((name) =>
            page
              .getByRole("button", { name, exact: true })
              .evaluate((n) => getComputedStyle(n).backgroundColor),
          ),
        );
        assert.notEqual(validate, dryRun, "Validate must not share the primary fill");
        assert.equal(dryRun, "rgb(15, 118, 110)");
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
        await page.getByRole("button", { name: /dry.run/i }).click();
        await page
          .locator("code")
          .filter({ hasText: /[a-f0-9]{64}/ })
          .first()
          .waitFor({ timeout: 5000 });
        assert.match(await page.locator("main").innerText(), /1 updated/);
        await checkOverflow("dry run");
      }
      passed++;
    }
    await context.close();
  }
  const expected = viewports.length * routes.length;
  assert.equal(passed, expected);
  console.log(`${passed}/${expected} light route checks passed`);

  const icon = await fetch(origin + "/icon.svg");
  assert.equal(icon.status, 200, "icon.svg status");
  assert.match(icon.headers.get("content-type") ?? "", /^image\/svg\+xml/);
  assert.match(await icon.text(), /prefers-color-scheme: dark/);
  console.log("icon.svg ok");

  let darkPassed = 0;
  for (const [width, height] of viewports.slice(0, 2)) {
    const { context, page } = await openContext(width, height, { colorScheme: "dark" });
    for (const route of ["/", "/config"]) {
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
      await checkAccessibility(page);
      if (route === "/config") {
        const dryRun = await background(page, 'main button:text-is("Dry-run plan")');
        assert.equal(dryRun, "rgb(94, 234, 212)", "Dark primary fill");
        const ink = await page
          .getByRole("button", { name: "Dry-run plan", exact: true })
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
    await context.close();
  }
  console.log(`${darkPassed}/4 dark route checks passed`);

  let embeddedPassed = 0;
  for (const [width, height] of viewports.slice(0, 2)) {
    const { context, page } = await openContext(width, height);
    for (const route of ["/", "/config"]) {
      console.log("Checking embedded", width, route);
      const response = await page.goto(origin + route + "?embedded=1", {
        waitUntil: "networkidle",
      });
      assert.equal(response.status(), 200);
      await page.locator('[data-embedded="true"] h1').first().waitFor();
      assert(await page.locator('[data-embedded="true"]').isVisible(), "Embedded workspace");
      assert.equal(await page.locator("aside").count(), 0, "Nested sidebar in embedded mode");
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
      if (route === "/") {
        // Client navigation keeps the host-provided embedded mode.
        await page
          .getByRole("navigation", { name: "Primary" })
          .getByRole("link", { name: "Rulesets", exact: true })
          .click();
        await page.waitForURL("**/rulesets?embedded=1");
        await page.getByRole("heading", { level: 1 }).waitFor();
        assert.equal(await page.locator("aside").count(), 0, "Sidebar after navigation");
      }
      embeddedPassed++;
    }
    await context.close();
  }
  console.log(`${embeddedPassed}/4 embedded route checks passed`);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
