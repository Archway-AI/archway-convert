"use client";
import type { Condition } from "@archwayai/convert-rules-engine/types";
import { Badge, Button } from "@archwayai/ui/ui";
import { shortenIds } from "../../ids";
import { Choice, Text, Toggle } from "../config/form-fields";
import { list, str, uniqueKey } from "../config/promo-builder";
import {
  actionTypes,
  addRule,
  buildRulesetEntry,
  buildRulesetPreview,
  changeRule,
  collectionSorts,
  conditionTypes,
  copurchaseSources,
  hasLockedVariants,
  hiddenSettings,
  isListCondition,
  MAX_RULES,
  moveRule,
  newCondition,
  newRuleset,
  rulesetAdvancedSettings,
  rulesetFormFromEntry,
  sortRules,
  withConditionType,
  type ActionForm,
  type ConditionRow,
  type RuleRow,
  type RulesetForm,
} from "../config/ruleset-builder";
import { resolveRulesetCurrency, type RulesetCurrency } from "../config/ruleset-currency";
import { applyStagedDraft, rulesetsOf } from "../draft-store";
import { EntryEditor, type EntryKind, type FieldsProps, type Workspace } from "../entry-editor";
import { describeCondition, rulesetEditHref } from "./describe";
import { RulesetPreview } from "./ruleset-preview";

/** Amounts are edited in `currency`, unless a rule is limited to its own. */
const rulesetKind = (currency: RulesetCurrency): EntryKind<RulesetForm> => ({
  domain: "rulesets",
  noun: "ruleset",
  idLabel: "ID",
  listLabel: "Rulesets",
  listHref: "/rulesets",
  editHref: rulesetEditHref,
  entriesOf: rulesetsOf,
  build: buildRulesetEntry,
  buildPreview: buildRulesetPreview,
  fromEntry: (entry) => rulesetFormFromEntry(entry, currency),
  advanced: rulesetAdvancedSettings,
  blank: (entries) => {
    const form = newRuleset(currency);
    const ids = entries.map((entry) => str(entry["id"]));
    return { ...form, key: uniqueKey(form.key, ids) };
  },
});

type Change<T> = (values: Partial<T>) => void;

const cartOperators = [
  ["any", "Includes any of"],
  ["all", "Includes all of"],
  ["none", "Includes none of"],
] as const;
const customerOperators = [
  ["any", "Has any of"],
  ["all", "Has all of"],
  ["none", "Has none of"],
] as const;
const countryOperators = [
  ["in", "Is one of"],
  ["not_in", "Is not one of"],
] as const;
const valueLabels = {
  cart_contains_product: "Product IDs",
  cart_contains_variant: "Variant IDs",
  cart_contains_collection: "Collection IDs",
  cart_contains_tag: "Product tags",
  customer_tag: "Customer tags",
} as const;

function Bounds({
  row,
  noun,
  change,
}: {
  row: ConditionRow;
  noun: string;
  change: Change<ConditionRow>;
}) {
  return (
    <>
      <Text
        label={`Minimum ${noun} (optional)`}
        type="number"
        value={row.min}
        onChange={(min) => change({ min })}
      />
      <Text
        label={`Maximum ${noun} (optional)`}
        type="number"
        value={row.max}
        onChange={(max) => change({ max })}
      />
    </>
  );
}

