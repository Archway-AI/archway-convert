import { Disclosure } from "@archwayai/ui/ui";
import { versionName } from "../experiments/describe";
import { profileBlockTitle, readBlock } from "../blocks/describe";
import type { ConfigDomain, ProfileChange } from "@archwayai/convert-config";
import { promoCurrency, shippingTitle } from "./promo-builder";
import { partLabels } from "./change-labels";
import { ruleCurrency, resolveRulesetCurrency } from "./ruleset-currency";
import { percentText } from "./experiment-builder";
import { formatMinorUnits, formatMinorUnitsMoney } from "../../money";

const headings: Record<ConfigDomain, string> = {
  promoPlacements: "Promo placement",
  blocks: "Placement block",
  rulesets: "Rule set",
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
function withMoney(field: string, value: unknown, currency: string | undefined): unknown {
  if (!/(?:Cents|CentsOff)$/.test(field) || !Number.isInteger(value)) return value;
  const minor = value as number;
  return currency ? formatMinorUnitsMoney(minor, currency) : formatMinorUnits(minor);
}

/** A setting as merchants read it: money at its currency if known, on or off, or plain text. */
export function display(field: string, value: unknown, currency?: string): string {
  if (value === undefined || value === null) return "not set";
  if (typeof value === "boolean") return value ? "on" : "off";
  if (field === "minWinProbability" && typeof value === "number") return `${percentText(value)}%`;
  if (field.endsWith("PerArm") && typeof value === "number") return value.toLocaleString("en-US");
  if (typeof value === "number") return String(withMoney(field, value, currency));
  if (typeof value === "string")
    return field === "variantKey" ? versionName(value) : value || "blank";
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
  currencies: readonly [string | undefined, string | undefined],
): Line[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  // Only the rule itself can narrow the store currency for the conditions within it.
  const amounts = (item: unknown, currency: string | undefined) =>
    path === "rules" && isObject(item)
      ? (ruleCurrency(item, currency ?? null) ?? undefined)
      : currency;
  const nested = (keys: Iterable<string>, a: Json, b: Json) =>
    [...new Set(keys)].flatMap((key) =>
      describe(`${path}.${key}`, key, a[key], b[key], [
        amounts(a[key], currencies[0]),
        amounts(b[key], currencies[1]),
      ]),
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

/**
 * The currency an entry's amounts are in, or undefined when the entry does not say.
 * Only promo bars have a default, because the storefront SDK reads their threshold as USD.
 */
export function entryCurrency(entry: unknown): string | undefined {
  if (!isObject(entry)) return undefined;
  const code = entry["currencyCode"];
  if (typeof code === "string" && /^[A-Z]{3}$/.test(code)) return code;
  return entry["kind"] === "promo_bar" ? "USD" : undefined;
}

/** The draft entry a change refers to, which carries the currency its amounts are in. */
function draftEntry(draft: unknown, { domain, key }: ProfileChange): Json {
  const items = isObject(draft) ? draft[domain] : undefined;
  const entry = Array.isArray(items)
    ? items.find((item) => isObject(item) && (item["key"] === key || item["id"] === key))
    : undefined;
  return isObject(entry) ? entry : {};
}

export function changeLines(
  change: ProfileChange,
  draft?: unknown,
  baseline?: unknown,
  sample = false,
): readonly Line[] {
  const entry = draftEntry(draft, change);
  const replaced = (change.fieldChanges ?? []).map((item) => [item.field, item.before]);
  const rules = change.domain === "rulesets";
  const before = rules
    ? (resolveRulesetCurrency(isObject(baseline) ? baseline : undefined, undefined, sample) ??
      undefined)
    : entryCurrency({ ...entry, ...Object.fromEntries(replaced) });
  const after = rules
    ? (resolveRulesetCurrency(isObject(draft) ? draft : undefined, undefined, sample) ?? undefined)
    : entryCurrency(entry);
  return (change.fieldChanges ?? []).flatMap((item) =>
    describe(item.field, item.field, item.before, item.after, [before, after]),
  );
}

const pathLabels: Readonly<Record<string, string>> = {
  surface: "location",
  "guardrails.minExposuresPerArm": "minimum visitors per arm",
  "guardrails.minConversionsPerArm": "minimum orders per arm",
  "guardrails.minWinProbability": "minimum chance to beat control",
};

const indexedLabels: Readonly<Record<string, string>> = {
  conditions: "Condition",
  messages: "Message",
  triggers: "Trigger",
  steps: "Step",
  tiers: "Tier",
};

function changeLabel(path: string) {
  if (Object.hasOwn(pathLabels, path)) return pathLabels[path];
  return path
    .split(".")
    .map((piece) => {
      const [, field, index] = /^([^[]+)\[(\d+)\]$/.exec(piece) ?? [];
      if (field)
        return (Object.hasOwn(indexedLabels, field) ? indexedLabels[field] : field) + " " + index;
      return Object.hasOwn(partLabels, piece)
        ? partLabels[piece]
        : piece.replace(/([a-z])([A-Z])/g, "$1 $2");
    })
    .join(" · ");
}

export function PlanChanges({
  changes,
  draft,
  baseline,
  sample,
  compact = false,
}: {
  compact?: boolean | "single";
  baseline?: unknown;
  sample?: boolean;
  changes: readonly ProfileChange[];
  draft?: unknown;
}) {
  return changes.map((change) => {
    const lines = changeLines(change, draft, baseline, sample);
    const profile = change.action === "remove" ? baseline : draft;
    const entry = draftEntry(profile, change);
    const block = change.domain === "blocks" && readBlock(entry);
    const title =
      compact &&
      entry["kind"] === "promo_bar" &&
      typeof entry["freeShippingThresholdCents"] === "number"
        ? shippingTitle(entry["freeShippingThresholdCents"], promoCurrency(entry))
        : block && isObject(profile)
          ? profileBlockTitle(block, profile)
          : [entry["name"], entry["heading"], entry["title"], entry["prompt"]].find(
              (value) => typeof value === "string" && value,
            );
    const answers = change.fieldChanges?.find((item) => item.field === "options");
    const answerRows = (value: unknown) => (Array.isArray(value) ? value.filter(isObject) : []);
    const current = answerRows(answers?.after);
    const options = [...current, ...answerRows(answers?.before)];
    const labelFor = (path: string) => {
      const [, key, field] = /^options\.([^.]+)\.(.+)$/.exec(path) ?? [];
      const index = options.findIndex((row) => row["key"] === key);
      if (!field || index < 0) return changeLabel(path);
      const removed = index >= current.length;
      return (
        (removed ? "Previous answer " : "Answer ") +
        (index + 1 - (removed ? current.length : 0)) +
        " · " +
        changeLabel(field)
      );
    };
    const technical = lines.filter((line) => labelFor(line.path) !== changeLabel(line.path));
    const details = (!title || technical.length > 0) && (
      <Disclosure summary="Change details" className="technical">
        <code>{change.key}</code>
        {technical.map((line) => (
          <p key={line.path}>
            <code>{line.path}</code>
          </p>
        ))}
      </Disclosure>
    );
    if (
      compact &&
      lines.length &&
      (compact !== "single" ||
        (lines.length === 1 &&
          change.action === "update" &&
          (change.domain === "blocks" ||
            (change.domain === "promoPlacements" &&
              lines[0]?.path === "freeShippingThresholdCents") ||
            (change.domain === "rulesets" && lines[0]?.path === "enabled"))))
    ) {
      return lines.map((line, index) => (
        <div className="publish-plan-row" key={`${change.domain}:${change.key}:${line.path}`}>
          <div>
            <h3>{typeof title === "string" ? title : headings[change.domain]}</h3>
            <p className="muted">
              {change.domain === "blocks"
                ? "Block"
                : change.domain === "promoPlacements"
                  ? "Promo"
                  : headings[change.domain]}
              , {labelFor(line.path)?.toLowerCase()}
            </p>
            {index === 0 && details}
          </div>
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
        </div>
      ));
    }
    return (
      <div className="entry" key={change.domain + ":" + change.key}>
        <h3>{typeof title === "string" ? title : headings[change.domain]}</h3>
        <p>
          {actions[change.action]} {headings[change.domain]}
        </p>
        {details}
        {lines.length > 0 ? (
          <ul className="changes plan-rows">
            {lines.map((line) => (
              <li key={line.path}>
                <strong>{labelFor(line.path)}</strong>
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
          change.changedFields && <p>{change.changedFields.map(changeLabel).join(", ")}</p>
        )}
      </div>
    );
  });
}
