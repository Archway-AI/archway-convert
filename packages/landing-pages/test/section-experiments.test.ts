import { describe, expect, it } from "vitest";
import {
  interpolateMessageMatch,
  isUrlProp,
  resolveSectionVariants,
} from "../src/section-experiments.ts";

const context = {
  utm: { utm_campaign: "Winter", utm_term: "boots" },
  countryCode: "CA",
};

it("replaces only allowed tokens in one pass, treating values as plain text", () => {
  expect(
    interpolateMessageMatch(
      "{{ utm.campaign | All }} {{utm.term|items}} in {{ geo.country | store }}",
      context,
    ),
  ).toBe("Winter boots in CA");
  expect(
    interpolateMessageMatch("{{ utm.campaign | All }}", {
      utm: { utm_campaign: "{{geo.country|x}} $&" },
    }),
  ).toBe("{{geo.country|x}} $&");
  expect(interpolateMessageMatch("{{ constructor.constructor() }}", {})).toBe(
    "{{ constructor.constructor() }}",
  );
});

it("uses the author's copy for absent, empty or stripped inputs", () => {
  expect(
    interpolateMessageMatch(
      "{{utm.campaign| Gifts }} {{utm.term|for you}} {{geo.country|worldwide}}",
      { utm: { utm_term: " \u200B\u202E  ", utm_campaign: "<>\u0000\u2028" } },
    ),
  ).toBe("Gifts for you worldwide");
});

it("removes markup delimiters and controls from every source, then caps the whole message", () => {
  const copy = interpolateMessageMatch("<b>\n{{utm.term|<sale>}} {{utm.campaign|x}}", {
    utm: { utm_campaign: "<img src=x onerror=alert(1)>\r\u007f\u0085" },
  });
  expect(copy).toBe("bsale img src=x onerror=alert(1)");
  expect(
    interpolateMessageMatch("x".repeat(199) + "{{utm.term|x}}!", {
      utm: { utm_term: "🎉more" },
    }),
  ).toBe("x".repeat(199) + "🎉");
});

const page = {
  sectionVariants: {
    hero: {
      b: { cmsBlockRef: "hero-alt", propsOverrides: { title: "{{utm.term|All}}", count: 3 } },
    },
    bar: { off: { cmsBlockRef: "offer", hidden: true } },
    cta: { a: { cmsBlockRef: "buy" } },
  },
};

it("resolves independent sections without mutating the page or overriding unassigned blocks", () => {
  expect(
    resolveSectionVariants(page, context, {
      hero: {
        assigned: true,
        experimentId: "headline",
        variantKey: "b",
        isHoldout: false,
        bucket: 37,
        exposureHash: "hash",
      },
      bar: "off",
    }),
  ).toEqual({
    hero: {
      variantKey: "b",
      cmsBlockRef: "hero-alt",
      propsOverrides: { title: "boots", count: 3 },
    },
    bar: { variantKey: "off", cmsBlockRef: "offer", hidden: true },
  });
  expect(page.sectionVariants.hero.b.propsOverrides.title).toBe("{{utm.term|All}}");
});

it("keeps base content for paused experiments and holdouts", () => {
  expect(
    resolveSectionVariants(page, context, {
      hero: {
        assigned: false,
        experimentId: "headline",
        status: "paused",
        reason: "experiment_not_running",
      },
      bar: {
        assigned: true,
        experimentId: "visibility",
        variantKey: "off",
        isHoldout: true,
        bucket: 0,
        exposureHash: "hash",
      },
    }),
  ).toEqual({});
});

it("reports an invalid assignment instead of looking up inherited properties", () => {
  expect(() => resolveSectionVariants(page, context, { missing: "a" })).toThrow(/missing/);
  expect(() => resolveSectionVariants(page, context, { hero: "constructor" })).toThrow(/hero/);
});

describe("propsOverrides URL and prototype safety", () => {
  const pageWith = (propsOverrides: Record<string, string | number | boolean>) => ({
    sectionVariants: { hero: { b: { cmsBlockRef: "hero-alt", propsOverrides } } },
  });
  const hostile = { utm: { utm_campaign: "javascript:alert(1)", utm_term: "boots" } };

  it.each([
    "href",
    "src",
    "url",
    "action",
    "formAction",
    "poster",
    "cite",
    "data",
    "ctaHref",
    "imageUrl",
    "logoSrc",
  ])("skips a message-match template in the URL prop %s", (name) => {
    const resolved = resolveSectionVariants(
      pageWith({ [name]: "{{utm.campaign|/fallback}}", title: "{{utm.term|All}}" }),
      hostile,
      { hero: "b" },
    );
    expect(resolved.hero!.propsOverrides).toEqual({ title: "boots" });
  });

  it("passes a literal URL prop through untouched", () => {
    const resolved = resolveSectionVariants(
      pageWith({ href: "/collections/boots?a=1&b=2" }),
      hostile,
      {
        hero: "b",
      },
    );
    expect(resolved.hero!.propsOverrides).toEqual({ href: "/collections/boots?a=1&b=2" });
  });

  it.each(["__proto__", "constructor", "prototype"])("rejects the reserved prop %s", (name) => {
    const props = JSON.parse(`{"${name}":"x"}`) as Record<string, string>;
    expect(() => resolveSectionVariants(pageWith(props), hostile, { hero: "b" })).toThrow(
      /Reserved/,
    );
  });

  it("classifies URL-typed prop names", () => {
    for (const name of ["href", "HREF", "formAction", "backgroundImageUrl", "iconSrc", "linkHref"])
      expect(isUrlProp(name)).toBe(true);
    for (const name of ["title", "subtitle", "hrefLabel", "source", "dataLabel"])
      expect(isUrlProp(name)).toBe(false);
  });
});