function ConditionSettings({
  row,
  currency,
  change,
}: {
  row: ConditionRow;
  currency: RulesetCurrency;
  change: Change<ConditionRow>;
}) {
  const { type } = row;
  if (isListCondition(type)) {
    const customer = type === "customer_tag";
    return (
      <>
        <Choice<string>
          label={customer ? "Customer match" : "Cart match"}
          value={row.operator}
          options={customer ? customerOperators : cartOperators}
          onChange={(operator) => change({ operator })}
        />
        <Text
          label={valueLabels[type]}
          placeholder="Separate with commas"
          value={row.values}
          onChange={(values) => change({ values })}
        />
      </>
    );
  }
  switch (type) {
    case "cart_subtotal":
      return (
        <>
          <Text
            label={`Minimum subtotal (${currency ?? "minor units"})`}
            type="number"
            value={row.minAmount}
            onChange={(minAmount) => change({ minAmount })}
          />
          <Text
            label={`Maximum subtotal (${currency ?? "minor units"})`}
            type="number"
            value={row.maxAmount}
            onChange={(maxAmount) => change({ maxAmount })}
          />
          {currency === null && (
            <p className="muted">
              Enter whole minor units (for example, 5000 for $50.00 or ¥5,000).
            </p>
          )}
        </>
      );
    case "country_code":
      return (
        <>
          <Choice<string>
            label="Country match"
            value={row.operator}
            options={countryOperators}
            onChange={(operator) => change({ operator })}
          />
          <Text
            label="Country codes"
            placeholder="US, CA"
            value={row.countries}
            onChange={(countries) => change({ countries })}
          />
        </>
      );
    case "cart_line_count":
      return (
        <>
          <Choice
            label="What to count"
            value={row.mode}
            options={[
              ["distinct_lines", "Different items"],
              ["total_quantity", "Total quantity"],
            ]}
            onChange={(mode) => change({ mode })}
          />
          <Bounds row={row} noun="count" change={change} />
        </>
      );
    case "customer_order_count":
      return <Bounds row={row} noun="past orders" change={change} />;
    case "customer_subscriber":
      return (
        <Choice
          label="Subscriber"
          value={row.isSubscriber}
          options={[
            ["true", "Is a subscriber"],
            ["false", "Is not a subscriber"],
          ]}
          onChange={(isSubscriber) => change({ isSubscriber })}
        />
      );
    case "advanced": {
      const text = row.raw ? describeCondition(row.raw as unknown as Condition, currency) : "";
      return (
        <>
          <p title={text}>{shortenIds(text)}</p>
          <p className="muted">
            Saved advanced condition. It stays unchanged. Edit it in Source JSON.
          </p>
        </>
      );
    }
  }
}

function Conditions({
  rows,
  rule,
  currency,
  onChange,
}: {
  rows: readonly ConditionRow[];
  currency: RulesetCurrency;
  /** The position of the rule, for naming its controls. */
  rule: number;
  onChange: (rows: readonly ConditionRow[]) => void;
}) {
  return (
    <fieldset className="rule-part">
      <legend>Conditions</legend>
      {rows.length === 0 && (
        <p className="muted">Without conditions, this rule matches every cart.</p>
      )}
      {rows.map((row, index) => (
        // Rows are controlled and have no permanent id.
        <div
          className="rule-condition"
          key={index}
          role="group"
          aria-label={`Condition ${index + 1} of rule ${rule}`}
        >
          {row.type !== "advanced" && (
            <Choice
              label="Condition type"
              value={row.type}
              options={conditionTypes}
              onChange={(type) => onChange(rows.with(index, withConditionType(row, type)))}
            />
          )}
          <ConditionSettings
            row={row}
            currency={currency}
            change={(values) => onChange(rows.with(index, { ...row, ...values }))}
          />
          <Button
            variant="secondary"
            aria-label={`Remove condition ${index + 1} of rule ${rule}`}
            onClick={() => onChange(rows.toSpliced(index, 1))}
          >
            Remove
          </Button>
        </div>
      ))}
      <Button
        variant="secondary"
        aria-label={`+ Add condition to rule ${rule}`}
        onClick={() => onChange([...rows, newCondition])}
      >
        + Add condition
      </Button>
    </fieldset>
  );
}

