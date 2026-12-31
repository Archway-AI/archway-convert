import { RulesetSchema } from "@archwayai/convert-config/schema";
import {
  amountHint,
  amountText,
  parseAmount,
  pinnedCurrency,
  rebaseAmount,
  ruleCurrency,
  type RulesetCurrency,
} from "./ruleset-currency";
import { applyText, text, whole, type TextRule } from "./text-rules";
import {
  fail,
  failed,
  KEY_RE,
  list,
  numeric,
  objects,
  plain,
  slug,
  splitList,
  str,
  uniqueKey,
  wholeNumber,
  type BuiltEntry,
  type Failure,
  type Json,
} from "./promo-builder";

/** Whether rulesets can be merged in: a missing list is fine, any other value must not be replaced. */
export const hasRulesetList = (profile: Json) =>
  profile["rulesets"] === undefined || Array.isArray(profile["rulesets"]);

/* Conditions */

export const conditionTypes = [
  ["cart_subtotal", "Cart subtotal"],
  ["country_code", "Shopper country"],
  ["cart_contains_product", "Products in cart"],
  ["cart_contains_variant", "Variants in cart"],
  ["cart_contains_collection", "Collections in cart"],
  ["cart_contains_tag", "Product tags in cart"],
  ["cart_line_count", "Number of cart items"],
  ["customer_tag", "Customer tags"],
  ["customer_subscriber", "Subscriber status"],
  ["customer_order_count", "Past orders"],
] as const;
export type GuidedCondition = (typeof conditionTypes)[number][0];

export interface ConditionRow {
  /** `advanced` conditions are kept exactly as saved. They can only be removed. */
  readonly type: GuidedCondition | "advanced";
  readonly operator: string;
  /** In the currency of the rule, such as "50.00", or minor units when it has none. */
  readonly minAmount: string;
  readonly maxAmount: string;
  /** Comma separated. */
  readonly countries: string;
  /** Comma separated IDs or tags. */
  readonly values: string;
  readonly min: string;
  readonly max: string;
  readonly mode: "distinct_lines" | "total_quantity";
  readonly isSubscriber: "true" | "false";
  /** The saved condition, so settings that did not change stay exactly as they were. */
  readonly raw?: Json;
}

export const newCondition: ConditionRow = {
  type: "cart_subtotal",
  operator: "any",
  minAmount: "",
  maxAmount: "",
  countries: "",
  values: "",
  min: "",
  max: "",
  mode: "distinct_lines",
  isSubscriber: "true",
};

/** The list that each condition type about products, collections or tags reads. */
const valueLists = {
  cart_contains_product: ["productIds", "product ID"],
  cart_contains_variant: ["variantIds", "variant ID"],
  cart_contains_collection: ["collectionIds", "collection ID"],
  cart_contains_tag: ["tags", "tag"],
  customer_tag: ["tags", "customer tag"],
} as const;
type ListCondition = keyof typeof valueLists;
export const isListCondition = (type: ConditionRow["type"]): type is ListCondition =>
  Object.hasOwn(valueLists, type);

const isGuided = (type: unknown): type is GuidedCondition =>
  conditionTypes.some(([guided]) => guided === type);
const COUNTRY_OPERATORS: readonly string[] = ["in", "not_in"];

/** Whether a saved value would change when typed into a comma separated field. */
const hasUnsafeValue = (values: unknown) =>
  list(values).some((value) => typeof value === "string" && /,|[\r\n]|^\s|\s$/.test(value));

function conditionRow(raw: Json, currency: RulesetCurrency): ConditionRow {
  const { type } = raw;
  if (!isGuided(type) || (isListCondition(type) && hasUnsafeValue(raw[valueLists[type][0]])))
    return { ...newCondition, type: "advanced", raw };
  return {
    type,
    operator: str(raw["operator"], newCondition.operator),
    minAmount: amountText(raw["minCents"], currency),
    maxAmount: amountText(raw["maxCents"], currency),
    countries: list(raw["countries"]).join(", "),
    values: isListCondition(type) ? list(raw[valueLists[type][0]]).join(", ") : "",
    min: numeric(raw["min"]),
    max: numeric(raw["max"]),
    mode: raw["mode"] === "total_quantity" ? "total_quantity" : "distinct_lines",
    isSubscriber: raw["isSubscriber"] === false ? "false" : "true",
    raw,
  };
}

