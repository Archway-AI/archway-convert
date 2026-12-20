import { describe, expect, it } from "vitest";
import { losslessOrdersToRedact, readOrdersToRedactLossless } from "../src/lossless-order-ids.ts";

/** The host kit's own list: JSON.parse, then strings and numbers through String(). */
const kitIds = (body: string): string[] =>
  ((JSON.parse(body) as { orders_to_redact: unknown[] }).orders_to_redact ?? [])
    .filter((v) => typeof v === "string" || typeof v === "number")
    .map(String);

describe("readOrdersToRedactLossless", () => {
  it("keeps integers above Number.MAX_SAFE_INTEGER digit for digit", () => {
    const body = '{"orders_to_redact":[9007199254740992,9007199254740993,9007199254740994]}';
    expect(new Set(kitIds(body)).size).toBe(2);
    expect(readOrdersToRedactLossless(body)).toEqual([
      { value: "9007199254740992", numeric: true },
      { value: "9007199254740993", numeric: true },
      { value: "9007199254740994", numeric: true },
    ]);
    expect(losslessOrdersToRedact(body, kitIds(body))).toEqual([
      "9007199254740992",
      "9007199254740993",
      "9007199254740994",
    ]);
  });

  it("mirrors the kit's list for strings, escapes, non-integers and skipped values", () => {
    const body = ` {
      "customer": {"orders_to_redact": [1]},
      "orders_to_redact" : [ "gid://shopify/Order/5", "\\u0031\\u0032", 1.5e3, -0, 2.0, true, null, {"id": 3}, [4] ]
    } `;
    expect(readOrdersToRedactLossless(body)).toEqual([
      { value: "gid://shopify/Order/5", numeric: false },
      { value: "12", numeric: false },
      { value: "1500", numeric: true },
      { value: "0", numeric: true },
      { value: "2", numeric: true },
    ]);
    expect(losslessOrdersToRedact(body, kitIds(body))).toEqual(kitIds(body));
  });

  it("takes the last of duplicate keys, as JSON.parse does, including an escaped key", () => {
    const body = '{"orders_to_redact":[1],"orders\\u005fto_redact":[9007199254740993]}';
    expect(kitIds(body)).toEqual(["9007199254740992"]);
    expect(losslessOrdersToRedact(body, kitIds(body))).toEqual(["9007199254740993"]);
    expect(readOrdersToRedactLossless('{"orders_to_redact":[1],"orders_to_redact":null}')).toBe(
      undefined,
    );
  });

  it.each([
    ["not an object", "[1]"],
    ["truncated", '{"orders_to_redact":[1'],
    ["a trailing comma", '{"orders_to_redact":[1,]}'],
    ["trailing text", '{"orders_to_redact":[1]} x'],
    ["a raw control character in a string", '{"orders_to_redact":["1\u0001"]}'],
    ["a leading zero", '{"orders_to_redact":[01]}'],
    ["no orders field", '{"customer":{"id":1}}'],
    ["too deep", `{"x":${"[".repeat(300)}${"]".repeat(300)},"orders_to_redact":[]}`],
  ])("returns undefined for %s", (_label, body) => {
    expect(readOrdersToRedactLossless(body)).toBeUndefined();
  });

  it("refuses when the raw text and the kit's parsed list disagree", () => {
    const body = '{"orders_to_redact":[123]}';
    expect(() => losslessOrdersToRedact(body, ["124"])).toThrow(/losslessly/);
    expect(() => losslessOrdersToRedact(body, ["123", "124"])).toThrow(/losslessly/);
    expect(() => losslessOrdersToRedact("{}", [])).toThrow(/losslessly/);
  });
});