function ActionSettings({ action, change }: { action: ActionForm; change: Change<ActionForm> }) {
  const { type, rawAction } = action;
  if (type === "no_products")
    return <p className="muted">Shoppers who match this rule see no recommendations at all.</p>;
  if (type === "advanced")
    return (
      <p className="muted">
        This saved action stays unchanged. Edit it in Source JSON, or choose another type to replace
        it.
      </p>
    );
  const limit = (
    <Text
      label="Maximum products (optional)"
      type="number"
      value={action.limit}
      onChange={(value) => change({ limit: value })}
    />
  );
  return (
    <>
      {type === "static_variants" && (
        <>
          {hasLockedVariants(rawAction) ? (
            <p className="muted">
              Recommended variants:{" "}
              {list(rawAction?.["variantIds"])
                .map((id) => `"${str(id)}"`)
                .join(", ")}
              . Saved values contain commas or extra spaces. Edit this list in Source JSON to avoid
              splitting them.
            </p>
          ) : (
            <Text
              label="Recommended variant IDs"
              placeholder="Separate with commas"
              value={action.variantIds}
              onChange={(variantIds) => change({ variantIds })}
            />
          )}
          <Text
            label="Percent off (optional)"
            type="number"
            value={action.discountPercent}
            onChange={(discountPercent) => change({ discountPercent })}
          />
        </>
      )}
      {type === "collection_filter" && (
        <>
          <Text
            label="Collection ID"
            value={action.collectionId}
            onChange={(collectionId) => change({ collectionId })}
          />
          <Choice
            label="Sort by"
            value={action.sortBy}
            options={collectionSorts}
            onChange={(sortBy) => change({ sortBy })}
          />
          {limit}
        </>
      )}
      {type === "copurchase" && (
        <>
          <Choice
            label="Based on"
            value={action.source}
            options={copurchaseSources}
            onChange={(source) => change({ source })}
          />
          <Text
            label="Minimum confidence (optional)"
            type="number"
            placeholder="0 to 1"
            value={action.minConfidence}
            onChange={(minConfidence) => change({ minConfidence })}
          />
          <Text
            label="Minimum support (optional)"
            type="number"
            placeholder="0 to 1"
            value={action.minSupport}
            onChange={(minSupport) => change({ minSupport })}
          />
          {limit}
        </>
      )}
      <Text label="Badge (optional)" value={action.badge} onChange={(badge) => change({ badge })} />
      <Toggle
        label="Leave out items already in the cart"
        checked={action.excludeInCart}
        onChange={(excludeInCart) => change({ excludeInCart })}
      />
    </>
  );
}

function RuleAction({ action, change }: { action: ActionForm; change: Change<ActionForm> }) {
  const { type, rawAction } = action;
  const savedAdvanced =
    rawAction !== undefined && !actionTypes.some(([known]) => known === rawAction["type"]);
  const dropped = rawAction && rawAction["type"] !== type && type !== "advanced";
  const lost = dropped ? hiddenSettings(rawAction) : [];
  return (
    <fieldset className="rule-part">
      <legend>Recommendation</legend>
      <Choice<ActionForm["type"]>
        label="Action type"
        value={type}
        options={[
          ...actionTypes,
          ...(savedAdvanced ? [["advanced", "Saved advanced action"] as const] : []),
        ]}
        onChange={(next) => change({ type: next })}
      />
      {lost.length > 0 && (
        <p className="muted">Changing the type removes saved settings: {lost.join(", ")}.</p>
      )}
      <ActionSettings action={action} change={change} />
    </fieldset>
  );
}

