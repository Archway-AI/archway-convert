import { expect, it, vi } from "vitest";
import { previewPromoDraftLink, type PromoDraftLink } from "../src/promo-draft.ts";
import { parseConvertProfile } from "../src/schema.ts";

const scope = { workspaceId: "shop-a", storefrontHost: "shop.test" };

function profile(ctaHref: string, status = "draft") {
  return {
    schemaVersion: "1.0.0",
    host: { adapter: "commerce", deployment: "pilot", shopDomain: scope.storefrontHost },
    experiments: [
      {
        key: "summer",
        name: "Summer bar",
        surface: "landing_page",
        slot: "banner",
        status,
        variants: [
          { variantKey: "control", weight: 50, isHoldout: true },
          { variantKey: "treatment", weight: 50 },
        ],
      },
    ],
    promoPlacements: [
      {
        kind: "promo_bar",
        key: "banner",
        experimentKey: "summer",
        messages: ["Summer sale"],
        ctaLabel: "Shop",
        ctaHref,
      },
    ],
  };
}

function reservation(shortUrl = "https://go.shop.test/abc") {
  return vi.fn<PromoDraftLink>(async () => ({
    id: "link",
    reference: "convert:v1:demo",
    revision: 1,
    active: false as const,
    track: false as const,
    shortUrl,
  }));
}

it("previews a draft treatment without changing the original bar or reserving unsafe targets", async () => {
  const reserve = reservation();
  const input = profile("/products/summer");
  const result = await previewPromoDraftLink(scope, input, "banner", reserve);
  expect(result.preview.ctaHref).toBe("https://go.shop.test/abc");
  expect(input.promoPlacements[0]?.ctaHref).toBe("/products/summer");
  expect(reserve).toHaveBeenCalledWith({
    source: "convert",
    workspaceId: "shop-a",
    draftId: expect.stringMatching(/^[0-9a-f]{64}$/),
    slot: "banner",
    destination: "https://shop.test/products/summer",
  });

  for (const candidate of [
    profile("/products/summer", "running"),
    profile("/account/activate"),
    profile("/products/summer?signature=example"),
    profile("https://other.test/products/summer"),
    { ...input, host: { ...input.host, shopDomain: "other.test" } },
  ]) {
    await expect(previewPromoDraftLink(scope, candidate, "banner", reserve)).rejects.toThrow();
  }
  expect(reserve).toHaveBeenCalledTimes(1);
});

it("allows an ordinary cart promo but refuses a Links draft that cannot record impressions", async () => {
  const input = profile("/products/summer");
  input.experiments[0]!.surface = "cart";
  const reserve = reservation();

  expect(parseConvertProfile(input).ok).toBe(true);
  await expect(previewPromoDraftLink(scope, input, "banner", reserve)).rejects.toThrow(
    "expected_draft_promo_bar",
  );
  expect(reserve).not.toHaveBeenCalled();
});

it("reuses a reservation across unrelated profile edits but separates changed destinations", async () => {
  const reserve = reservation();
  const input = profile("/products/summer");
  await previewPromoDraftLink(scope, input, "banner", reserve);
  input.experiments[0]!.name = "Renamed experiment";
  await previewPromoDraftLink(scope, input, "banner", reserve);
  input.promoPlacements[0]!.ctaHref = "/products/autumn";
  await previewPromoDraftLink(scope, input, "banner", reserve);

  const [original, renamed, retargeted] = reserve.mock.calls.map(([request]) => request.draftId);
  expect(renamed).toBe(original);
  expect(retargeted).not.toBe(original);
});

it.each(["..", "shop..test", "-shop.test", "shop.test/other", "user@shop.test"])(
  "rejects storefront %s before reserving a link",
  async (storefrontHost) => {
    const input = profile("/products/summer");
    input.host.shopDomain = storefrontHost;
    const reserve = reservation();
    await expect(
      previewPromoDraftLink({ ...scope, storefrontHost }, input, "banner", reserve),
    ).rejects.toThrow();
    expect(reserve).not.toHaveBeenCalled();
  },
);

it("requires a usable, bounded HTTPS short URL with one slug", async () => {
  for (const url of [
    "https://../abc",
    "https://go..test/abc",
    "https://-go.test/abc",
    "https://user:pass@go.test/abc",
    "https://go.test:443/abc",
    "https://go.test/a/../abc",
    "https://go.test/abc?token=1",
    "https://go.test/" + "a".repeat(2048),
  ]) {
    await expect(
      previewPromoDraftLink(scope, profile("/products/summer"), "banner", reservation(url)),
    ).rejects.toThrow("invalid_draft_link");
  }
});