/** The row with another type. The operator changes only when the new type does not have it. */
export function withConditionType(row: ConditionRow, type: GuidedCondition): ConditionRow {
  const byCountry = COUNTRY_OPERATORS.includes(row.operator);
  if (type === "country_code") return { ...row, type, operator: byCountry ? row.operator : "in" };
  return { ...row, type, operator: byCountry ? "any" : row.operator };
}

const cents =
  (currency: RulesetCurrency) =>
  (value: string): number | Failure =>
    parseAmount(value, currency) ?? fail(`Enter each subtotal as ${amountHint(currency)}.`);
function count(value: string): number | Failure {
  const number = Number(value);
  return /^\d+$/.test(value.trim()) && Number.isSafeInteger(number)
    ? number
    : fail("Enter minimums and maximums as whole numbers of 0 or more.");
}

const amountBounds = (currency: RulesetCurrency): readonly TextRule<ConditionRow>[] => [
  { field: "minAmount", optional: true, read: cents(currency) },
  { field: "maxAmount", optional: true, read: cents(currency) },
];
const countBounds: readonly TextRule<ConditionRow>[] = [
  { field: "min", optional: true, read: count },
  { field: "max", optional: true, read: count },
];

/** At least one bound, in the right order. */
function checkBounds(min: unknown, max: unknown): Failure | null {
  if (min === undefined && max === undefined) return fail("Enter a minimum, a maximum or both.");
  return typeof min === "number" && typeof max === "number" && min > max
    ? fail("Keep the minimum at or below the maximum.")
    : null;
}

function countryCodes(value: string): string[] | Failure {
  const codes = splitList(value).map((code) => code.toUpperCase());
  return codes.length && codes.every((code) => /^[A-Z]{2}$/.test(code))
    ? codes
    : fail("Use 2-letter country codes such as US, CA.");
}

const idList = (label: string) => (value: string) => {
  const values = splitList(value);
  return values.length
    ? (values.map((item) => plain(item, `each ${label}`, 512)).find(failed) ?? values)
    : fail(`Enter at least one ${label}.`);
};

/** One condition patched onto the saved one it came from, so unchanged settings never move. */
function buildCondition(row: ConditionRow, currency: RulesetCurrency): Json | Failure {
  const { type, raw } = row;
  if (type === "advanced") return raw ?? fail("Remove the condition that has no settings.");
  const before = raw?.["type"] === type ? raw : undefined;
  const shown = before && conditionRow(before, currency);
  const condition: Json = { ...before, type };
  if ((isListCondition(type) || type === "country_code") && row.operator !== shown?.operator)
    condition["operator"] = row.operator;

  if (isListCondition(type)) {
    const [field, label] = valueLists[type];
    if (row.values === shown?.values) return condition;
    const values = idList(label)(row.values);
    return failed(values) ? values : { ...condition, [field]: values };
  }
  switch (type) {
    case "country_code": {
      const rule = { field: "countries", read: countryCodes } as const;
      return applyText(condition, [rule], row, shown) ?? condition;
    }
    case "customer_subscriber":
      return { ...condition, isSubscriber: row.isSubscriber === "true" };
    case "cart_subtotal": {
      const { minCents, maxCents } = condition;
      const bounds: Json = { minAmount: minCents, maxAmount: maxCents };
      const problem =
        applyText(bounds, amountBounds(currency), row, shown) ??
        checkBounds(bounds["minAmount"], bounds["maxAmount"]);
      return (
        problem ?? compact({ type, minCents: bounds["minAmount"], maxCents: bounds["maxAmount"] })
      );
    }
    default: {
      // Leaving the mode out means the same as counting different items.
      if (type === "cart_line_count" && row.mode !== (shown ?? newCondition).mode)
        condition["mode"] = row.mode;
      const problem =
        applyText(condition, countBounds, row, shown) ??
        checkBounds(condition["min"], condition["max"]);
      return problem ?? condition;
    }
  }
}

