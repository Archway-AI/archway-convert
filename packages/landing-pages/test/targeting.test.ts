import { expect, it } from "vitest";
import { matchLandingPageTargeting as matches } from "../src/targeting.ts";

const rules = {
  utmSources: ["social", "search"],
  utmCampaigns: ["gift"],
  countries: ["US"],
  customerTags: ["member", "vip"],
};
const context = {
  utm: { utm_source: "social", utm_campaign: "gift" },
  countryCode: "us",
  customer: { tags: ["new", "vip"] },
};
it("requires every configured dimension and accepts one matching tag", () => {
  expect(matches(rules, context)).toBe(true);
  expect(matches({ customerTags: [], countries: [] }, {})).toBe(true);
});
it.each([
  { countryCode: "CA" },
  { countryCode: undefined },
  { countryCode: "" },
  { countryCode: "  " },
  { customer: { tags: ["new"] } },
  { utm: { utm_source: "social" } },
  { utm: { utm_campaign: "gift", utm_source: "other" } },
])("excludes mismatches %o", (override) => {
  expect(matches(rules, { ...context, ...override })).toBe(false);
});

it("does not equate missing UTM values with the empty string", () => {
  expect(matches({ utmSources: [""] }, {})).toBe(false);
  expect(matches({ utmCampaigns: [""] }, { utm: {} })).toBe(false);
});

it("ignores empty allowlists and requires tags for a customer filter", () => {
  expect(matches({ utmSources: [], utmCampaigns: [], countries: [], customerTags: [] }, {})).toBe(
    true,
  );
  expect(matches({ customerTags: ["vip"] }, { customer: {} })).toBe(false);
});
