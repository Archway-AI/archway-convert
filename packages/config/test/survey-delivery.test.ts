import { describe, expect, it } from "vitest";
import {
  isCommerceSurveyIdentifier,
  resolveCommerceSurveyChoiceOptions,
  toCommerceSurveyText,
} from "../src/survey-delivery.ts";

const option = (key: string, label = key) => ({ key, label });

describe("Commerce survey delivery rules", () => {
  it("accepts identifiers of up to 64 characters that name no prototype member", () => {
    expect(isCommerceSurveyIdentifier("a".repeat(64))).toBe(true);
    for (const key of ["a".repeat(65), "", "-a", "a b", "constructor", "toString"])
      expect(isCommerceSurveyIdentifier(key), key).toBe(false);
  });

  it("trims text, counts code points, and refuses markup, invisible characters and links", () => {
    expect(toCommerceSurveyText("  Note: pick one at 10:30 ", 100)).toBe("Note: pick one at 10:30");
    expect(toCommerceSurveyText("🫖".repeat(100), 100)).toBe("🫖".repeat(100));
    for (const text of [
      " ",
      "🫖".repeat(101),
      "<b>",
      "a\u0000b",
      "a\u2028b",
      "a\u200bb",
      "https://example.com",
      "//example.com",
      "www.example.com",
      "javascript:",
      "sms:1",
    ])
      expect(toCommerceSurveyText(text, 100), JSON.stringify(text)).toBeUndefined();
  });

  it("reports the options left out and counts only the ones listed", () => {
    const long = option("a".repeat(65), "Podcast");
    const link = option("site", "https://example.com");
    const repeat = option("search", "Search again");
    const options = [option("search", " Search "), long, link, repeat];
    expect(resolveCommerceSurveyChoiceOptions(options, true, "Elsewhere")).toEqual({
      namedOptions: [{ key: "search", label: "Search" }],
      otherLabel: "Elsewhere",
      droppedOptions: [long, link, repeat],
      selectableCount: 2,
      deliverable: false,
    });
  });

  it("gives the other key to the write-in choice only while it is on", () => {
    const options = [option("a"), option("b"), option("other", "Something else")];
    const resolve = (allowOther: boolean, label?: string) =>
      resolveCommerceSurveyChoiceOptions(options, allowOther, label);
    expect(resolve(true)).toMatchObject({
      otherLabel: "Something else",
      droppedOptions: [],
      selectableCount: 3,
      deliverable: true,
    });
    // An unusable label falls back to Commerce's default, not to the configured option.
    expect(resolve(true, "www.example.com").otherLabel).toBeUndefined();
    expect(resolve(false, "Elsewhere")).toMatchObject({
      namedOptions: options,
      otherLabel: undefined,
      selectableCount: 3,
    });
  });

  it("lists at most 20 options", () => {
    const options = Array.from({ length: 21 }, (_, i) => option(`o${i}`));
    const resolved = resolveCommerceSurveyChoiceOptions(options, true, undefined);
    expect(resolved.namedOptions).toHaveLength(20);
    expect(resolved.droppedOptions).toEqual([option("o20")]);
    expect(resolved.selectableCount).toBe(20);
  });
});
