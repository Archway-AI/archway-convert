import { expect, it } from "vitest";
import { canonicalizeProfile } from "../src/canonical.ts";
import { makeSampleProfile } from "./support/fixtures.ts";

it("sorts and deduplicates survey targeting sets and follow-ups by parent option", () => {
  const profile = makeSampleProfile();
  const survey = profile.surveys![0]!;
  profile.surveys = [
    {
      ...survey,
      excludeOrderTags: ["wholesale", "b2b", "wholesale"],
      targetProductIds: ["p2", "p1", "p2"],
      targetCountries: ["US", "CA", "US"],
      followUpQuestions: [
        { parentOptionKey: "tiktok", prompt: "Which creator?", allowFreeText: true },
        { parentOptionKey: "instagram", prompt: "Which account?", allowFreeText: true },
        { parentOptionKey: "tiktok", prompt: "Duplicate?", allowFreeText: true },
      ],
    },
  ];
  const canonical = canonicalizeProfile(profile).surveys![0]!;
  expect(canonical.excludeOrderTags).toEqual(["b2b", "wholesale"]);
  expect(canonical.targetProductIds).toEqual(["p1", "p2"]);
  expect(canonical.targetCountries).toEqual(["CA", "US"]);
  expect(canonical.followUpQuestions?.map((q) => q.parentOptionKey)).toEqual([
    "instagram",
    "tiktok",
  ]);
  expect(canonical.followUpQuestions?.[1]?.prompt).toBe("Which creator?");
});
