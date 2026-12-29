"use client";
import { createPortal } from "react-dom";
import { WorkspaceLink } from "../workspace";
import { formatMinorUnitsMoney } from "../../money";
import { TriangleAlert } from "lucide-react";
import { Card, Disclosure } from "@archwayai/ui/ui";
import { Choice } from "../config/form-fields";
import { Input } from "@archwayai/ui/ui";

import { useEffect, useRef, useState } from "react";
import { Badge, Button } from "@archwayai/ui/ui";
import type { Condition, Rule, Ruleset } from "@archwayai/convert-rules-engine/types";
import { shortenIds } from "../../ids";
import { adminFetch } from "../admin-fetch";
import type {
  OfferTrace,
  TraceBlock,
  TraceCondition,
  TraceRequest,
  TraceRule,
  TraceSkip,
} from "../../offer-trace";

import { blockPlace, blockRulesetKeys, blockTitle, type Block } from "../blocks/describe";
import { forTenant } from "../config/model";
import { ruleCurrency, type RulesetCurrency } from "../config/ruleset-currency";
import { describeCondition } from "./describe";

const errorMessages: Readonly<Record<string, string>> = {
  store_selection_required: "Select a store in Archway Console, then run the check again.",
  tenant_mismatch: "The active store changed. Refresh this page, then run the check again.",
  dual_credentials_rejected:
    "Your session sent conflicting credentials. Reload from Archway Console and try again.",
  unauthorized: "Your session expired. Sign in through Archway Console and refresh this page.",
  forbidden: "Your account does not have permission to check this store.",
  invalid_request: "Convert could not check this cart. Review the cart details and try again.",
  ruleset_not_found: "This rule set is not live. Enable and publish it, then run the check again.",
  tenant_inactive: "This store is inactive, so live offers are paused.",
  unsafe_trace_output: "Convert hid this result because it may contain private data.",
  rate_limited: "You ran too many checks. Wait a minute and try again.",
  api_unconfigured: "This workspace is not connected to a live store yet.",
};
const UNREACHABLE = "Live offer check did not finish.";

const blockReasons: Readonly<Record<string, string>> = {
  block_disabled: "Block is disabled",
  block_not_found: "Placement block was not found",
  concluded_winner_not_found: "Winning variant was not found",
  experiment_not_found: "Split test was not found",
  experiment_variant_hides_block: "Shopper was assigned to the holdout group",
  missing_subject_token: "Enter a test shopper ID to check the split test",
};

const dropReasons: Readonly<Record<string, string>> = {
  invalid_binding_policy: "its cart attribute settings are not valid",
  missing_configurator_flow: "it needs a product configurator",
  missing_required_keys: "missing required cart attribute",
  too_many_attributes: "it has too many cart attributes",
  unsafe_attribute_key_or_value: "a cart attribute has a name or value that is not allowed",
};

const skipReasons: Readonly<Record<string, string>> = {
  already_in_cart: "already in the cart",
  duplicate_variant: "already offered by an earlier rule",
  out_of_stock: "out of stock",
  price_out_of_range: "outside the price range",
  collection_mismatch: "not in the required collection",
  below_confidence_threshold: "not bought together often enough",
  below_support_threshold: "too few orders to compare",
  no_matching_cart_line: "no matching item in the cart",
  max_results_reached: "over the offer limit",
  action_limit_reached: "over the rule limit",
  no_products_suppression: "turned off by a later rule",
  no_matching_catalog_items: "no matching product in the catalog",
};

const label = (labels: Readonly<Record<string, string>>, code: string) =>
  Object.hasOwn(labels, code) ? labels[code]! : code.replaceAll("_", " ");
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export const statusBadges: Record<TraceRule["status"], readonly ["ok" | "neutral", string]> = {
  matched: ["ok", "Matched"],
  not_matched: ["neutral", "Did not match"],
  skipped_max_results: ["neutral", "Not checked"],
  skipped_after_stop: ["neutral", "Not checked"],
};
export const statusNotes: Partial<Record<TraceRule["status"], string>> = {
  skipped_max_results: "Earlier rules already filled the offer limit.",
  skipped_after_stop: "An earlier rule stopped the check.",
};
const groupLabels = {
  all: "All of these must pass",
  any: "Any of these must pass",
  not: "None of these may pass",
};

/** The page's copy of a condition, unless it is not the one that was checked. */
const sameKind = (condition: Condition | undefined, trace: TraceCondition) =>
  condition?.type === trace.type ? condition : undefined;