const compact = (entry: Json): Json =>
  Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined));

/* Actions */

export const actionTypes = [
  ["static_variants", "These products"],
  ["collection_filter", "From a collection"],
  ["copurchase", "Often bought together"],
  ["no_products", "No products"],
] as const;
export const collectionSorts = [
  ["bestselling", "Best selling"],
  ["price_asc", "Price, low to high"],
  ["price_desc", "Price, high to low"],
  ["manual", "Manual order"],
] as const;
export const copurchaseSources = [
  ["cart_products", "All products in the cart"],
  ["highest_value_item", "With the highest-priced cart item"],
] as const;

export interface ActionForm {
  /** An `advanced` action is kept exactly as saved unless another type is chosen. */
  readonly type: (typeof actionTypes)[number][0] | "advanced";
  /** Comma separated. */
  readonly variantIds: string;
  readonly excludeInCart: boolean;
  readonly discountPercent: string;
  readonly badge: string;
  readonly collectionId: string;
  readonly sortBy: (typeof collectionSorts)[number][0];
  readonly limit: string;
  readonly source: (typeof copurchaseSources)[number][0];
  readonly minConfidence: string;
  readonly minSupport: string;
  /** The saved action, so settings the form does not show survive while its type stays the same. */
  readonly rawAction?: Json;
}

export const newAction: ActionForm = {
  type: "static_variants",
  variantIds: "",
  // Shoppers never see items already in their cart unless a rule says otherwise.
  excludeInCart: true,
  discountPercent: "",
  badge: "",
  collectionId: "",
  sortBy: "bestselling",
  limit: "",
  source: "cart_products",
  minConfidence: "",
  minSupport: "",
};

/** Whether a saved action lists variant IDs that comma separated text would split. */
export const hasLockedVariants = (rawAction: Json | undefined) =>
  rawAction?.["type"] === "static_variants" && hasUnsafeValue(rawAction["variantIds"]);

function percentage(value: unknown) {
  if (typeof value !== "number") return "";
  return String(Number((value * 100).toPrecision(15)));
}

function actionForm(rawAction: Json): ActionForm {
  return {
    type: actionTypes.find(([type]) => type === rawAction["type"])?.[0] ?? "advanced",
    variantIds: list(rawAction["variantIds"]).join(", "),
    excludeInCart: rawAction["excludeInCart"] !== false,
    discountPercent: numeric(rawAction["discountPercent"]),
    badge: str(rawAction["badge"]),
    collectionId: str(rawAction["collectionId"]),
    sortBy: collectionSorts.find(([sort]) => sort === rawAction["sortBy"])?.[0] ?? "bestselling",
    limit: numeric(rawAction["limit"]),
    source: rawAction["source"] === "highest_value_item" ? "highest_value_item" : "cart_products",
    minConfidence: percentage(rawAction["minConfidence"]),
    minSupport: percentage(rawAction["minSupport"]),
    rawAction,
  };
}

const decimal = (label: string, max: number) => (value: string) => {
  const number = Number(value);
  return /^(?:\d+\.?\d*|\.\d+)$/.test(value.trim()) && number <= max
    ? number
    : fail(`Enter ${label} as a number from 0 to ${max}.`);
};
const share = (label: string) => (value: string) => {
  const percent = decimal(label, 100)(value);
  return typeof percent === "number" ? percent / 100 : percent;
};
const badgeRule: TextRule<ActionForm> = {
  field: "badge",
  optional: true,
  read: text("the badge", 60),
};
const limitRule: TextRule<ActionForm> = {
  field: "limit",
  optional: true,
  read: whole("the maximum products", 1, 24),
};

const actionRules: Readonly<
  Record<Exclude<ActionForm["type"], "advanced">, readonly TextRule<ActionForm>[]>
