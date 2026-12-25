import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { themePrePaintScriptSha256 } from "@archwayai/ui/persistence";
import {
  CONVERT_ADMIN_THEME_SCRIPT_SHA256,
  THEME_STORAGE_KEY,
  parseConsoleReturnUrl,
  parseEmbeddedMode,
  requireBuiltBasePath,
  themePrePaintScript,
  withEmbeddedQuery,
} from "../src/chrome";

const sha256 = (text: string) => createHash("sha256").update(text).digest("base64");
const css = readFileSync(new URL("../src/app/admin.css", import.meta.url), "utf8");

/** Concatenates every rule body whose selector list targets the dark mode attribute. */
function darkRules(source: string): string {
  const bodies: string[] = [];
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (match[1]!.includes('[data-ds-mode="dark"]')) bodies.push(match[2]!);
  }
  return bodies.join("\n").toLowerCase();
}

describe("parseEmbeddedMode", () => {
  it.each([
    [{ envEmbedded: "1" }],
    [{ envEmbedded: "true" }],
    [{ envEmbedded: " TRUE " }],
    [{ searchEmbedded: "1" }],
    [{ searchEmbedded: "true" }],
    [{ envEmbedded: "0", searchEmbedded: "True" }],
  ])("enables embedded chrome for %j", (input) => {
    expect(parseEmbeddedMode(input)).toBe(true);
  });

  it.each([
    [{}],
    [{ envEmbedded: "" }],
    [{ envEmbedded: "0" }],
    [{ envEmbedded: "yes" }],
    [{ envEmbedded: "false" }],
    [{ searchEmbedded: null }],
    [{ searchEmbedded: "2" }],
    [{ searchEmbedded: "1;admin" }],
  ])("keeps standalone chrome for %j", (input) => {
    expect(parseEmbeddedMode(input)).toBe(false);
  });
});

describe("withEmbeddedQuery", () => {
  it.each([
    ["/rulesets", "/rulesets?embedded=1"],
    ["/", "/?embedded=1"],
    ["/blocks?foo=1", "/blocks?foo=1&embedded=1"],
    ["/blocks?foo=1#bar", "/blocks?foo=1&embedded=1#bar"],
    ["/surveys#top", "/surveys?embedded=1#top"],
    ["/config?", "/config?embedded=1"],
    ["/promos?embedded=1", "/promos?embedded=1"],
    ["/promos?a=b&embedded=true#x", "/promos?a=b&embedded=true#x"],
    ["/promos?embedded=0&a=b", "/promos?a=b&embedded=1"],
  ])("appends embedded=1 to %j", (href, expected) => {
    expect(withEmbeddedQuery(href, true)).toBe(expected);
  });

  it.each([
    "https://console.archwayai.com/apps",
    "//evil.example/rulesets",
    "mailto:ops@example.com",
    "#main-content",
    "rulesets",
    "",
  ])("leaves non root-relative %j untouched", (href) => {
    expect(withEmbeddedQuery(href, true)).toBe(href);
  });

  it("passes every href through when not preserving", () => {
    for (const href of ["/rulesets", "/blocks?foo=1#bar", "https://x.example/"]) {
      expect(withEmbeddedQuery(href, false)).toBe(href);
    }
  });
});

describe("parseConsoleReturnUrl", () => {
  it("accepts a canonical HTTPS console URL and strips the trailing slash", () => {
    expect(parseConsoleReturnUrl("https://console.archwayai.com")).toBe(
      "https://console.archwayai.com",
    );
    expect(parseConsoleReturnUrl("https://console.archwayai.com/")).toBe(
      "https://console.archwayai.com",
    );
    expect(parseConsoleReturnUrl(" https://console.archwayai.com/apps/convert/ ")).toBe(
      "https://console.archwayai.com/apps/convert",
    );
  });

  it.each([
    undefined,
    "",
    "   ",
    "console.archwayai.com",
    "http://console.archwayai.com",
    "javascript:alert(1)",
    "data:text/html,hi",
    "https://user:pass@console.archwayai.com",
    "https://user@console.archwayai.com",
    "https://console.archwayai.com/?next=evil",
    "https://console.archwayai.com/#frag",
    "https://console.archwayai.com?",
    "https://console.archwayai.com#",
  ])("rejects %j", (raw) => {
    expect(parseConsoleReturnUrl(raw)).toBeUndefined();
  });
});