function ConditionList({
  traces,
  conditions,
  currency,
  skipped = false,
}: {
  traces: readonly TraceCondition[];
  conditions: readonly Condition[];
  currency: RulesetCurrency;
  /** The group around these conditions was never checked, so none of them were. */
  skipped?: boolean;
}) {
  const known = conditions.length === traces.length ? conditions : [];
  return (
    <ul className="trace-conditions">
      {traces.map((trace, index) => {
        const condition = sameKind(known[index], trace);
        const group = condition?.type === "group" ? condition : undefined;
        const text = group
          ? groupLabels[group.match]
          : sentence(
              condition
                ? describeCondition(condition, currency, false)
                : trace.type.replaceAll("_", " "),
            );
        const unchecked = skipped || trace.shortCircuited === true;
        const verdict = trace.passed ? "Passed" : "Did not pass";
        return (
          <li key={index}>
            <span className="row">
              <Badge tone={trace.passed && !unchecked ? "ok" : "neutral"}>
                {unchecked ? "Not checked" : verdict}
              </Badge>
              <span title={text}>{shortenIds(text)}</span>
            </span>
            {trace.conditions && (
              <ConditionList
                traces={trace.conditions}
                conditions={group?.conditions ?? []}
                currency={currency}
                skipped={unchecked}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** One line per reason, so a large collection reads as a count. */
function Skipped({ skipped }: { skipped: readonly TraceSkip[] }) {
  const groups = Map.groupBy(skipped, ({ reason }) => reason);
  return [...groups].map(([reason, skips]) => {
    const ids = skips.flatMap(({ variantId }) => variantId ?? []);
    const what =
      ids.length > 1 ? `${ids.length} products` : ids.length ? "a product" : "this rule's offer";
    return (
      <p key={reason} className="muted">
        Skipped {what}: {label(skipReasons, reason)}
      </p>
    );
  });
}

export function RuleTable({ children }: { children: React.ReactNode }) {
  return (
    <table className="check-results">
      <thead>
        <tr>
          <th>Rule</th>
          <th>Condition</th>
          <th>Result</th>
        </tr>
      </thead>
      <tbody>{children}</tbody>
    </table>
  );
}
function RuleResult({
  rule,
  position,
  saved,
  storeCurrency,
}: {
  rule: TraceRule;
  position: number;
  /** The page's copy of this rule, when it is the one that was checked. */
  saved: Rule | undefined;
  storeCurrency: RulesetCurrency;
}) {
  const [tone, text] = statusBadges[rule.status];
  const checked = rule.status === "matched" || rule.status === "not_matched";
  if (
    checked &&
    rule.match === "all" &&
    rule.conditions.length &&
    !rule.conditions.some((condition) => condition.conditions)
  ) {
    const currency = saved ? ruleCurrency(saved, storeCurrency) : storeCurrency;
    const mixed = rule.conditions.some(
      (condition) => condition.shortCircuited || condition.passed !== (rule.status === "matched"),
    );
    return rule.conditions.map((trace, index) => {
      const condition = sameKind(
        saved?.conditions.length === rule.conditions.length ? saved.conditions[index] : undefined,
        trace,
      );
      const description = sentence(
        condition ? describeCondition(condition, currency, false) : trace.type.replaceAll("_", " "),
      );
      const last = index === rule.conditions.length - 1;
      return (
        <tr key={index}>
          <th scope="row">
            {index === 0 && (
              <>
                {position}. {saved?.name || "Rule"}
                {mixed && <p className="muted">{text}</p>}
              </>
            )}
          </th>
          <td>
            <span title={description}>
              {shortenIds(description.replace(/^Subtotal is /, "Subtotal "))}
            </span>
            {last && rule.hidesOffers && (
              <p className="muted">This rule turns off offers for this cart.</p>
            )}
            {last && <Skipped skipped={rule.skipped} />}
          </td>
          <td>
            <Badge tone={trace.passed && !trace.shortCircuited ? "ok" : "neutral"}>
              {trace.shortCircuited ? "Not checked" : trace.passed ? "Matched" : "Did not match"}
            </Badge>
          </td>
        </tr>
      );
    });
  }
  return (
    <tr>
      <th scope="row">
        Rule {position}
        {saved?.name && " · " + saved.name}
      </th>
      <td>
        {statusNotes[rule.status] && <p className="muted">{statusNotes[rule.status]}</p>}
        {checked && rule.conditions.length === 0 && (
          <p className="muted">This rule has no conditions, so it always matches.</p>
        )}
        {rule.conditions.length > 1 && <p className="muted">{groupLabels[rule.match]}.</p>}
        {rule.conditions.length > 0 && (
          <ConditionList
            traces={rule.conditions}
            conditions={saved?.conditions ?? []}
            currency={saved ? ruleCurrency(saved, storeCurrency) : storeCurrency}
          />
        )}
        {rule.hidesOffers && <p className="muted">This rule turns off offers for this cart.</p>}
        <Skipped skipped={rule.skipped} />
      </td>
      <td>
        <Badge tone={tone}>{text}</Badge>
      </td>
    </tr>
  );
}

/** Why a placement shows or stays hidden, in the merchant's words. */
function blockNotes({ reasons, assignment }: TraceBlock): string[] {
  const notes = reasons.map((reason) =>
    reason === "experiment_variant_hides_block" && assignment?.assigned && !assignment.isHoldout
      ? "Shopper was assigned to a test group that does not see this block"
      : label(blockReasons, reason),
  );
  if (assignment?.assigned === false && assignment.reason === "missing_subject_token")
    notes.push(label(blockReasons, assignment.reason));
  return notes;
}

function TraceResult({
  detailsSlot,
  trace,
  placements,
  ruleset,
  configDigest,
  currency,
}: {
  detailsSlot: HTMLDivElement | null;
  trace: OfferTrace;
  placements: readonly Block[];
  ruleset: Ruleset | undefined;
  currency: RulesetCurrency;
  configDigest: string | undefined;
}) {
  const { block, offers, bindingDrops, wouldServe } = trace;
  const { rules, fallbackSkipped } = trace.trace;
  // Rules can pick an offer that no shopper sees because its placement is hidden.
  const shows = wouldServe && block?.wouldShow !== false;
  // The page's rule settings may be shown only when they are the ones that were checked.
  const comparable = trace.configDigest !== undefined && configDigest !== undefined;
  const sameConfig = comparable && trace.configDigest === configDigest;
  const savedRules = new Map(sameConfig ? ruleset?.rules.map((rule) => [rule.id, rule]) : []);
  const positions = new Map(rules.map(({ ruleId }, index) => [ruleId, index + 1]));
  const placement = placements.find((item) => item.key === block?.blockKey);
  const notes = block ? blockNotes(block) : [];
  const matched = rules.filter((rule) => rule.status === "matched");
  const holdout =
    block &&
    !block.wouldShow &&
    block.assignment?.assigned &&
    block.assignment.isHoldout &&
    block.reasons.length === 1 &&
    block.reasons[0] === "experiment_variant_hides_block" &&
    matched.length === 1
      ? matched[0]
      : undefined;
  const variantIds = new Set(
    [...offers, ...bindingDrops, ...rules.flatMap((rule) => rule.skipped)].flatMap(
      ({ variantId }) => variantId ?? [],
    ),
  );
  const details = (
    <>
      <p>
        Catalog source: <code>{trace.catalogSource}</code>
      </p>
      <p>Catalog items loaded: {trace.catalogSize}</p>
      <p>
        Bought-together data: <code>{trace.edgeSource}</code>
      </p>
      <p>
        Rule set: <code>{trace.rulesetId}</code>
      </p>
      {block && (
        <p>
          Block: <code>{block.blockKey}</code>
        </p>
      )}
      {rules.map(({ ruleId }, index) => (
        <p key={ruleId}>
          Rule {index + 1}: <code>{ruleId}</code>
        </p>
      ))}
      {[...variantIds].map((variantId) => (
        <p key={variantId}>
          Variant: <code>{variantId}</code>
        </p>
      ))}
    </>
  );
  return (
    <>
      <div className="panel publish-notice between">
        <div className="row">
          {shows ? (
            <Badge tone="ok">Offer would show</Badge>
          ) : (
            <>
              <TriangleAlert size={16} aria-hidden="true" />
              <Badge tone="warn">No offer would show</Badge>
            </>
          )}
          {holdout ? (
            <span>
              Rule {positions.get(holdout.ruleId)} matched, but the block is off for this test
              group.
            </span>
          ) : (
            block && (
              <span>
                {block.wouldShow ? "Block would show" : "Block is hidden"}
                {notes.length > 0 && ". " + notes.join(". ")}
              </span>
            )
          )}
        </div>
        {block && sameConfig && (
          <WorkspaceLink
            className="btn-secondary"
            href={"/blocks?edit=" + encodeURIComponent(block.blockKey)}
          >
            Open block
          </WorkspaceLink>
        )}
      </div>
      <Card className="edit-card">
        {sameConfig && ruleset && (
          <div className="card-heading between">
            <div>
              <h3>{ruleset.name}</h3>
              <p className="muted">
                {block
                  ? placement && block.found
                    ? `${blockPlace(placement)} · ${blockTitle(placement, placements)}`
                    : "Placement unavailable"
                  : "Rule set only"}
              </p>
            </div>
            <Badge tone={ruleset.enabled ? "ok" : "neutral"}>
              {ruleset.enabled ? "Active" : "Off"}
            </Badge>
          </div>
        )}
        <h3 className="card-heading">Rule by rule</h3>
        {comparable && !sameConfig && (
          <p className="muted">
            Your store rules changed since this page loaded. Refresh to see the updated rule
            settings.
          </p>
        )}
        {rules.length === 0 && <p className="muted">This rule set has no rules.</p>}
        <RuleTable>
          {rules.map((rule, index) => (
            <RuleResult
              key={rule.ruleId}
              rule={rule}
              position={index + 1}
              saved={savedRules.get(rule.ruleId)}
              storeCurrency={currency}
            />
          ))}
        </RuleTable>
        <h3 className="card-heading">Offers from this rule set</h3>
        {offers.length === 0 && <p>This rule set returned no offer for this cart.</p>}
        {offers.length > 0 && (
          <ul className="changes">
            {offers.map(({ variantId, sourceRuleId, product }) => {
              const position = positions.get(sourceRuleId);
              const ruleName = savedRules.get(sourceRuleId)?.name;
              return (
                <li key={variantId} className="offer-product-row">
                  <p className="muted">
                    {position
                      ? `From rule ${position}${ruleName ? `: ${ruleName}` : ""}`
                      : "From the fallback offer"}
                  </p>
                  {product?.imageUrl && (
                    // The store's catalog controls this URL. The browser sends no referrer.
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={product.imageUrl}
                      alt=""
                      width="48"
                      height="48"
                      referrerPolicy="no-referrer"
                    />
                  )}
                  <div>
                    <strong>{product?.title || "Product name unavailable"}</strong>
                    {product && (
                      <p>
                        {product.variantTitle &&
                          product.variantTitle !== "Default Title" &&
                          `${product.variantTitle} · `}
                        {formatMinorUnitsMoney(product.priceCents, product.currencyCode)}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {bindingDrops.map(({ variantId, reason }) => (
          <p key={variantId}>Skipped a product: {label(dropReasons, reason)}</p>
        ))}
        {fallbackSkipped && <Skipped skipped={fallbackSkipped} />}
      </Card>
      {detailsSlot ? (
        createPortal(details, detailsSlot)
      ) : (
        <Disclosure className="technical" summary="For developers">
          {details}
        </Disclosure>
      )}
    </>
  );
}

type Outcome =
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "done"; readonly trace: OfferTrace };

/** A check belongs to the exact store and request that ran it, so changing either hides its result. */
type Check = { readonly key: string } & ({ readonly status: "pending" } | Outcome);

async function runCheck(
  request: string,
  tenantId: string | undefined,
  signal: AbortSignal,
): Promise<Outcome> {
  try {
    const response = await adminFetch(forTenant("/api/debug/trace-offer", tenantId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: request,
      signal,
    });
    const body = (await response.json()) as OfferTrace | { error?: unknown };
    if (response.ok) return { status: "done", trace: body as OfferTrace };
    const code = String((body as { error?: unknown }).error);
    const message = Object.hasOwn(errorMessages, code) ? errorMessages[code]! : UNREACHABLE;
    return { status: "failed", message };
  } catch {
    return { status: "failed", message: UNREACHABLE };
  }
}

/** Two blocks can share a heading, so those also say where they appear. */
function blockOptions(blocks: readonly Block[]) {
  return blocks.map((block) => ({ key: block.key, label: blockTitle(block, blocks) }));
}

export function OfferTracer({
  detailsSlot = null,
  actionSlot,
  cartSlot,
  shopperSlot,
  rulesets,
  blocks,
  cart,
  tenantId,
  configDigest,
  currency,
}: {
  detailsSlot?: HTMLDivElement | null;
  actionSlot?: HTMLDivElement | null | undefined;
  cartSlot?: HTMLDivElement | null;
  shopperSlot?: HTMLDivElement | null;
  rulesets: readonly Ruleset[];
  blocks: readonly Block[];
  /** The simulated cart, or null while its fields are not valid. */
  cart: TraceRequest["context"] | null;
  /** Pins the check to the store this page loaded. */
  tenantId?: string | undefined;
  /** The published configuration `rulesets` came from. */
  configDigest?: string | undefined;
  /** What the amounts in `rulesets` are in, unless a rule is limited to its own currency. */
  currency: RulesetCurrency;
}) {
  const [rulesetId, setRulesetId] = useState(rulesets[0]?.id ?? "");
  const [chosenBlock, setChosenBlock] = useState("");
  const [shopper, setShopper] = useState("");
  const [check, setCheck] = useState<Check | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  // Leaving a store stops its check and forgets its result.
  useEffect(
    () => () => {
      inFlight.current?.abort();
      setCheck(null);
    },
    [tenantId],
  );
  const selectedRules = rulesets.find(({ id }) => id === rulesetId)?.rules;
  const placements = blocks.filter((block) => blockRulesetKeys(block).includes(rulesetId));
  const blockKey = placements.some(({ key }) => key === chosenBlock) ? chosenBlock : "";
  const subjectToken = shopper.trim();
  const request =
    cart &&
    JSON.stringify({
      rulesetId,
      context: cart,
      blockKey: blockKey || undefined,
      subjectToken: subjectToken || undefined,
    } satisfies TraceRequest);
  const checkKey = JSON.stringify([tenantId, request]);
  const current = check?.key === checkKey ? check : null;
  const pending = current?.status === "pending";
  async function run() {
    if (!request) return;
    inFlight.current?.abort();
    const { signal } = (inFlight.current = new AbortController());
    setCheck({ key: checkKey, status: "pending" });
    const outcome = await runCheck(request, tenantId, signal);
    // Aborted means a newer check, or another store, owns the result area.
    if (!signal.aborted) setCheck({ key: checkKey, ...outcome });
  }
  const inputs = (
    <div className="row">
      <Choice
        label="Rule set"
        value={rulesetId}
        options={rulesets.map(({ id, name }) => [id, name])}
        onChange={setRulesetId}
      />
      <Choice
        label="Offer block (optional)"
        value={blockKey}
        options={[
          ["", "None"],
          ...blockOptions(placements).map(({ key, label: name }) => [key, name] as const),
        ]}
        onChange={setChosenBlock}
      />
    </div>
  );
  const shopperField = (
    <label>
      Test shopper (optional)
      <Input
        spellCheck={false}
        autoComplete="off"
        maxLength={128}
        placeholder="Leave blank unless checking a split test"
        value={shopper}
        onChange={(event) => setShopper(event.target.value)}
      />
    </label>
  );
  const runAction = (
    <div className="actions">
      <Button variant="primary" disabled={!cart || pending} onClick={run}>
        Run live check
      </Button>
    </div>
  );
  return (
    <section className="live-check">
      {cartSlot ? createPortal(inputs, cartSlot) : inputs}{" "}
      {shopperSlot ? createPortal(shopperField, shopperSlot) : shopperField}
      {!cart && (
        <p className="panel publish-notice row">
          <TriangleAlert size={16} aria-hidden="true" />
          {currency === null
            ? "Choose a cart currency to run a live check."
            : "Fix the simulated cart above to run a check."}
        </p>
      )}
      {actionSlot ? createPortal(runAction, actionSlot) : runAction}{" "}
      <div role="region" aria-live="polite" aria-label="Live check result">
        {pending && <p>Checking your live store…</p>}
        {current?.status === "failed" && (
          <div className="panel publish-notice between">
            <p className="row">
              <TriangleAlert size={16} aria-hidden="true" />
              {current.message}
            </p>
            {current.message === UNREACHABLE && (
              <Button variant="secondary" onClick={run}>
                Try again
              </Button>
            )}
          </div>
        )}
        {(!cart || (current?.status === "failed" && current.message === UNREACHABLE)) &&
          selectedRules && (
            <>
              <Card className="edit-card">
                <h3 className="card-heading">Rule by rule</h3>
                <RuleTable>
                  {selectedRules.map((rule, index) =>
                    (rule.conditions.length ? rule.conditions : [null]).map((condition, i) => (
                      <tr key={rule.id + ":" + i}>
                        <th scope="row">
                          {i === 0 && (
                            <>
                              {index + 1}. {rule.name || "Rule"}
                            </>
                          )}
                        </th>
                        <td>
                          {condition
                            ? sentence(
                                describeCondition(condition, ruleCurrency(rule, currency), false),
                              )
                            : "—"}
                        </td>
                        <td>—</td>
                      </tr>
                    )),
                  )}
                </RuleTable>
              </Card>
              <Card className="edit-card">
                <h3 className="card-heading">Offers from this rule set</h3>
                <p className="muted neutral-result">
                  {cart ? "No result yet" : "Waiting for a live check"}
                </p>
              </Card>
            </>
          )}
        {current?.status === "done" && (
          <TraceResult
            detailsSlot={detailsSlot}
            trace={current.trace}
            placements={placements}
            ruleset={rulesets.find(({ id }) => id === current.trace.rulesetId)}
            configDigest={configDigest}
            currency={currency}
          />
        )}
      </div>
    </section>
  );
}
