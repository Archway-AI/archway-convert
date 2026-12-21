import { PeerTabs } from "./peer-tabs";

/** Switches between where offers appear and the rules that pick them. */
export function OffersTabs({ active }: { active: "blocks" | "rulesets" }) {
  return (
    <PeerTabs
      label="Offers views"
      tabs={[
        { href: "/blocks", label: "Placements", active: active === "blocks" },
        { href: "/rulesets", label: "Rulesets", active: active === "rulesets" },
      ]}
    />
  );
}
