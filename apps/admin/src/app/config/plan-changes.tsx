import type { ConfigDomain, ProfileChange } from "@archwayai/convert-config";
import { formatMinorUnitsMoney } from "../../money";

const headings: Record<ConfigDomain, string> = {
  promoPlacements: "Promo placement",
  blocks: "Placement block",
  rulesets: "Ruleset",
  surveys: "Survey",
  experiments: "Experiment",
  landingPages: "Landing page",
  host: "Store host",
};
const actions = { add: "Added", update: "Updated", remove: "Removed" } as const;
const MAX_TEXT = 160;

type Json = { readonly [key: string]: unknown };
type Line = { readonly path: string; readonly before: string; readonly after: string };

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The field naming every item uniquely, so reordered or inserted items still compare to themselves. */
function identity(items: readonly unknown[]): string | undefined {
  return ["key", "variantKey", "id", "stepKey", "slotKey", "parentOptionKey"].find((field) => {
    const ids = items.map((item) => (isObject(item) ? item[field] : undefined));
    return ids.every((id) => typeof id === "string") && new Set(ids).size === ids.length;
  });
}

/** Formats an integer in a minor-unit field, such as `fixedCentsOff`, and returns anything else as is. */
const withMoney = (field: string, value: unknown, currency: string): unknown =>
  /(?:Cents|CentsOff)$/.test(field) && Number.isInteger(value)
    ? formatMinorUnitsMoney(value as number, currency)
    : value;

/** A setting as merchants read it: money at its currency, on or off, or plain text. */
export function display(field: string, value: unknown, currency: string): string {
  if (value === undefined || value === null) return "not set";
  if (typeof value === "boolean") return value ? "on" : "off";
  if (typeof value === "number") return String(withMoney(field, value, currency));
  if (typeof value === "string") return value || "blank";
  if (Array.isArray(value)) {
    if (!value.length) return "none";
    if (value.every((item) => typeof item !== "object")) return value.join(", ");
  }
  return JSON.stringify(value, (key, item: unknown) => withMoney(key, item, currency));
}

/** Shortens long values around their first difference, so two clipped values never look the same. */
function clip(before: string, after: string): readonly [string, string] {
  if (before.length <= MAX_TEXT && after.length <= MAX_TEXT) return [before, after];
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  start = Math.max(0, start - 20);
  const cut = (text: string) =>
    (start ? "..." : "") +
    text.slice(start, start + MAX_TEXT) +
    (text.length > start + MAX_TEXT ? "..." : "");
  return [cut(before), cut(after)];
}

function describe(
  path: string,
  field: string,
  before: unknown,
  after: unknown,
  currencies: readonly [string, string],
): Line[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  const nested = (keys: Iterable<string>, a: Json, b: Json) =>
    [...new Set(keys)].flatMap((key) =>
      describe(`${path}.${key}`, key, a[key], b[key], currencies),
    );
  if ((isObject(before) || isObject(after)) && [before, after].every((v) => !v || isObject(v))) {
    const [a, b] = [(before ?? {}) as Json, (after ?? {}) as Json];
    const lines = nested([...Object.keys(a), ...Object.keys(b)], a, b);
    if (lines.length) return lines;
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length && after.length) {
    const id = identity(before);
    if (id && identity(after) === id) {
      const index = (items: readonly Json[]) =>
        Object.fromEntries(items.map((item) => [String(item[id]), item]));
      const [a, b] = [index(before), index(after)];
      const order = (items: readonly Json[], other: Json) =>
        items.map((item) => String(item[id])).filter((key) => Object.hasOwn(other, key));
      const [was, is] = [order(before, b).join(", "), order(after, a).join(", ")];
      return [
        ...nested([...Object.keys(a), ...Object.keys(b)], a, b),
        ...(was === is ? [] : [{ path: `${path} order`, before: was, after: is }]),
      ];
    }
    if (before.length === after.length)
      return before.flatMap((item, i) =>
        describe(`${path}[${i + 1}]`, field, item, after[i], currencies),
      );
  }
  const [was, is] = clip(
    display(field, before, currencies[0]),
    display(field, after, currencies[1]),
  );
  return [{ path, before: was, after: is }];
}

/** The draft entry a change refers to, which carries the currency its amounts are in. */
function draftCurrency(draft: unknown, { domain, key }: ProfileChange): string {
  const items = isObject(draft) ? draft[domain] : undefined;
  const entry = Array.isArray(items)
    ? items.find((item) => isObject(item) && item["key"] === key)
    : undefined;
  return currencyOr(isObject(entry) ? entry["currencyCode"] : undefined, "USD");
}
const currencyOr = (value: unknown, fallback: string) =>
  typeof value === "string" && /^[A-Z]{3}$/.test(value) ? value : fallback;

export function changeLines(change: ProfileChange, draft?: unknown): readonly Line[] {
  const after = draftCurrency(draft, change);
  const moved = change.fieldChanges?.find(({ field }) => field === "currencyCode");
  const before = moved ? currencyOr(moved.before, "USD") : after;
  return (change.fieldChanges ?? []).flatMap((item) =>
    describe(item.field, item.field, item.before, item.after, [before, after]),
  );
}

export function PlanChanges({
  changes,
  draft,
}: {
  changes: readonly ProfileChange[];
  draft?: unknown;
}) {
  return changes.map((change) => {
    const lines = changeLines(change, draft);
    return (
      <div className="entry" key={change.domain + ":" + change.key}>
        <h3>{headings[change.domain]}</h3>
        <p>
          {actions[change.action]} <code>{change.key}</code>
        </p>
        {lines.length > 0 ? (
          <ul className="changes">
            {lines.map((line) => (
              <li key={line.path}>
                <strong>{line.path}</strong>
                <dl className="change-values">
                  <div>
                    <dt>Before</dt>
                    <dd>{line.before}</dd>
                  </div>
                  <div>
                    <dt>After</dt>
                    <dd>{line.after}</dd>
                  </div>
                </dl>
              </li>
            ))}
          </ul>
        ) : (
          change.changedFields && <p>{change.changedFields.join(", ")}</p>
        )}
      </div>
    );
  });
}
