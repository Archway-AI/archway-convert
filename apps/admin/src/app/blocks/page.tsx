import { Badge, Card } from "@archwayai/ui/ui";
import Link from "next/link";
import { sample } from "../../sample";
import { Sep } from "../../sep";
const surfaces = {
  checkout: "Checkout",
  thank_you: "Thank you",
  order_status: "Order status",
  cart: "Smart Cart",
  post_purchase: "Post-purchase",
};
export default function Blocks() {
  return (
    <>
      <h1>Blocks</h1>
      <p className="muted">Offer and content slots by surface</p>
      <div className="columns">
        {Object.entries(surfaces).map(([key, label]) => (
          <Card className="panel" key={key}>
            <div className="between">
              <h2>{label}</h2>
              {["checkout", "thank_you", "order_status"].includes(key) && (
                <Badge tone="accent">
                  PCI-safe
                  <Sep />
                  Declarative
                </Badge>
              )}
            </div>
            {sample.blocks
              .filter((b) => b.surface === key)
              .map((b) => (
                <div className="entry" key={b.key}>
                  <div className="between">
                    <code>{b.blockType}</code>
                    <Badge tone={b.enabled ? "ok" : "neutral"}>
                      {b.enabled ? "Enabled" : "Disabled"}
                    </Badge>
                  </div>
                  <p className="muted slot">
                    <span>Slot</span> <code>{b.slot}</code>
                  </p>
                  {"heading" in b ? (
                    b.heading
                  ) : "title" in b ? (
                    b.title
                  ) : "steps" in b ? (
                    b.steps[0]?.heading
                  ) : "surveyKey" in b ? (
                    <Link href="/surveys">Attribution survey</Link>
                  ) : (
                    "No offer"
                  )}
                  {b.rulesetKey && (
                    <p>
                      <Link href="/rulesets">
                        Inspect ruleset
                        <Sep />
                        {b.rulesetKey}
                      </Link>
                    </p>
                  )}
                </div>
              ))}
          </Card>
        ))}
      </div>
    </>
  );
}