> = {
  static_variants: [
    { field: "variantIds", read: idList("variant ID") },
    { field: "discountPercent", optional: true, read: decimal("the percent off", 100) },
    badgeRule,
  ],
  collection_filter: [
    { field: "collectionId", read: text("a collection ID", 512) },
    limitRule,
    badgeRule,
  ],
  copurchase: [
    { field: "minConfidence", optional: true, read: share("the minimum confidence") },
    { field: "minSupport", optional: true, read: share("the minimum support") },
    limitRule,
    badgeRule,
  ],
  no_products: [],
};
/** Settings with a default, which stay left out until someone picks another value. */
const actionChoices = {
  static_variants: ["excludeInCart"],
  collection_filter: ["excludeInCart", "sortBy"],
  copurchase: ["excludeInCart", "source"],
  no_products: [],
} as const;

// Locked IDs cannot be edited as text and stay as saved.
function editableActionRules(
  type: Exclude<ActionForm["type"], "advanced">,
  before: Json | undefined,
) {
  return actionRules[type].filter(
    ({ field }) => field !== "variantIds" || !hasLockedVariants(before),
  );
}

function buildAction(form: ActionForm): Json | Failure {
  const { type, rawAction } = form;
  if (type === "advanced") return rawAction ?? fail("Choose what this rule recommends.");
  const before = rawAction?.["type"] === type ? rawAction : undefined;
  const shown = before && actionForm(before);
  const action: Json = { ...before, type };
  for (const field of actionChoices[type])
    if (form[field] !== (shown ?? newAction)[field]) action[field] = form[field];
  return applyText(action, editableActionRules(type, before), form, shown) ?? action;
}

const hiddenActionSettings = [
  ["copyOverride", "action copy overrides"],
  ["attributeBinding", "line attribute rules"],
  ["customAttributes", "custom line attributes"],
  ["minPriceCents", "price filters"],
  ["maxPriceCents", "price filters"],
  ["includeUnavailable", "unavailable-item settings"],
] as const;
/** Settings of a saved action that the form keeps but does not show. */
export const hiddenSettings = (action: Json): readonly string[] => [
  ...new Set(
    hiddenActionSettings.flatMap(([field, label]) =>
      action[field] === undefined || (Array.isArray(action[field]) && !list(action[field]).length)
        ? []
        : [label],
    ),
  ),
];

/* Rules */

export interface RuleRow {
  /** Names the row while editing. Never saved. */
  readonly rowId: string;
  /** The ID of a rule that was saved before. Reports refer to it, so it never changes. */
  readonly savedId?: string;
  /** The ID chosen for a new rule. Blank picks one from its name. */
  readonly id: string;
  readonly name: string;
  readonly priority: string;
  readonly match: "all" | "any";
  readonly stopOnMatch: boolean;
  /** What the amounts in `conditions` are typed in. Fixed with the text, so neither moves alone. */
  readonly currency: RulesetCurrency;
  readonly conditions: readonly ConditionRow[];
  readonly action: ActionForm;
}

const MIN_PRIORITY = -1000;
const MAX_PRIORITY = 10000;
export const MAX_RULES = 256;

const newRule: Omit<RuleRow, "rowId" | "priority" | "currency"> = {
  id: "",
  name: "",
  match: "all",
  stopOnMatch: false,
  conditions: [newCondition],
  action: newAction,
};

/** The priority Convert runs a rule at. A rule without one runs at 0. */
const priorityOf = ({ priority }: Pick<RuleRow, "priority">) => Number(priority);

/** Rows in the order Convert runs them. Rules with the same priority keep their order. */
export function sortRules(rows: readonly RuleRow[]): readonly RuleRow[] {
  return rows.every((row) => Number.isFinite(priorityOf(row)))
    ? rows.toSorted((a, b) => priorityOf(a) - priorityOf(b))
    : rows;
}

const renumber = (rows: readonly RuleRow[]) =>
  rows.map((row, index) => ({ ...row, priority: String(index + 1) }));

/** Swaps a rule with the one before or after it, and gives it a priority that runs it there. */
export function moveRule(
  rows: readonly RuleRow[],
  fromIndex: number,
  direction: "up" | "down",
): readonly RuleRow[] {
  const toIndex = fromIndex + (direction === "up" ? -1 : 1);
  const [moved, other] = [rows[fromIndex], rows[toIndex]];
  if (!moved || !other) return rows;
  const swapped = rows.with(toIndex, moved).with(fromIndex, other);
  const priorities = rows.map(priorityOf);
  const ordered = priorities.every(
    (priority, index) => index === 0 || priority >= priorities[index - 1]!,
  );
  if (!ordered || priorities[fromIndex] === priorities[toIndex]) return renumber(swapped);
  return swapped
    .with(toIndex, { ...moved, priority: other.priority })
    .with(fromIndex, { ...other, priority: moved.priority });
}

