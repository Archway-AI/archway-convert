"use client";
import { ReorderHandle } from "../reorder-handle";
import type { Condition } from "@archwayai/convert-rules-engine/types";
import { useState } from "react";
import { TriangleAlert, X } from "lucide-react";
import { Card, Button, Disclosure } from "@archwayai/ui/ui";
import { shortenIds } from "../../ids";
import { Choice, Text, Toggle } from "../config/form-fields";
import { ProductField } from "../config/product-field";
import { list, str, uniqueKey, type Json } from "../config/promo-builder";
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
  ruleProblems,
  rulesetAdvancedSettings,
  rulesetFormFromEntry,
  sortRules,
  withConditionType,
  type ActionForm,
  type ConditionRow,
  type RuleRow,
  type RulesetForm,
} from "../config/ruleset-builder";
import {
  amountHint,
  parseAmount,
  resolveRulesetCurrency,
  type RulesetCurrency,
} from "../config/ruleset-currency";
import { applyStagedDraft, rulesetsOf } from "../draft-store";
import { EntryEditor, type EntryKind, type FieldsProps, type Workspace } from "../entry-editor";
import { describeCondition, rulesetEditHref } from "./describe";
import { RulesetPreview } from "./ruleset-preview";

/** Amounts are edited in `currency`, unless a rule is limited to its own. */
const rulesetKind = (currency: RulesetCurrency): EntryKind<RulesetForm> => ({
  domain: "rulesets",
  noun: "rule set",
  idLabel: "ID",
  listLabel: "Offer rules",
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

function Subtotal({
  row,
  currency,
  change,
}: {
  row: ConditionRow;
  currency: RulesetCurrency;
  change: Change<ConditionRow>;
}) {
  const [selection, setBounds] = useState(row.maxAmount ? (row.minAmount ? "both" : "max") : "min");
  const bounds =
    row.maxAmount && row.minAmount
      ? "both"
      : selection === "both"
        ? "both"
        : row.maxAmount
          ? "max"
          : row.minAmount
            ? "min"
            : selection;
  const unit = currency ?? "minor units";
  return (
    <>
      <Choice
        label="Subtotal range"
        value={bounds}
        options={[
          ["min", "At least"],
          ["max", "At most"],
          ["both", "Between"],
        ]}
        onChange={(next) => {
          setBounds(next);
          if (next === "min") change({ minAmount: row.minAmount || row.maxAmount, maxAmount: "" });
          if (next === "max") change({ maxAmount: row.maxAmount || row.minAmount, minAmount: "" });
        }}
      />
      {bounds !== "max" && (
        <Text
          label={`Minimum subtotal (${unit})`}
          error={
            row.minAmount.trim() && parseAmount(row.minAmount, currency) === undefined
              ? "Enter each subtotal as " + amountHint(currency) + "."
              : undefined
          }
          currency={currency ?? undefined}
          placeholder={unit}
          value={row.minAmount}
          onChange={(minAmount) => change({ minAmount })}
        />
      )}
      {bounds !== "min" && (
        <Text
          label={`Maximum subtotal (${unit})`}
          error={
            row.maxAmount.trim() && parseAmount(row.maxAmount, currency) === undefined
              ? "Enter each subtotal as " + amountHint(currency) + "."
              : undefined
          }
          currency={currency ?? undefined}
          placeholder={unit}
          value={row.maxAmount}
          onChange={(maxAmount) => change({ maxAmount })}
        />
      )}
      {currency === null && (
        <p className="muted subtotal-hint">
          Enter whole minor units (for example, 5000 for $50.00 or ¥5,000).
        </p>
      )}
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
          error={
            (type !== "cart_contains_variant" && type !== "cart_contains_product") ||
            row.values.split(",").some((id) => id.trim())
              ? undefined
              : type === "cart_contains_product"
                ? "Choose at least one product."
                : "Choose at least one variant."
          }
          placeholder={
            type === "cart_contains_product" ? "Choose products" : "Separate with commas"
          }
          value={row.values}
          onChange={(values) => change({ values })}
        />
      </>
    );
  }
  switch (type) {
    case "cart_subtotal":
      return <Subtotal row={row} currency={currency} change={change} />;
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
      const text = row.raw
        ? describeCondition(row.raw as unknown as Condition, currency, false)
        : "";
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
  match,
  rows,
  rule,
  currency,
  onChange,
}: {
  match: RuleRow["match"];
  rows: readonly ConditionRow[];
  currency: RulesetCurrency;
  /** The position of the rule, for naming its controls. */
  rule: number;
  onChange: (rows: readonly ConditionRow[]) => void;
}) {
  return (
    <fieldset className="rule-part">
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
          <span className="muted">{index === 0 ? "If" : match === "all" ? "and" : "or"}</span>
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
            variant="ghost"
            size="sm"
            aria-label={`Remove condition ${index + 1} of rule ${rule}`}
            onClick={() => onChange(rows.toSpliced(index, 1))}
          >
            <X size={14} />
          </Button>
        </div>
      ))}
      <Button
        variant="ghost"
        size="sm"
        aria-label={`+ Add condition to rule ${rule}`}
        onClick={() => onChange([...rows, newCondition])}
      >
        Add condition
      </Button>
    </fieldset>
  );
}

