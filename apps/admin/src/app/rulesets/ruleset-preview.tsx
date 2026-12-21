"use client";
import {
  traceRuleset,
  type ActionTrace,
  type RulesetTraceResult,
} from "@archwayai/convert-rules-engine/trace";
import type {
  Condition,
  EvaluationContext,
  Rule,
  RuleAction,
  Ruleset,
} from "@archwayai/convert-rules-engine/types";
import { Badge } from "@archwayai/ui/ui";
import { useState } from "react";
import { Choice, Text, Toggle } from "../config/form-fields";
import { splitList, type Json } from "../config/promo-builder";
import { pinnedCurrency, type RulesetCurrency } from "../config/ruleset-currency";
import { inRange, readAmounts, useCartMoney } from "./cart-money";
import { readRuleset } from "./describe";
import { statusBadges, statusNotes } from "./offer-tracer";
import { cartCurrencyCode, collectCatalogItems, mugItem, type CatalogPreviewItem } from "./preview";
import { CUSTOM, RuleSentence, VARIANT_ID_RE, VariantIds } from "./sandbox";

const OTHER = "other";
const countries = [
  ["US", "United States"],
  ["CA", "Canada"],
  ["GB", "United Kingdom"],
  ["AU", "Australia"],
  ["DE", "Germany"],
  [OTHER, "Other"],
] as const;

const blankCart = {
  choice: mugItem.variantId,
  customId: "",
  productId: "",
  quantity: "2",
  country: "US" as (typeof countries)[number][0],
  otherCountry: "",
  otherItems: "0",
  tags: "",
  collections: "",
  customerTags: "",
  isSubscriber: false,
  orderCount: "0",
};
type CartForm = typeof blankCart;

/** The cart the form describes, or what to fix first. */
function readCart(
  form: CartForm,
  items: readonly CatalogPreviewItem[],
  nowIso: string,
  price: string,
  currency: RulesetCurrency,
): EvaluationContext | string {
  const { choice, customId } = form;
  const item =
    choice === CUSTOM
      ? { variantId: customId.trim(), productId: customId.trim() }
      : [mugItem, ...items].find(({ variantId }) => variantId === choice);
  if (!item || !VARIANT_ID_RE.test(item.variantId)) return "Enter a variant ID without spaces.";
  const productId = form.productId.trim() || item.productId;
  if (!VARIANT_ID_RE.test(productId)) return "Enter a product ID without spaces.";
  const amounts = readAmounts(price, form.quantity, currency);
  if (typeof amounts === "string") return amounts;
  const { quantity, unitPriceCents, subtotalCents } = amounts;
  const countryCode =
    form.country === OTHER ? form.otherCountry.trim().toUpperCase() : form.country;
  if (!/^[A-Z]{2}$/.test(countryCode)) return "Enter a 2-letter country code.";
  const otherItems = inRange(form.otherItems, 0, 50);
  if (otherItems === undefined) return "Enter other items as a whole number from 0 to 50.";
  const orderCount = inRange(form.orderCount, 0, 1_000_000);
  if (orderCount === undefined) return "Enter past orders as a whole number of 0 or more.";
  return {
    nowIso,
    countryCode,
    customer: {
      tags: splitList(form.customerTags),
      isSubscriber: form.isSubscriber,
      orderCount,
    },
    cart: {
      currencyCode: cartCurrencyCode(currency),
      subtotalCents,
      lines: [
        {
          lineId: "simulator",
          productId,
          variantId: item.variantId,
          quantity,
          unitPriceCents,
          tags: splitList(form.tags),
          collectionIds: splitList(form.collections),
        },
        // Free items that only count toward the size of the cart.
        ...Array.from({ length: otherItems }, (_, index) => ({
          lineId: `other-${index}`,
          productId: `simulator-other-${index}`,
          variantId: `simulator-other-${index}`,
          quantity: 1,
          unitPriceCents: 0,
        })),
      ],
    },
  };
}

/** Condition types that read something the simulated cart has no field for. */
const untested: Partial<Record<Condition["type"], string>> = {
  cart_attribute: "cart attributes",
  cart_contains_sku: "SKUs",
  customer_total_spent: "customer spend",
  discount_code: "discount codes",
  inventory_level: "inventory",
  line_attribute: "line attributes",
  product_metafield: "product metafields",
  utm_param: "campaign links",
};
const untestedInputs = (
  conditions: readonly Condition[],
  currency: RulesetCurrency,
): readonly string[] =>
  conditions.flatMap((condition) => {
    if (condition.type === "group") return untestedInputs(condition.conditions, currency);
    if (condition.type === "currency_code") return currency === null ? "currency" : [];
    return untested[condition.type] ?? [];
  });