function RuleCard({
  row,
  position,
  count,
  change,
  onSort,
  onMove,
  onRemove,
}: {
  row: RuleRow;
  position: number;
  count: number;
  change: Change<RuleRow>;
  onSort: () => void;
  onMove: (direction: "up" | "down") => void;
  onRemove: () => void;
}) {
  return (
    <fieldset className="rule-card">
      <legend>Rule {position}</legend>
      <div className="actions">
        <Button
          variant="secondary"
          aria-label={`Move up rule ${position}`}
          disabled={position === 1}
          onClick={() => onMove("up")}
        >
          Move up
        </Button>
        <Button
          variant="secondary"
          aria-label={`Move down rule ${position}`}
          disabled={position === count}
          onClick={() => onMove("down")}
        >
          Move down
        </Button>
        <Button variant="secondary" aria-label={`Remove rule ${position}`} onClick={onRemove}>
          Remove
        </Button>
      </div>
      {row.savedId !== undefined && (
        <p className="row">
          <span className="muted">Rule ID</span> <Badge>{row.savedId}</Badge>
        </p>
      )}
      <Text label="Rule name (optional)" value={row.name} onChange={(name) => change({ name })} />
      {row.savedId === undefined && (
        <Text
          label="Rule ID (optional)"
          placeholder="Picked from the name"
          value={row.id}
          onChange={(id) => change({ id })}
        />
      )}
      {/* Sorted once the number is complete, so the rule never jumps away while someone types. */}
      <div onBlur={onSort}>
        <Text
          label="Priority"
          type="number"
          placeholder="0"
          value={row.priority}
          onChange={(priority) => change({ priority })}
        />
      </div>
      <Choice
        label="Match"
        value={row.match}
        options={[
          ["all", "Match all conditions"],
          ["any", "Match any condition"],
        ]}
        onChange={(match) => change({ match })}
      />
      <Toggle
        label="Stop after match"
        checked={row.stopOnMatch}
        onChange={(stopOnMatch) => change({ stopOnMatch })}
      />
      <Conditions
        rows={row.conditions}
        rule={position}
        currency={row.currency}
        onChange={(conditions) => change({ conditions })}
      />
      <RuleAction
        action={row.action}
        change={(values) => change({ action: { ...row.action, ...values } })}
      />
    </fieldset>
  );
}

function RulesetFields({
  form,
  set,
  creating,
  currency,
}: FieldsProps<RulesetForm> & { currency: RulesetCurrency }) {
  const { rules } = form;
  const setRules = set("rules");
  return (
    <>
      <div className="row">
        <Toggle label="Enabled" checked={form.enabled} onChange={set("enabled")} />
        {creating && <Text label="Ruleset ID" value={form.key} onChange={set("key")} />}
        <Text label="Name" value={form.name} onChange={set("name")} />
        <Text
          label="Maximum recommendations (optional)"
          type="number"
          value={form.maxResults}
          onChange={set("maxResults")}
        />
      </div>
      <section className="rule-list" aria-label="Rules">
        <h2>Rules</h2>
        <p className="muted">Rules run from top to bottom, lowest priority number first.</p>
        {rules.map((row, index) => (
          <RuleCard
            key={row.rowId}
            row={row}
            position={index + 1}
            count={rules.length}
            change={(values) => setRules(rules.with(index, changeRule(row, values, currency)))}
            onSort={() => setRules(sortRules(rules))}
            onMove={(direction) => setRules(moveRule(rules, index, direction))}
            onRemove={() => setRules(rules.toSpliced(index, 1))}
          />
        ))}
        <Button
          variant="secondary"
          disabled={rules.length >= MAX_RULES}
          onClick={() => setRules(addRule(rules, currency))}
        >
          + Add rule
        </Button>
      </section>
    </>
  );
}

/** The focused editor for one ruleset. A missing `editKey` starts a new one. */
export function RulesetEditor(props: {
  editKey: string | undefined;
  workspace: Workspace;
  sample: boolean;
  shopDomain?: string | undefined;
}) {
  const { baseline, draft } = props.workspace;
  const currency = resolveRulesetCurrency(
    applyStagedDraft(baseline.profile, draft),
    undefined,
    props.sample,
  );
  return (
    <EntryEditor
      {...props}
      kind={rulesetKind(currency)}
      renderFields={(fields) => <RulesetFields {...fields} currency={currency} />}
      renderPreview={(entry, form, profile) => (
        <RulesetPreview
          entry={entry}
          profile={profile}
          currency={currency}
          unfinishedRules={form.rules.length - list(entry["rules"]).length}
        />
      )}
    />
  );
}
