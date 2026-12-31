"use client";

import { ChevronDown } from "lucide-react";
import { Disclosure } from "@archwayai/ui/ui";
import { usePhoneLayout } from "../workspace";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { Choice } from "../config/form-fields";
import { Badge, Input } from "@archwayai/ui/ui";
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
import { OfferTracer, RuleTable, statusBadges } from "./offer-tracer";
import { mugItem, mugPriceCents, previewCart, type CatalogPreviewItem } from "./preview";
import { shortenIds } from "../../ids";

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
      ? { variantId: customId, productId: customId, label: "Custom product variant" }
      : undefined;
  }
  return catalogItems.find((candidate) => candidate.variantId === choice);
}

export const VariantIds = ({ ids }: { ids: readonly string[] }) => (
  <span>
    {ids.length === 1
      ? ids[0] === mugItem.variantId
        ? mugItem.label
        : "a selected product (name unavailable)"
      : `${ids.length} selected products (names unavailable)`}
  </span>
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
    .map((condition) => describeCondition(condition, currency, false))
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
  rules: readonly Rule[],
) {
  if (!enabled) return "Enable the rule set to show offers.";
  if (!valid) return "Check the simulated cart above.";
  if (!offer)
    return "No match for this simulated cart. Try a different item, quantity, price, or country.";
  const index = rules.findIndex(({ id }) => id === offer.sourceRuleId);
  const source = rules[index]?.name || (index < 0 ? "the fallback offer" : `rule ${index + 1}`);
  return (
    <>
      <VariantIds ids={[offer.variantId]} /> from {source}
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
  actionSlot,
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
  actionSlot?: HTMLDivElement | null;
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
  const [detailsSlot, setDetailsSlot] = useState<HTMLDivElement | null>(null);
  const phone = usePhoneLayout();
  const [phoneAction, setPhoneAction] = useState<HTMLDivElement | null>(null);
  const [shopperSlot, setShopperSlot] = useState<HTMLDivElement | null>(null);
  const [cartSlot, setCartSlot] = useState<HTMLDivElement | null>(null);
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
    !isPreview,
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
    <div className="check-layout">
      <section className="panel check-cart">
        <h2>Cart to check</h2>
        <span className="sr-only">Prices here are for testing only.</span>
        <div ref={setCartSlot} />
        <div className="row live-cart-fields">
          <Choice
            label="Cart item"
            value={choice}
            onChange={setChoice}
            options={[
              [mugItem.variantId, mugItem.label + " (" + money.show(mugPriceCents) + ")"],
              ...catalogItems.map((product) => [product.variantId, product.label] as const),
              [CUSTOM, "Custom variant ID"],
            ]}
          />
          {custom && (
            <label>
              Custom variant ID
              <Input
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
                {money.currency ? "Unit price" : money.priceLabel}
                <Input
                  aria-label={money.priceLabel}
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
          <label>
            Quantity
            <Input
              type="number"
              min="1"
              max="99"
              required
              value={input}
              onChange={(event) => setInput(event.target.value)}
            />
          </label>
          {phone && <div className="run-check" ref={setPhoneAction} />}
          {money.selector || (
            <label>
              Currency
              <span className="fixed-currency">
                <Input readOnly value={money.currency!} />
                <ChevronDown size={14} aria-hidden="true" />
              </span>
            </label>
          )}
          <Choice
            label="Country"
            value={country}
            onChange={setCountry}
            options={[
              ["US", "United States"],
              ["CA", "Canada"],
            ]}
          />
        </div>
        <div ref={setShopperSlot} />
        <p>{valid ? `Subtotal ${money.show(cart.subtotalCents)}` : cart}</p>
        {!isPreview && liveRulesets.length > 0 && (
          <p className="muted check-note">
            Reads your live rules. Records no visit and changes nothing.
          </p>
        )}
      </section>
      {!isPreview && liveRulesets.length > 0 && hasDrafts && (
        <p className="muted">Live checks test the published store settings.</p>
      )}
      {!isPreview && liveRulesets.length > 0 && (
        <OfferTracer
          actionSlot={phone ? phoneAction : actionSlot}
          cartSlot={cartSlot}
          detailsSlot={detailsSlot}
          shopperSlot={shopperSlot}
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
      <Disclosure
        className="cart-simulation"
        summary={isPreview || hash ? "Simulated cart" : "For developers"}
        open={isPreview || !!hash || !productValid || undefined}
        openOnError
      >
        <div ref={setDetailsSlot} />
        {!isMug && (
          <label>
            Product ID (optional)
            <Input
              spellCheck={false}
              placeholder="Same as the cart item"
              value={productOverride}
              onChange={(event) => setProductOverride(event.target.value)}
            />
          </label>
        )}
        <div className="columns">
          {rulesets.length === 0 && <p className="muted">No rule sets for this workspace.</p>}
          {rulesets.map((ruleset) => {
            const trace = valid
              ? previewCart(
                  ruleset,
                  cart.quantity,
                  country,
                  cart.item,
                  cart.unitPriceCents,
                  money.currency,
                )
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
                    {ruleset.enabled ? "On" : "Off"}
                  </Badge>
                  {stagedIds?.has(ruleset.id) && <Badge tone="warn">Draft changes</Badge>}
                </div>
                <Usage placements={Object.hasOwn(usedBy, ruleset.id) ? usedBy[ruleset.id]! : []} />
                <RuleTable>
                  {ruleset.rules
                    .toSorted((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
                    .map((rule, i) => {
                      const step = trace?.rules.find((r) => r.ruleId === rule.id);
                      const [tone, result] = step
                        ? statusBadges[step.status]
                        : ["neutral" as const, "Not checked"];
                      return (
                        <tr key={rule.id}>
                          <th scope="row">
                            {rule.name ? `${i + 1}. ${rule.name}` : `Rule ${i + 1}`}
                            <p className="muted">Priority {rule.priority ?? 0}</p>
                          </th>
                          <td>
                            <RuleSentence rule={rule} currency={currency} />
                          </td>
                          <td>
                            <Badge tone={tone}>{result}</Badge>
                          </td>
                        </tr>
                      );
                    })}
                </RuleTable>
                <h3>Offer preview</h3>
                <p aria-live="polite">
                  {offerMessage(ruleset.enabled, valid, trace?.candidates[0], ruleset.rules)}
                </p>
                {renderActions?.(ruleset)}
                <Disclosure className="technical" summary="Rule set ID">
                  <p className="slot">
                    <span>ID</span> <code>{ruleset.id}</code>
                  </p>
                  {trace?.candidates.map(({ variantId }) => (
                    <p key={variantId}>
                      Offered variant: <code data-offered-variant>{variantId}</code>
                    </p>
                  ))}
                  {ruleset.rules.map(({ id, action }) => (
                    <div key={id}>
                      <p className="slot">
                        <span>Rule</span> <code>{id}</code>
                      </p>
                      {action.type === "static_variants" && (
                        <p>
                          Configured variants: <code>{action.variantIds.join(", ")}</code>
                        </p>
                      )}
                    </div>
                  ))}
                </Disclosure>
              </section>
            );
          })}
        </div>
      </Disclosure>{" "}
    </div>
  );
}