/** Actions that pick products from store data the simulator does not have. */
const storeData: Partial<Record<RuleAction["type"], string>> = {
  collection_filter: "your live catalog",
  copurchase: "your order history",
  metafield_references: "product metafields in your live catalog",
};

function Offers({ trace }: { trace: RulesetTraceResult }) {
  return [...Map.groupBy(trace.candidates, ({ sourceRuleId }) => sourceRuleId)].map(
    ([ruleId, offers]) => (
      <span key={ruleId} className="simulator-offer">
        <VariantIds ids={offers.map(({ variantId }) => variantId)} />{" "}
        {trace.usedFallback ? (
          "from the fallback offer"
        ) : (
          <>
            via <code>{ruleId}</code>
          </>
        )}
      </span>
    ),
  );
}

/** What came of a fallback offer that added nothing, after `lead` says why it was tried. */
function FallbackNote({
  lead,
  fallback: { actionType, dropped },
}: {
  lead: "No rule matched" | "If the rules find nothing" | null;
  fallback: ActionTrace;
}) {
  const unmatched = lead === "No rule matched";
  const start = lead === null ? "The" : unmatched ? `${lead}. The` : `${lead}, the`;
  if (actionType === "no_products") return `${start} fallback shows no products.`;
  if (storeData[actionType])
    return `${start} fallback offer needs your live store catalog to pick items.`;
  const inCart = dropped.flatMap(({ reason, variantId }) =>
    reason === "already_in_cart" && variantId !== undefined ? variantId : [],
  );
  return (
    <>
      {unmatched ? `${lead}, and the` : start} fallback offer was skipped because none of its items
      were eligible for this cart.
      {inCart.length > 0 && (
        <>
          {" "}
          Already in the cart: <VariantIds ids={inCart} />.
        </>
      )}
    </>
  );
}

/** What shoppers with this cart would get, including offers that only the live store can fill in. */
function Outcome({ ruleset, trace }: { ruleset: Ruleset; trace: RulesetTraceResult }) {
  const matched = trace.matchedRuleIds.map((id) => ruleset.rules.find((rule) => rule.id === id)!);
  if (trace.suppressedByRuleId !== undefined)
    return (
      <>
        Rule <code>{trace.suppressedByRuleId}</code> matched and turns off recommendations for this
        cart.
      </>
    );
  const fromStore = matched.filter(({ action }) => storeData[action.type]);
  const { fallback, usedFallback } = trace;
  const unused = usedFallback ? undefined : fallback;
  return (
    <>
      {fromStore.map(({ id, action }) => (
        <span key={id} className="simulator-offer">
          Rule <code>{id}</code> matched. It picks products from {storeData[action.type]}, so they
          are not listed here.
        </span>
      ))}
      {!matched.length && (
        <span className="simulator-offer">
          {unused ? (
            <FallbackNote lead="No rule matched" fallback={unused} />
          ) : (
            "No rule matched this simulated cart."
          )}
        </span>
      )}
      {matched.length > 0 &&
        !fromStore.length &&
        (!trace.candidates.length || trace.usedFallback) && (
          <span className="simulator-offer">
            Rule <code>{matched[0]!.id}</code> matched, but it has nothing new to offer this cart.
          </span>
        )}
      {fromStore.length > 0 && trace.usedFallback ? (
        <span className="simulator-offer">
          If they find nothing, shoppers see: <Offers trace={trace} />
        </span>
      ) : (
        <Offers trace={trace} />
      )}
      {matched.length > 0 && unused && (
        <span className="simulator-offer">
          <FallbackNote
            lead={fromStore.length > 0 ? "If the rules find nothing" : null}
            fallback={unused}
          />
        </span>
      )}
    </>
  );
}

function RuleTraces({
  ruleset,
  trace,
  currency,
}: {
  ruleset: Ruleset;
  trace: RulesetTraceResult;
  currency: RulesetCurrency;
}) {
  const rules = new Map<string, Rule>(ruleset.rules.map((rule) => [rule.id, rule]));
  if (!trace.rules.length) return <p className="muted">This ruleset has no rules yet.</p>;
  return (
    <ol className="trace-conditions">
      {trace.rules.map(({ ruleId, status }, index) => {
        const rule = rules.get(ruleId)!;
        const [tone, text] = statusBadges[status];
        return (
          <li key={ruleId} className="entry">
            <div className="between">
              <h4>
                Rule {index + 1}
                {rule.name && `: ${rule.name}`}
              </h4>
              <Badge tone={tone}>{text}</Badge>
            </div>
            <RuleSentence rule={rule} currency={currency} />
            {statusNotes[status] && <p className="muted">{statusNotes[status]}</p>}
          </li>
        );
      })}
    </ol>
  );
}

