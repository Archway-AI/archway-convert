"use client";

import { useState, useSyncExternalStore, type ReactNode } from "react";
import { Badge } from "@archwayai/ui/ui";
import type { Rule, Ruleset } from "@archwayai/convert-rules-engine/types";
import type { Block, Placement } from "../blocks/describe";
import {
  amountText,
  pinnedCurrency,
  ruleCurrency,
  type RulesetCurrency,
} from "../config/ruleset-currency";
import { WorkspaceLink, subscribeLocation } from "../workspace";
import { readAmounts, useCartMoney } from "./cart-money";
import { describeCondition } from "./describe";
import { OfferTracer } from "./offer-tracer";
import { mugItem, mugPriceCents, previewCart, type CatalogPreviewItem } from "./preview";
import { formatVariantId, shortenIds } from "../../ids";

export const CUSTOM = "custom";
export const VARIANT_ID_RE = /^\S{1,256}$/;

function selectItem(
  choice: string,
  customId: string,
  catalogItems: readonly CatalogPreviewItem[],
): CatalogPreviewItem | undefined {
  if (choice === mugItem.variantId) return mugItem;
  if (choice === CUSTOM) {
    return VARIANT_ID_RE.test(customId)
      ? { variantId: customId, productId: customId, label: "Variant " + shortenIds(customId) }
      : undefined;
  }
  return catalogItems.find((candidate) => candidate.variantId === choice);
}

export const VariantIds = ({ ids }: { ids: readonly string[] }) => (
  <code title={ids.join(", ")}>{ids.map(formatVariantId).join(", ")}</code>
);

const actionLabels: Record<Exclude<Rule["action"]["type"], "static_variants">, string> = {
  collection_filter: "collection offers",
  copurchase: "co-purchase recommendations",
  metafield_references: "product picks",
  variant_upgrade: "variant upgrades",
  no_products: "no products",
};

export function RuleSentence({
  rule,
  currency: storeCurrency,
}: {
  rule: Rule;
  /** What amounts are in, unless the rule is limited to its own currency. */
  currency: RulesetCurrency;
}) {
  const { action, conditions, match } = rule;
  const currency = ruleCurrency(rule, storeCurrency);
  const when = conditions
    .map((condition) => describeCondition(condition, currency))
    .join(match === "all" ? " and " : " or ");
  return (
    <p>
      {when ? (
        <>
          When <span title={when}>{shortenIds(when)}</span>, recommend{" "}
        </>
      ) : (
        "Always recommend "
      )}
      {action.type === "static_variants" ? (
        <VariantIds ids={action.variantIds} />
      ) : (
        actionLabels[action.type]
      )}
    </p>
  );
}

function offerMessage(
  enabled: boolean,
  valid: boolean,
  offer: { variantId: string; sourceRuleId: string } | undefined,
) {
  if (!enabled) return "Enable the ruleset to show offers.";
  if (!valid) return "Check the simulated cart above.";
  if (!offer)
    return "No match for this simulated cart. Try a different item, quantity, price, or country.";
  return (
    <>
      <VariantIds ids={[offer.variantId]} /> via <code>{offer.sourceRuleId}</code>
    </>
  );
}

const usageKinds = [
  ["/blocks", "placement", "placements"],
  ["/landing-pages", "landing page", "landing pages"],
] as const;

function Usage({ placements }: { placements: readonly Placement[] }) {
  if (!placements.length) return <p className="muted">Not used in any placement</p>;
  return usageKinds.map(([href, one, many]) => {
    const used = placements.filter((placement) => placement.href === href);
    if (!used.length) return null;
    return (
      <p key={href} className="muted">
        <WorkspaceLink href={href}>
          Used in {used.length} {used.length === 1 ? one : many}
        </WorkspaceLink>
        : {used.map(({ label }) => label).join(", ")}
      </p>
    );
  });
}

const pinsOf = (rulesets: readonly Ruleset[]) =>
  rulesets.flatMap(({ rules }) => rules.map(pinnedCurrency));

