"use client";

import { useState } from "react";
import { Badge } from "@archwayai/ui/ui";
import type { Ruleset } from "@archwayai/convert-rules-engine/types";
import { describeCondition } from "./describe";
import { mugPriceCents, previewCart } from "./preview";
import { Sep } from "../../sep";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export default function Sandbox({ rulesets }: { rulesets: readonly Ruleset[] }) {
  const [input, setInput] = useState("2");
  const [country, setCountry] = useState("US");
  const quantity = Number(input);
  const valid = Number.isInteger(quantity) && quantity >= 1 && quantity <= 99;
  return (
    <>
      <section className="panel">
        <h2>Cart sandbox</h2>
        <p>
          Stoneware mug
          <Sep />
          {usd.format(mugPriceCents / 100)} each
        </p>
        <div className="row">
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
        <p>
          {valid
            ? "Subtotal " + usd.format((quantity * mugPriceCents) / 100)
            : "Enter a whole quantity from 1 to 99."}
        </p>
      </section>
      <div className="columns">
        {rulesets.length === 0 && <p className="muted">No rulesets for this workspace.</p>}
        {rulesets.map((ruleset) => {
          const offer = valid ? previewCart(ruleset, quantity, country).candidates[0] : undefined;
          return (
            <section key={ruleset.id} className="panel">
              <div className="row">
                <h2>{ruleset.name}</h2>
                <Badge tone={ruleset.enabled ? "ok" : "neutral"}>
                  {ruleset.enabled ? "Enabled" : "Disabled"}
                </Badge>
              </div>
              {ruleset.rules
                .toSorted((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
                .map((rule) => (
                  <div key={rule.id}>
                    <p className="muted">Priority {rule.priority ?? 0}</p>
                    <p>
                      IF{" "}
                      {rule.conditions
                        .map(describeCondition)
                        .join(rule.match === "all" ? " and " : " or ")}{" "}
                      →{" "}
                      <code>
                        {rule.action.type === "static_variants"
                          ? rule.action.variantIds.join(", ")
                          : rule.action.type}
                      </code>
                    </p>
                  </div>
                ))}
              <h3>Offer preview</h3>
              <p aria-live="polite">
                {!ruleset.enabled ? (
                  "Enable the ruleset in the profile to show offers."
                ) : !valid ? (
                  "Check the quantity."
                ) : offer ? (
                  <>
                    <code>{offer.variantId}</code> via <code>{offer.sourceRuleId}</code>
                  </>
                ) : (
                  "No match. Try the United States."
                )}
              </p>
            </section>
          );
        })}
      </div>
    </>
  );
}