/**
 * The row with other settings. When they change which currency the rule is limited to, its amounts
 * are written in the new one and keep their minor units.
 */
export function changeRule(
  row: RuleRow,
  values: Partial<RuleRow>,
  storeCurrency: RulesetCurrency,
): RuleRow {
  const pinOf = ({ match, conditions }: RuleRow) =>
    pinnedCurrency({ match, conditions: conditions.map(({ raw }) => raw) });
  const next = { ...row, ...values };
  const pin = pinOf(next);
  if (pin === pinOf(row)) return next;
  const currency = pin === undefined ? storeCurrency : pin;
  const rebase = (amount: string) => rebaseAmount(amount, row.currency, currency);
  return {
    ...next,
    currency,
    conditions: next.conditions.map((condition) => ({
      ...condition,
      minAmount: rebase(condition.minAmount),
      maxAmount: rebase(condition.maxAmount),
    })),
  };
}

/** Adds a blank rule that runs after every other one. */
export function addRule(rows: readonly RuleRow[], currency: RulesetCurrency): readonly RuleRow[] {
  const used = new Set(rows.map(({ rowId }) => rowId));
  let n = 1;
  while (used.has(`new-${n}`)) n++;
  const last = Math.max(0, ...rows.map(priorityOf).filter(Number.isFinite));
  const added = [...rows, { ...newRule, rowId: `new-${n}`, priority: String(last + 1), currency }];
  return last < MAX_PRIORITY ? added : renumber(added);
}

function ruleRow(rule: Json, storeCurrency: RulesetCurrency): RuleRow {
  const id = str(rule["id"]);
  const currency = ruleCurrency(rule, storeCurrency);
  return {
    rowId: `saved-${id}`,
    savedId: id,
    id,
    name: str(rule["name"]),
    priority: numeric(rule["priority"]),
    match: rule["match"] === "any" ? "any" : "all",
    stopOnMatch: rule["stopOnMatch"] === true,
    currency,
    conditions: objects(rule["conditions"]).map((raw) => conditionRow(raw, currency)),
    action: actionForm(rule["action"] as Json),
  };
}

const ruleRules: readonly TextRule<RuleRow>[] = [
  { field: "name", optional: true, read: text("the rule name", 120) },
  {
    field: "priority",
    optional: true,
    read: (value) => wholeNumber(value, "the priority", MIN_PRIORITY, MAX_PRIORITY),
  },
];

function buildRule(row: RuleRow, id: string, before: Json | undefined): Json | Failure {
  if (!KEY_RE.test(id))
    return fail("Use a rule ID of lowercase letters, numbers, hyphens or underscores.");
  const shown = before && ruleRow(before, row.currency);
  const rule: Json = { ...before, id, match: row.match };
  const problem = applyText(rule, ruleRules, row, shown);
  if (problem) return problem;
  if (row.stopOnMatch !== (shown?.stopOnMatch ?? false)) rule["stopOnMatch"] = row.stopOnMatch;
  const conditions = row.conditions.map((condition) => buildCondition(condition, row.currency));
  const badCondition = conditions.findIndex(failed);
  if (badCondition !== -1)
    return fail(`Condition ${badCondition + 1}: ${(conditions[badCondition] as Failure).message}`);
  const action = buildAction(row.action);
  return failed(action) ? action : { ...rule, conditions, action };
}

