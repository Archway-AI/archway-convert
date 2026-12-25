import { normalizeOrderId } from "./order-id.ts";

/**
 * Reads the top-level `orders_to_redact` array of a `customers/redact` body without turning its numbers into
 * JavaScript floats. `JSON.parse` maps the distinct order ids 9007199254740992 and 9007199254740993 to the same
 * number, so an erasure keyed on the parsed list could miss one order and erase another.
 *
 * Follows RFC 8259: a duplicate key keeps its last value, as `JSON.parse` does, and any malformed body returns
 * `undefined`. Each element is one entry in the same order as the host kit's own list, which keeps strings and
 * numbers and drops everything else.
 */
export interface LosslessOrderId {
  /** A number token exactly as written (`1e3` stays `1e3`), or a string's decoded text. */
  readonly value: string;
  readonly numeric: boolean;
}

const WHITESPACE = new Set([" ", "\t", "\n", "\r"]);
const NUMBER_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
/** The only number tokens that name an order: no sign, zero, leading zero, fraction or exponent. */
const ORDER_NUMBER_RE = /^[1-9]\d*$/;
const UNSAFE_TEXT_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const LITERALS = ["true", "false", "null"] as const;
const MAX_DEPTH = 256;

class Malformed extends Error {}

type Element = LosslessOrderId | "other";

class Scanner {
  private pos = 0;
  private readonly text: string;
  constructor(text: string) {
    this.text = text;
  }

  document(): readonly LosslessOrderId[] | undefined {
    this.skip();
    if (this.text[this.pos] !== "{") throw new Malformed();
    const orders = this.object(0, true);
    this.skip();
    if (this.pos !== this.text.length) throw new Malformed();
    return orders;
  }

  private skip(): void {
    while (WHITESPACE.has(this.text[this.pos] ?? "")) this.pos++;
  }

  private expect(char: string): void {
    this.skip();
    if (this.text[this.pos] !== char) throw new Malformed();
    this.pos++;
  }

  /** Returns the last `orders_to_redact` array's elements when `top`, else `undefined`. */
  private object(depth: number, top: boolean): readonly LosslessOrderId[] | undefined {
    this.expect("{");
    let orders: readonly LosslessOrderId[] | undefined;
    this.skip();
    if (this.text[this.pos] === "}") {
      this.pos++;
      return orders;
    }
    for (;;) {
      this.skip();
      const key = this.string();
      this.expect(":");
      this.skip();
      if (top && key === "orders_to_redact" && this.text[this.pos] === "[") {
        orders = this.array(depth + 1, true);
      } else {
        this.value(depth + 1);
        if (top && key === "orders_to_redact") orders = undefined;
      }
      this.skip();
      const next = this.text[this.pos++];
      if (next === "}") return orders;
      if (next !== ",") throw new Malformed();
    }
  }

  private array(depth: number, collect: true): LosslessOrderId[];
  private array(depth: number, collect: false): undefined;
  private array(depth: number, collect: boolean): LosslessOrderId[] | undefined {
    this.expect("[");
    const out: LosslessOrderId[] = [];
    this.skip();
    if (this.text[this.pos] === "]") {
      this.pos++;
      return collect ? out : undefined;
    }
    for (;;) {
      this.skip();
      const element = this.value(depth + 1);
      if (collect && element !== "other") out.push(element);
      this.skip();
      const next = this.text[this.pos++];
      if (next === "]") return collect ? out : undefined;
      if (next !== ",") throw new Malformed();
    }
  }

  private value(depth: number): Element {
    if (depth > MAX_DEPTH) throw new Malformed();
    const char = this.text[this.pos];
    if (char === "{") {
      this.object(depth, false);
      return "other";
    }
    if (char === "[") {
      this.array(depth, false);
      return "other";
    }
    if (char === '"') return { value: this.string(), numeric: false };
    for (const literal of LITERALS) {
      if (this.text.startsWith(literal, this.pos)) {
        this.pos += literal.length;
        return "other";
      }
    }
    NUMBER_RE.lastIndex = this.pos;
    const match = NUMBER_RE.exec(this.text);
    if (!match) throw new Malformed();
    this.pos += match[0].length;
    return { value: match[0], numeric: true };
  }

  /** One string token, decoded by `JSON.parse`, which also refuses raw control characters and bad escapes. */
  private string(): string {
    if (this.text[this.pos] !== '"') throw new Malformed();
    let end = this.pos + 1;
    for (;;) {
      const char = this.text[end];
      if (char === undefined) throw new Malformed();
      if (char === "\\") end += 2;
      else if (char === '"') break;
      else end++;
    }
    const token = this.text.slice(this.pos, end + 1);
    this.pos = end + 1;
    try {
      return JSON.parse(token) as string;
    } catch {
      throw new Malformed();
    }
  }
}

/**
 * The top-level `orders_to_redact` elements with integers kept digit for digit, or `undefined` when the body is not
 * a JSON object or has no such array.
 */
export function readOrdersToRedactLossless(
  rawBody: string,
): readonly LosslessOrderId[] | undefined {
  try {
    return new Scanner(rawBody).document();
  } catch (error) {
    if (error instanceof Malformed) return undefined;
    throw error;
  }
}

/** What the host kit's parsed list holds for an element: `JSON.parse` then `String()`. */
const hostKitText = (id: LosslessOrderId): string =>
  id.numeric ? String(Number(id.value)) : id.value;

/**
 * The order an element names, or `undefined` for anything that does not name one. A number counts only as a plain
 * positive integer token, kept digit for digit: `9007199254740993.0`, `1e3`, `0` and `-5` would otherwise round or
 * coerce into some other order's id. A string must be an order id or order GID with no control or format character.
 */
function deletableOrderId(id: LosslessOrderId): string | undefined {
  if (id.numeric) return ORDER_NUMBER_RE.test(id.value) ? id.value : undefined;
  if (UNSAFE_TEXT_RE.test(id.value)) return undefined;
  return normalizeOrderId(id.value) === undefined ? undefined : id.value;
}

/**
 * The verified body's exact order ids in place of the host kit's parsed list. The two must first agree element by
 * element (a number agrees when the kit's float text is what its token parses to), or this throws. Elements that do
 * not name an order are then dropped.
 */
export function losslessOrdersToRedact(
  rawBody: string,
  parsed: readonly string[],
): readonly string[] {
  const exact = readOrdersToRedactLossless(rawBody);
  if (
    exact === undefined ||
    exact.length !== parsed.length ||
    exact.some((id, i) => hostKitText(id) !== parsed[i])
  ) {
    throw new Error("customers/redact orders_to_redact could not be read losslessly");
  }
  return exact.flatMap((id) => deletableOrderId(id) ?? []);
}

/** The receiver has verified the signature and topic. Recover exact numeric IDs from Node 24's JSON source tokens. */
export function readDataRequestIds(rawBody: string) {
  const body = JSON.parse(rawBody, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value !== "number") return value;
    if (!context?.source || !ORDER_NUMBER_RE.test(context.source)) {
      throw new Error("Invalid numeric ID in customer data request");
    }
    return context.source;
  }) as { customer: { id: string }; data_request: { id?: unknown }; orders_requested?: unknown };
  return {
    customerId: body.customer.id,
    dataRequestId: typeof body.data_request.id === "string" ? body.data_request.id : undefined,
    ordersRequested: Array.isArray(body.orders_requested)
      ? body.orders_requested.filter((id): id is string => typeof id === "string")
      : [],
  };
}