export default function Sandbox({
  rulesets,
  catalogItems: candidates = [],
  usedBy = {},
  blocks = [],
  tenantId,
  configDigest,
  isPreview = true,
  stagedIds,
  renderActions,
  liveRulesets = rulesets,
  liveBlocks = blocks,
  hasDrafts = false,
  currency = "USD",
  liveCurrency = currency,
}: {
  rulesets: readonly Ruleset[];
  catalogItems?: readonly CatalogPreviewItem[];
  /** Maps a ruleset ID to its blocks and landing pages. */
  usedBy?: Readonly<Record<string, readonly Placement[]>>;
  /** The placements a live check can include. */
  blocks?: readonly Block[];
  /** Pins live checks to the store this page loaded. Absent in preview. */
  tenantId?: string | undefined;
  /** The published configuration these rulesets came from. Absent in preview. */
  configDigest?: string | undefined;
  isPreview?: boolean;
  /** The rulesets with draft changes. */
  stagedIds?: ReadonlySet<string>;
  /** Controls for one ruleset. */
  renderActions?: (ruleset: Ruleset) => ReactNode;
  /** The published rulesets and blocks, which are all a live check can see. */
  liveRulesets?: readonly Ruleset[];
  liveBlocks?: readonly Block[];
  hasDrafts?: boolean;
  /** What amounts in `rulesets` are in, unless a rule is limited to its own currency. */
  currency?: RulesetCurrency;
  /** The same for `liveRulesets`, which is also the currency a simulated cart starts in. */
  liveCurrency?: RulesetCurrency;
}) {
  // Client-side navigation uses pushState, which never updates the CSS :target element.
  const hash = useSyncExternalStore(
    subscribeLocation,
    () => window.location.hash,
    () => "",
  );
  const catalogItems = candidates.filter(
    ({ variantId }) => variantId !== mugItem.variantId && variantId !== CUSTOM,
  );
  const [input, setInput] = useState("2");
  const [country, setCountry] = useState("US");
  const [choice, setChoice] = useState(
    (!isPreview && catalogItems[0]?.variantId) || mugItem.variantId,
  );
  const [customId, setCustomId] = useState("");
  const [productOverride, setProductOverride] = useState("");
  // A draft rule can offer its currency, but never choose the one a live check runs in.
  const money = useCartMoney(
    liveCurrency,
    pinsOf(rulesets),
    pinsOf(isPreview ? rulesets : liveRulesets),
  );
  const isMug = choice === mugItem.variantId;
  const custom = choice === CUSTOM;
  const trimmedProduct = productOverride.trim();
  const productValid = isMug || trimmedProduct === "" || VARIANT_ID_RE.test(trimmedProduct);
  const selected = selectItem(choice, customId, catalogItems);
  const item: CatalogPreviewItem | undefined =
    selected && !isMug && trimmedProduct !== "" && productValid
      ? { ...selected, productId: trimmedProduct }
      : selected;
  const price = isMug ? amountText(mugPriceCents, money.currency) : money.price;
  const amounts = readAmounts(price, input, money.currency);
  const cart =
    typeof amounts === "string"
      ? amounts
      : !productValid
        ? "Enter a product ID without spaces."
        : item
          ? { ...amounts, item }
          : "Enter a variant ID without spaces.";
  const valid = typeof cart !== "string";
  return (
    <>
      <section className="panel">
        <h2>Simulated cart</h2>
        <p className="muted">
          Test which offer your rules pick for a sample cart. Prices here are for testing only.
        </p>
        <div className="row">
          <label>
            Cart item
            <select value={choice} onChange={(event) => setChoice(event.target.value)}>
              <option value={mugItem.variantId}>
                {mugItem.label} ({money.show(mugPriceCents)})
              </option>
              {catalogItems.map((candidate) => (
                <option
                  key={candidate.variantId}
                  value={candidate.variantId}
                  title={candidate.variantId}
                >
                  {candidate.label}
                </option>
              ))}
              <option value={CUSTOM}>Custom variant ID</option>
            </select>
          </label>
          {custom && (
            <label>
              Custom variant ID
              <input
                required
                spellCheck={false}
                value={customId}
                onChange={(event) => setCustomId(event.target.value)}
              />
            </label>
          )}
          {!isMug && (
            <>
              <label>
                Product ID (optional)
                <input
                  spellCheck={false}
                  placeholder={selected?.productId ?? "Same as variant ID"}
                  value={productOverride}
                  onChange={(event) => setProductOverride(event.target.value)}
                />
              </label>
              <label>
                {money.priceLabel}
                <input
                  type="number"
                  min="0"
                  step="any"
                  required
                  value={price}
                  onChange={(event) => money.setPrice(event.target.value)}
                />
              </label>
            </>
          )}
          {money.selector}
          <label>
            Quantity
            <input
              type="number"
              min="1"
              max="99"
              required
              value={input}
              onChange={(event) => setInput(event.target.value)}
            />
          </label>
          <label>
            Country
            <select value={country} onChange={(event) => setCountry(event.target.value)}>
              <option value="US">United States</option>
              <option value="CA">Canada</option>
            </select>
          </label>
        </div>
        <p>{valid ? `Subtotal ${money.show(cart.subtotalCents)}` : cart}</p>
        {!isPreview && money.currency === null && (
          <p className="muted">Choose a cart currency to run a live check.</p>
        )}
      </section>
      {!isPreview && liveRulesets.length > 0 && hasDrafts && (
        <p className="muted">Live checks test the published store settings.</p>
      )}
      {!isPreview && liveRulesets.length > 0 && (
        <OfferTracer
          rulesets={liveRulesets}
          blocks={liveBlocks}
          tenantId={tenantId}
          configDigest={configDigest}
          currency={liveCurrency}
          cart={
            valid && money.currency !== null
              ? {
                  countryCode: country,
                  cart: {
                    currencyCode: money.currency,
                    subtotalCents: cart.subtotalCents,
                    lines: [
                      {
                        productId: cart.item.productId,
                        variantId: cart.item.variantId,
                        quantity: cart.quantity,
                        unitPriceCents: cart.unitPriceCents,
                      },
                    ],
                  },
                }
              : null
          }
        />
      )}
      <div className="columns">
        {rulesets.length === 0 && <p className="muted">No rulesets for this workspace.</p>}
        {rulesets.map((ruleset) => {
          const offer = valid
            ? previewCart(
                ruleset,
                cart.quantity,
                country,
                cart.item,
                cart.unitPriceCents,
                money.currency,
              ).candidates[0]
            : undefined;
          return (
            <section
              key={ruleset.id}
              id={"ruleset-" + ruleset.id}
              className="panel"
              data-target={
                hash === "#ruleset-" + encodeURIComponent(ruleset.id) ? "true" : undefined
              }
            >
              <div className="row">
                <h2>{ruleset.name}</h2>
                <Badge tone={ruleset.enabled ? "ok" : "neutral"}>
                  {ruleset.enabled ? "Enabled" : "Disabled"}
                </Badge>
                {stagedIds?.has(ruleset.id) && <Badge tone="warn">Draft changes</Badge>}
              </div>
              <Usage placements={Object.hasOwn(usedBy, ruleset.id) ? usedBy[ruleset.id]! : []} />
              {ruleset.rules
                .toSorted((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
                .map((rule) => (
                  <div key={rule.id}>
                    <p className="muted">Priority {rule.priority ?? 0}</p>
                    <RuleSentence rule={rule} currency={currency} />
                  </div>
                ))}
              <h3>Offer preview</h3>
              <p aria-live="polite">{offerMessage(ruleset.enabled, valid, offer)}</p>
              {renderActions?.(ruleset)}
              <details className="technical">
                <summary>Technical details</summary>
                <p className="slot">
                  <span>ID</span> <code>{ruleset.id}</code>
                </p>
                {ruleset.rules.map(({ id }) => (
                  <p key={id} className="slot">
                    <span>Rule</span> <code>{id}</code>
                  </p>
                ))}
              </details>
            </section>
          );
        })}
      </div>
    </>
  );
}