type ActionProps = { action: ActionForm; change: Change<ActionForm>; profile: Json };
function ActionSettings({ action, change, profile }: ActionProps) {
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
            <ProductField
              profile={profile}
              recommended
              value={action.variantIds}
              onChange={(variantIds) => change({ variantIds })}
            />
          )}
        </>
      )}
      {type === "collection_filter" && (
        <Text
          label="Collection ID"
          error={action.collectionId.trim() ? undefined : "Enter a collection ID."}
          placeholder="Collection ID"
          value={action.collectionId}
          onChange={(collectionId) => change({ collectionId })}
        />
      )}
      {type === "copurchase" && (
        <>
          <Choice
            label="Based on"
            value={action.source}
            options={copurchaseSources}
            onChange={(source) => change({ source })}
          />
        </>
      )}
    </>
  );
}

function ActionOptions({ action, change }: { action: ActionForm; change: Change<ActionForm> }) {
  const limit = (
    <Text
      label="Maximum products (optional)"
      type="number"
      value={action.limit}
      onChange={(value) => change({ limit: value })}
    />
  );
  if (action.type === "collection_filter")
    return (
      <>
        {" "}
        <Choice
          label="Sort by"
          value={action.sortBy}
          options={collectionSorts}
          onChange={(sortBy) => change({ sortBy })}
        />
        {limit}
      </>
    );
  return action.type === "copurchase" ? limit : null;
}
function RuleAction({ action, change, profile }: ActionProps) {
  const { type, rawAction } = action;
  const savedAdvanced =
    rawAction !== undefined && !actionTypes.some(([known]) => known === rawAction["type"]);
  const dropped = rawAction && rawAction["type"] !== type && type !== "advanced";
  const lost = dropped ? hiddenSettings(rawAction) : [];
  return (
    <div className="rule-condition rule-show">
      <span className="muted">Show</span>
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
      <ActionSettings profile={profile} action={action} change={change} />
    </div>
  );
}

