import { expect, test } from "vitest";
import { bindContent, parseOfferSlotKey } from "../src/index.ts";

test("keeps the original document and unsupported JSX while binding repeated offer slots", () => {
  const source = [
    "---\ntitle: Seasonal\nfeatured: true\n---",
    "# Shop",
    '<OfferSlot slotKey="hero" />',
    "<Art scale={wide ? 2 : 1} />",
    "<OfferSlot\n slotKey='hero'/>",
    '<OfferSlot slotKey="missing" />',
  ].join("\n\n");
  const hero = Object.freeze({ slotKey: "hero", priceCents: 1995 });
  const result = bindContent(source, [{ slotKey: "other", priceCents: 125 }, hero]);
  expect(result.source).toBe(source);
  expect(result.frontmatter).toEqual({ title: "Seasonal", featured: true });
  expect(result.blocks).toEqual([
    { kind: "heading", level: 1, inline: [{ text: "Shop" }] },
    { kind: "rawMdx", text: '<OfferSlot slotKey="hero" />' },
    { kind: "rawMdx", text: "<Art scale={wide ? 2 : 1} />" },
    { kind: "rawMdx", text: "<OfferSlot\n slotKey='hero'/>" },
    { kind: "rawMdx", text: '<OfferSlot slotKey="missing" />' },
  ]);
  expect(result.slots).toEqual([
    { blockIndex: 1, offer: hero },
    { blockIndex: 3, offer: hero },
  ]);
});

test("ignores examples in code, nested markers and expressions", () => {
  const source = [
    '```mdx\n<OfferSlot slotKey="hero" />\n```',
    '<Wrapper><OfferSlot slotKey="hero" /></Wrapper>',
    "<OfferSlot slotKey={hero} />",
    '<Unrelated slotKey="hero" />',
  ].join("\n\n");
  const result = bindContent(source, [{ slotKey: "hero" }]);
  expect(result.frontmatter).toEqual({});
  expect(result.slots).toEqual([]);
});

test("rejects duplicate frontmatter keys", () => {
  expect(() => bindContent("---\ntitle: first\ntitle: second\n---\n# Page", [])).toThrow();
});

test("distinguishes unbound static slots from custom JSX without losing blocks", () => {
  const source = [
    '<OfferSlot slotKey="hero" layout="compact" />',
    "<OfferSlot layout='wide' slotKey='gone'></OfferSlot>",
    '<Gallery slotKey="hero" />',
    '<OfferSlot-card layout="compact" slotKey="hero" />',
    '<OfferSlot slotKey="hero">Keep me</OfferSlot>',
    "<OfferSlot label=\"slotKey='hero'\" />",
    "<OfferSlot slotKey={hero} />",
  ].join("\n\n");
  const hero = { slotKey: "hero" };
  const result = bindContent(source, [hero]);
  expect(result.slots).toEqual([{ blockIndex: 0, offer: hero }]);
  expect(result.unboundSlotBlockIndices).toEqual([1]);
  expect(result.blocks.map(parseOfferSlotKey)).toEqual([
    "hero",
    "gone",
    null,
    null,
    null,
    null,
    null,
  ]);
  expect(bindContent(source, []).unboundSlotBlockIndices).toEqual([0, 1]);
});