/** Runs the draft ruleset on a simulated cart with the same engine that serves shoppers. */
export function RulesetPreview({
  entry,
  profile,
  currency: storeCurrency,
  unfinishedRules = 0,
}: {
  entry: Json;
  profile: Json;
  /** What amounts are in, unless a rule is limited to its own currency. */
  currency: RulesetCurrency;
  /** Rules that cannot be tested until their settings are complete. */
  unfinishedRules?: number;
}) {
  const [form, setForm] = useState<CartForm>(blankCart);
  const [nowIso] = useState(() => new Date().toISOString());
  const set =
    <K extends keyof CartForm>(name: K) =>
    (value: CartForm[K]) =>
      setForm((current) => ({ ...current, [name]: value }));

  const items = collectCatalogItems([
    profile["rulesets"],
    profile["blocks"],
    profile["landingPages"],
  ]).filter(({ variantId }) => variantId !== CUSTOM);
  const ruleset = readRuleset(entry);
  const { currency, selector, price, priceLabel, setPrice, show } = useCartMoney(
    storeCurrency,
    ruleset?.rules.map(pinnedCurrency) ?? [],
  );
  const cart = readCart(form, items, nowIso, price, currency);
  // A disabled ruleset still runs here, so its rules can be checked before shoppers see them.
  const trace =
    ruleset && typeof cart !== "string" ? traceRuleset({ ...ruleset, enabled: true }, cart) : null;
  const missing = [
    ...new Set(ruleset?.rules.flatMap((rule) => untestedInputs(rule.conditions, currency))),
  ];
  return (
    <div className="promo-preview">
      <section className="panel" aria-labelledby="simulator-title">
        <h2 id="simulator-title">Live rule simulator</h2>
        <p className="muted">
          Tests this draft as you edit. Prices and tags here are for testing only.
        </p>
        <div className="row">
          <Choice<string>
            label="Cart item"
            value={form.choice}
            options={[
              [mugItem.variantId, mugItem.label],
              ...items.map(({ variantId, label }) => [variantId, label] as const),
              [CUSTOM, "Custom variant ID"],
            ]}
            onChange={set("choice")}
          />
          {form.choice === CUSTOM && (
            <Text label="Custom variant ID" value={form.customId} onChange={set("customId")} />
          )}
          {selector}
          <Text label={priceLabel} type="number" value={price} onChange={setPrice} />
          <Text label="Quantity" type="number" value={form.quantity} onChange={set("quantity")} />
          <Choice
            label="Country"
            value={form.country}
            options={countries}
            onChange={set("country")}
          />
          {form.country === OTHER && (
            <Text
              label="Other country"
              placeholder="2-letter code"
              value={form.otherCountry}
              onChange={set("otherCountry")}
            />
          )}
        </div>
        <details>
          <summary>More cart and customer inputs</summary>
          <div className="row">
            <Text
              label="Cart tags"
              placeholder="Separate with commas"
              value={form.tags}
              onChange={set("tags")}
            />
            <Text
              label="Cart collection IDs"
              placeholder="Separate with commas"
              value={form.collections}
              onChange={set("collections")}
            />
            <Text
              label="Cart product ID"
              placeholder="Same as the cart item"
              value={form.productId}
              onChange={set("productId")}
            />
            <Text
              label="Other items in the cart"
              type="number"
              value={form.otherItems}
              onChange={set("otherItems")}
            />
            <Text
              label="Shopper tags"
              placeholder="Separate with commas"
              value={form.customerTags}
              onChange={set("customerTags")}
            />
            <Text
              label="Prior orders"
              type="number"
              value={form.orderCount}
              onChange={set("orderCount")}
            />
            <Toggle
              label="Shopper is a subscriber"
              checked={form.isSubscriber}
              onChange={set("isSubscriber")}
            />
          </div>
        </details>
        <p>{typeof cart === "string" ? cart : `Subtotal ${show(cart.cart.subtotalCents)}`}</p>
        {ruleset?.enabled === false && (
          <p className="preview-suppressed">
            <Badge>Disabled</Badge> Shoppers will not receive offers from this ruleset until you
            enable it.
          </p>
        )}
        {unfinishedRules > 0 && (
          <p className="muted">
            {unfinishedRules === 1 ? "1 rule is" : `${unfinishedRules} rules are`} not finished and
            left out of this test.
          </p>
        )}
        <h3>Result</h3>
        <p aria-live="polite">
          {trace && ruleset ? (
            <Outcome ruleset={ruleset} trace={trace} />
          ) : ruleset ? (
            "Check the simulated cart above."
          ) : (
            "Finish the ruleset settings to test them."
          )}
        </p>
        {trace && ruleset && (
          <>
            <h3>Rule by rule</h3>
            {missing.length > 0 && (
              <p className="muted">
                The simulated cart has no {missing.join(", ")}, so conditions about them see none.
              </p>
            )}
            <RuleTraces ruleset={ruleset} trace={trace} currency={storeCurrency} />
          </>
        )}
      </section>
    </div>
  );
}