function RuleCard({
  profile,
  invalidOptions,
  row,
  position,
  count,
  change,
  onSort,
  onMove,
  onReorder,
  onRemove,
}: {
  profile: Json;
  invalidOptions: boolean;
  row: RuleRow;
  position: number;
  count: number;
  change: Change<RuleRow>;
  onSort: () => void;
  onReorder: (from: number, to: number) => void;
  onMove: (direction: "up" | "down") => void;
  onRemove: () => void;
}) {
  const [expanded, setOptionsOpen] = useState(false);
  const optionsOpen = expanded || invalidOptions;
  return (
    <Card role="group" aria-label={`Rule ${position}`} className="edit-card rule-card">
      <div className="card-heading rule-heading">
        <ReorderHandle item="rule" index={position - 1} count={count} onMove={onReorder} />
        <strong>{position}.</strong>
        <Text
          label="Rule name (optional)"
          placeholder="New rule"
          value={row.name}
          onChange={(name) => change({ name })}
        />
        <Toggle
          label="Stops after a match"
          checked={row.stopOnMatch}
          onChange={(stopOnMatch) => change({ stopOnMatch })}
        />

        <Button
          variant="ghost"
          aria-label={`Rule ${position} options`}
          disabled={invalidOptions}
          aria-expanded={optionsOpen}
          onClick={() => setOptionsOpen(!optionsOpen)}
        >
          •••
        </Button>
      </div>
      <Conditions
        match={row.match}
        rows={row.conditions}
        rule={position}
        currency={row.currency}
        onChange={(conditions) => change({ conditions })}
      />
      <RuleAction
        profile={profile}
        action={row.action}
        change={(values) => change({ action: { ...row.action, ...values } })}
      />

      {row.action.type === "copurchase" && (
        <Disclosure className="technical share-options" summary="For developers" open openOnError>
          <Text
            label="Minimum share of orders with both products (%)"
            type="number"
            placeholder="0 to 100"
            value={row.action.minSupport}
            onChange={(minSupport) => change({ action: { ...row.action, minSupport } })}
          />
          <Text
            label="Minimum share of orders with this item that also bought the suggestion (%)"
            type="number"
            placeholder="0 to 100"
            value={row.action.minConfidence}
            onChange={(minConfidence) => change({ action: { ...row.action, minConfidence } })}
          />
        </Disclosure>
      )}
      <div className="rule-options" hidden={!optionsOpen}>
        <Disclosure summary="For developers" open={optionsOpen || undefined} openOnError>
          <ActionOptions
            action={row.action}
            change={(values) => change({ action: { ...row.action, ...values } })}
          />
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
              Remove rule
            </Button>
          </div>
          <div className="rule-settings">
            {/* Sorted once the number is complete, so the rule never jumps away while someone types. */}
            <div onBlur={onSort}>
              <Text
                label="Priority"
                type="number"
                placeholder="-1000 to 10000"
                value={row.priority}
                onChange={(priority) => change({ priority })}
              />
            </div>
            <Choice
              label="Match"
              value={row.match}
              options={[
                ["all", "All conditions"],
                ["any", "Any condition"],
              ]}
              onChange={(match) => change({ match })}
            />
            {row.action.type === "static_variants" && (
              <Text
                label="Percent off (optional)"
                placeholder="0 to 100"
                type="number"
                value={row.action.discountPercent}
                onChange={(discountPercent) =>
                  change({ action: { ...row.action, discountPercent } })
                }
              />
            )}
            {row.action.type !== "advanced" && row.action.type !== "no_products" && (
              <>
                {" "}
                <Text
                  label="Badge (optional)"
                  value={row.action.badge}
                  onChange={(badge) => change({ action: { ...row.action, badge } })}
                />
                <Toggle
                  label="Leave out products already in the cart"
                  checked={row.action.excludeInCart}
                  onChange={(excludeInCart) => change({ action: { ...row.action, excludeInCart } })}
                />
              </>
            )}
          </div>
          {row.savedId === undefined && (
            <Text
              label="Rule ID (optional)"
              placeholder="Picked from the name"
              value={row.id}
              onChange={(id) => change({ id })}
            />
          )}
        </Disclosure>
      </div>
    </Card>
  );
}

function RulesetFields({
  profile,
  current,
  base,
  form,
  set,
  currency,
}: FieldsProps<RulesetForm> & { currency: RulesetCurrency }) {
  const { rules } = form;
  const problems = ruleProblems(rules, current, base ?? null);
  const setRules = set("rules");
  return (
    <>
      <Card className="edit-card">
        <div className="row rule-title-fields">
          <Text
            label="Name"
            error={form.name.trim() ? undefined : "Enter a name."}
            value={form.name}
            onChange={set("name")}
          />
          <Text
            label="Most products to show"
            type="number"
            value={form.maxResults}
            onChange={set("maxResults")}
          />
        </div>
      </Card>
      <section className="rule-list" aria-label="Rules">
        {rules.map((row, index) => (
          <RuleCard
            profile={profile}
            invalidOptions={/priority|rule ID|maximum products|badge|percent off|discount|share of orders/i.test(
              problems[index]?.join(" ") ?? "",
            )}
            key={row.rowId}
            row={row}
            position={index + 1}
            count={rules.length}
            change={(values) => setRules(rules.with(index, changeRule(row, values, currency)))}
            onSort={() => setRules(sortRules(rules))}
            onReorder={(from, to) => {
              if (!Number.isInteger(from) || !rules[from]) return;
              let next = rules;
              const step = from < to ? 1 : -1;
              for (let i = from; i !== to; i += step)
                next = moveRule(next, i, step > 0 ? "down" : "up");
              setRules(next);
            }}
            onMove={(direction) => setRules(moveRule(rules, index, direction))}
            onRemove={() => setRules(rules.toSpliced(index, 1))}
          />
        ))}
        <Button
          variant="secondary"
          disabled={rules.length >= MAX_RULES}
          onClick={() => setRules(addRule(rules, currency))}
        >
          Add rule
        </Button>
        {problems.flat().map((message) => (
          <p key={message} role="alert" className="warning">
            <TriangleAlert size={15} aria-hidden="true" /> {message}
          </p>
        ))}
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
      renderTechnical={({ form, set, creating }) => (
        <>
          {" "}
          <Toggle
            label={form.enabled ? "On" : "Off"}
            checked={form.enabled}
            onChange={set("enabled")}
          />
          {creating && <Text label="Rule set ID" value={form.key} onChange={set("key")} />}
        </>
      )}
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