describe("CSP pre-paint script", () => {
  it("re-exports the pinned @archwayai/ui persistence constants", () => {
    expect(THEME_STORAGE_KEY).toBe("archway-shell:theme");
    expect(CONVERT_ADMIN_THEME_SCRIPT_SHA256).toBe(themePrePaintScriptSha256);
  });

  it("pins a hash that matches the exact inline script text", () => {
    expect(sha256(themePrePaintScript)).toBe(CONVERT_ADMIN_THEME_SCRIPT_SHA256);
  });
});

describe("admin.css Archway New v3 tokens", () => {
  const dark = darkRules(css);

  it("defines the Obsidian/Carbon dark palette", () => {
    expect(dark).toContain("--color-ground: #09090b;");
    expect(dark).toContain("--color-rail: #111114;");
    expect(dark).toContain("--color-card: #16161a;");
    expect(dark).toContain("--color-accent: #5eead4;");
    expect(dark).toContain("--color-accent-ink: #09090b;");
  });

  it("uses no banned Stone-900 fills under dark mode", () => {
    for (const banned of ["#0c0a09", "#141210", "#1c1917", "#24211f", "#292524"]) {
      expect(dark, banned).not.toContain(banned);
    }
  });

  it("defines the Warm Stone light palette and never hardcodes white button text", () => {
    // Tokens hang off <html> only: the shell wrappers mirror data-ds-mode after hydration, so a
    // wrapper-level selector would paint light tokens over a dark pre-paint until React hydrates.
    expect(css).toMatch(/:root,\s*:root\[data-ds-mode="light"\]\s*\{[^}]*--color-ground: #f8f7f5;/);
    expect(css).toMatch(/:root\[data-ds-mode="dark"\]\s*\{/);
    expect(css).toMatch(/--color-accent-ink: #ffffff;/);
    expect(css).not.toMatch(/color:\s*white/);
  });
});

describe("favicon", () => {
  it("ships an adaptive SVG icon", () => {
    const svg = readFileSync(new URL("../src/app/icon.svg", import.meta.url), "utf8");
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    expect(svg).toContain("@media (prefers-color-scheme: dark)");
    expect(svg.trim().endsWith("</svg>")).toBe(true);
  });

  it("paints the dark-scheme mark Obsidian, never Stone-900", () => {
    const svg = readFileSync(new URL("../src/app/icon.svg", import.meta.url), "utf8");
    const dark = svg.match(/@media \(prefers-color-scheme: dark\)\s*\{([\s\S]*?)\n\s*\}/)![1]!;
    expect(dark.toLowerCase()).toContain("#09090b");
    for (const banned of ["#0c0a09", "#141210", "#1c1917", "#24211f", "#292524"]) {
      expect(dark.toLowerCase(), banned).not.toContain(banned);
    }
  });
});

describe("requireBuiltBasePath", () => {
  it("accepts a build made for the path the server uses", () => {
    expect(() => requireBuiltBasePath("/modules/convert", "/modules/convert")).not.toThrow();
    expect(() => requireBuiltBasePath("", "")).not.toThrow();
  });

  it("refuses a build made for another path", () => {
    expect(() => requireBuiltBasePath("/modules/convert", "")).toThrow(/Build again/);
    expect(() => requireBuiltBasePath("", "/modules/convert")).toThrow(/Build again/);
    expect(() => requireBuiltBasePath("/modules/convert", undefined)).toThrow(/Build again/);
  });
});