/** Saving stops at the first error. Show independent repairs together on each invalid row. */
export function ruleProblems(
  rows: readonly RuleRow[],
  existing: Json | undefined,
  base: Json | null,
) {
  const saved = objects(existing?.["rules"]);
  return buildRules(rows, existing, base).map((rule, index) => {
    const row = rows[index];
    if (!failed(rule) || !row) return [];
    const messages = new Set([rule.message]);
    function checkFields<F extends object>(
      fields: readonly TextRule<F>[],
      form: F,
      initial: F | undefined,
    ) {
      for (const field of fields) {
        const error = applyText({}, [field], form, initial);
        if (error) messages.add(error.message);
      }
    }
    const before = saved.find((entry) => row.savedId && entry["id"] === row.savedId);
    checkFields(ruleRules, row, before && ruleRow(before, row.currency));
    row.conditions.forEach((condition, position) => {
      const result = buildCondition(condition, row.currency);
      if (failed(result)) messages.add(`Condition ${position + 1}: ${result.message}`);
    });
    const { action } = row;
    if (action.type === "advanced") {
      const result = buildAction(action);
      if (failed(result)) messages.add(result.message);
    } else {
      const raw = action.rawAction?.["type"] === action.type ? action.rawAction : undefined;
      checkFields(editableActionRules(action.type, raw), action, raw && actionForm(raw));
    }
    return Array.from(messages, (message) => `Rule ${index + 1}: ${message}`);
  });
}

function buildRules(
  rows: readonly RuleRow[],
  existing: Json | undefined,
  base: Json | null,
): readonly (Json | Failure)[] {
  const saved = objects(existing?.["rules"]);
  // IDs of removed rules stay reserved, so reports never mix a new rule with an old one.
  const reserved = new Set([...saved, ...objects(base?.["rules"])].map((rule) => str(rule["id"])));
  const taken = [...reserved, ...rows.map(({ id }) => id.trim())];
  const seen = new Set<string>();
  return rows.map((row, index) => {
    const before =
      row.savedId === undefined ? undefined : saved.find((rule) => rule["id"] === row.savedId);
    let id = row.savedId ?? row.id.trim();
    if (!id) {
      id = uniqueKey(slug(row.name) || `rule-${index + 1}`, taken);
      taken.push(id);
    }
    if (seen.has(id)) return fail(`Rule ID ${id} is used twice. Give each rule its own ID.`);
    if (id !== row.savedId && reserved.has(id))
      return fail(
        `Rule ID ${id} was already used by a saved rule. Choose another ID so reporting history stays separate.`,
      );
    seen.add(id);
    return buildRule(row, id, before);
  });
}

const byPriority = (rules: readonly Json[]) =>
  rules.toSorted((a, b) => Number(a["priority"] ?? 0) - Number(b["priority"] ?? 0));

/** Rules as saved when they still run in the order shown, so reading them never reorders the list. */
function inSavedOrder(rules: readonly Json[], existing: Json | undefined): readonly Json[] {
  const saved = objects(existing?.["rules"]).map((rule) => rule["id"]);
  const position = ({ id }: Json) => (saved.includes(id) ? saved.indexOf(id) : saved.length);
  const shown = byPriority(rules);
  const kept = rules.toSorted((a, b) => position(a) - position(b));
  return byPriority(kept).every((rule, index) => rule === shown[index]) ? kept : shown;
}

/* The ruleset */

export interface RulesetForm {
  /** The ruleset ID. */
  readonly key: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly maxResults: string;
  /** In the order Convert runs them. */
  readonly rules: readonly RuleRow[];
}

const NEW_KEY = "new-ruleset";
const NEW_NAME = "New ruleset";
const NEW_MIN_CENTS = 5000;

/** The form a new ruleset starts from. */
export const newRuleset = (currency: RulesetCurrency): RulesetForm => ({
  key: NEW_KEY,
  name: NEW_NAME,
  enabled: true,
  maxResults: "1",
  rules: [
    {
      ...newRule,
      rowId: "new-1",
      stopOnMatch: true,
      priority: "1",
      currency,
      conditions: [{ ...newCondition, minAmount: amountText(NEW_MIN_CENTS, currency) }],
    },
  ],
});

const rulesetRules: readonly TextRule<RulesetForm>[] = [
  { field: "name", read: text("a name", 120) },
  {
    field: "maxResults",
    optional: true,
    read: whole("the maximum recommendations", 1, 24),
  },
];

/**
 * The ruleset the form describes, patched onto `existing` so settings it does not show survive.
 * `base` is the published ruleset, whose rule IDs are never given to a new rule.
 */
export function buildRulesetEntry(
  existing: Json | undefined,
  form: RulesetForm,
  base: Json | null = existing ?? null,
): BuiltEntry {
  if (!KEY_RE.test(form.key))
    return fail("Use an ID of lowercase letters, numbers, hyphens or underscores.");
  const shown = existing && rulesetFormFromEntry(existing, null);
  const entry: Json = { ...existing, id: form.key };
  if (form.enabled !== shown?.enabled) entry["enabled"] = form.enabled;
  const problem = applyText(entry, rulesetRules, form, shown);
  if (problem) return problem;
  if (form.rules.length > MAX_RULES) return fail(`Keep a ruleset to ${MAX_RULES} rules.`);
  const rules = buildRules(form.rules, existing, base);
  const badRule = rules.findIndex(failed);
  if (badRule !== -1) return fail(`Rule ${badRule + 1}: ${(rules[badRule] as Failure).message}`);
  entry["rules"] = inSavedOrder(rules as readonly Json[], existing);
  // The same check that publishing runs, including how deep and how large the conditions are.
  return RulesetSchema.safeParse(entry).success
    ? { ok: true, entry }
    : fail(
        "These rules cannot be published. Remove some conditions, or fix the saved advanced settings in Source JSON.",
      );
}

/** What the simulator can test already: every finished rule, whatever else is still half typed. */
export function buildRulesetPreview(
  existing: Json | undefined,
  form: RulesetForm,
  base: Json | null = existing ?? null,
): BuiltEntry {
  const built = buildRules(form.rules, existing, base);
  return buildRulesetEntry(
    existing,
    {
      ...form,
      key: KEY_RE.test(form.key) ? form.key : NEW_KEY,
      name: failed(plain(form.name, "a name", 120)) ? NEW_NAME : form.name,
      maxResults: failed(wholeNumber(form.maxResults, "", 1, 24)) ? "" : form.maxResults,
      rules: form.rules.flatMap((row, index) => {
        const rule = built[index]!;
        // The chosen ID goes along, because leaving out a rule can change how one is picked.
        return failed(rule) ? [] : [{ ...row, id: str((rule as Json)["id"]) }];
      }),
    },
    base,
  );
}

/**
 * The saved values of a ruleset. Settings it does not have are blank, never the create defaults.
 * Amounts are in `storeCurrency` unless a rule is limited to a currency of its own.
 */
export const rulesetFormFromEntry = (entry: Json, storeCurrency: RulesetCurrency): RulesetForm => ({
  key: str(entry["id"]),
  name: str(entry["name"]),
  enabled: entry["enabled"] !== false,
  maxResults: numeric(entry["maxResults"]),
  rules: sortRules(objects(entry["rules"]).map((rule) => ruleRow(rule, storeCurrency))),
});

const COPY_SUFFIX = " (copy)";

/** A disabled copy under a free ID. */
export function duplicateRuleset(entry: Json, takenIds: readonly string[]): Json {
  const name = str(entry["name"])
    .slice(0, 120 - COPY_SUFFIX.length)
    // Never keep half of an emoji.
    .replace(/[\uD800-\uDBFF]$/, "");
  return {
    ...structuredClone(entry),
    id: uniqueKey(str(entry["id"]).slice(0, 123) + "-copy", takenIds),
    name: name + COPY_SUFFIX,
    enabled: false,
  };
}

/** Settings of a saved ruleset that the form keeps but does not let anyone edit. */
export function rulesetAdvancedSettings(entry: Json): readonly string[] {
  return [
    ...(entry["fallbackAction"] === undefined ? [] : ["fallback offer"]),
    ...objects(entry["rules"]).flatMap((rule) => {
      const { action, conditions } = ruleRow(rule, null);
      return [
        ...(conditions.some(({ type }) => type === "advanced") ? ["advanced conditions"] : []),
        ...(action.type === "advanced" ? ["advanced action"] : []),
        ...(hasLockedVariants(action.rawAction) ? ["variant IDs with commas or spaces"] : []),
        ...hiddenSettings(rule["action"] as Json),
      ].map((label) => `${label} for rule ${str(rule["id"])}`);
    }),
  ];
}
