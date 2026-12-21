"use client";
import { Badge, Button } from "@archwayai/ui/ui";
import { useId, useState } from "react";
import { formatMinorUnitsMoney } from "../../money";
import { Choice, Toggle } from "../config/form-fields";
import { isObject, list, str, type Json } from "../config/promo-builder";
import {
  attempt,
  cartCents,
  simulateBar,
  simulateCountdown,
  simulateOverlay,
  type BarScenario,
  type CountdownState,
  type Device,
  type OverlayState,
} from "./simulate";

type View = Device | "compare";
const views = [
  ["desktop", "Desktop"],
  ["mobile", "Mobile"],
  ["compare", "Compare devices"],
] as const;
const deviceLabels = { desktop: "Desktop preview", mobile: "Mobile preview" } as const;

function Suppressed({ reason }: { reason: string }) {
  return (
    <p className="preview-suppressed">
      <Badge tone="warn">{reason}</Badge>
      <span className="muted">This shopper does not see the promo.</span>
    </p>
  );
}

const Unavailable = () => (
  <p className="preview-suppressed muted">
    The storefront would reject these settings, so there is nothing to preview.
  </p>
);

type Scenario = Omit<BarScenario, "device"> & {
  readonly countdown: CountdownState;
  readonly overlay: OverlayState;
};

function BarPreview({
  entry,
  scenario,
  device,
  now,
}: {
  entry: Json;
  scenario: Scenario;
  device: Device;
  now: number;
}) {
  const bar = attempt(() => simulateBar(entry, { ...scenario, device }));
  const timer = attempt(() => simulateCountdown(entry, scenario.countdown, now));
  if (!bar) return <Unavailable />;
  if (bar.suppressed) return <Suppressed reason={bar.suppressed} />;
  return (
    <div className="preview-bar">
      <span>{bar.message}</span>
      {bar.progressPercent !== undefined && (
        <progress aria-label="Free shipping" max={100} value={bar.progressPercent} />
      )}
      {timer?.visible && (
        <span className="preview-timer">
          {timer.message}
          {!timer.expired && ` ${timer.formatted}`}
        </span>
      )}
      {bar.ctaHref && <span className="preview-link">{bar.ctaLabel ?? bar.ctaHref}</span>}
    </div>
  );
}

const channelLabels: Readonly<Record<string, string>> = { email: "Email", sms: "SMS" };

function LeadCapturePreview({ capture }: { capture: Json }) {
  const channels = list(capture["channels"]).map((channel) => str(channel));
  const [chosen, setChosen] = useState("");
  const [consented, setConsented] = useState(false);
  const channel = channels.includes(chosen) ? chosen : (channels[0] ?? "email");
  return (
    <div className="preview-lead">
      {channels.length > 1 && (
        <Choice
          label="Sign up by"
          value={channel}
          options={channels.map((value) => [value, channelLabels[value] ?? value] as const)}
          onChange={setChosen}
        />
      )}
      <label>
        {channel === "sms" ? "Phone number" : "Email address"}
        <input
          type={channel === "sms" ? "tel" : "email"}
          autoComplete="off"
          placeholder={channel === "sms" ? "+15555550100" : "shopper@example.com"}
        />
      </label>
      <Toggle label={str(capture["consentText"])} checked={consented} onChange={setConsented} />
      <Button disabled={!consented}>{str(capture["submitLabel"]) || "Submit"}</Button>
    </div>
  );
}

function OverlayPreview({
  entry,
  scenario,
  device,
  now,
}: {
  entry: Json;
  scenario: Scenario;
  device: Device;
  now: number;
}) {
  const title = useId();
  const overlay = attempt(() => simulateOverlay(entry, { device, state: scenario.overlay }, now));
  if (!overlay) return <Unavailable />;
  if (overlay.suppressed) return <Suppressed reason={overlay.suppressed} />;
  if (!overlay.triggered)
    return (
      <p className="preview-suppressed">
        <Badge>Waiting for trigger</Badge>
        <span className="muted">The overlay opens once a trigger fires.</span>
      </p>
    );
  const { leadCapture, incentive } = entry;
  return (
    <section className="preview-overlay" aria-labelledby={title}>
      {str(entry["badge"]) && <Badge tone="accent">{str(entry["badge"])}</Badge>}
      <h3 id={title}>{str(entry["heading"])}</h3>
      {str(entry["body"]) && <p>{str(entry["body"])}</p>}
      {isObject(leadCapture) && <LeadCapturePreview capture={leadCapture} />}
      {isObject(incentive) &&
        (overlay.showIncentiveImmediately ? (
          <p>
            {str(incentive["label"])} <code>{str(incentive["couponCode"])}</code>
          </p>
        ) : (
          <p className="muted">The coupon appears after signup.</p>
        ))}
      {str(entry["ctaHref"]) && (
        <span className="preview-link">{str(entry["ctaLabel"]) || str(entry["ctaHref"])}</span>
      )}
    </section>
  );
}

function Frame({ entry, scenario, device, now }: Parameters<typeof BarPreview>[0]) {
  const bar = entry["kind"] === "promo_bar";
  const Promo = bar ? BarPreview : OverlayPreview;
  const promo = <Promo entry={entry} scenario={scenario} device={device} now={now} />;
  return (
    <div
      className="preview-frame"
      data-device={device}
      role="group"
      aria-label={deviceLabels[device]}
    >
      {bar && promo}
      <div className="preview-store">
        <div className="preview-nav">Your storefront</div>
        {!bar && promo}
        <div className="preview-products" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
      </div>
    </div>
  );
}

/** Shopper states for one promo, evaluated by the storefront SDK and drawn without its theme. */
export function PromoPreview({ entry, now }: { entry: Json; now: number }) {
  const [view, setView] = useState<View>("desktop");
  const [scenario, setScenario] = useState<Scenario>({
    cart: "below",
    countdown: "active",
    visitor: "eligible",
    messageIndex: 0,
    overlay: "triggered",
  });
  const set =
    <K extends keyof Scenario>(key: K) =>
    (value: Scenario[K]) =>
      setScenario((current) => ({ ...current, [key]: value }));

  const bar = entry["kind"] === "promo_bar";
  const threshold = entry["freeShippingThresholdCents"];
  const messages = list(entry["messages"]);
  const timer = bar ? attempt(() => simulateCountdown(entry, scenario.countdown, now)) : null;
  const money = (cents: number) => formatMinorUnitsMoney(cents, str(entry["currencyCode"], "USD"));
  const devices: readonly Device[] = view === "compare" ? ["desktop", "mobile"] : [view];
  return (
    <section className="promo-preview" aria-labelledby="preview-title">
      <div className="between">
        <div>
          <h2 id="preview-title">Simulated storefront preview</h2>
          <p className="muted">Store theme fonts and colors may differ.</p>
        </div>
        <div className="row" role="group" aria-label="Preview device">
          {views.map(([value, label]) => (
            <Button
              key={value}
              variant="secondary"
              aria-pressed={view === value}
              onClick={() => setView(value)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>
      <div className="row preview-states" role="group" aria-label="Shopper state">
        {bar ? (
          <>
            {typeof threshold === "number" && (
              <Choice
                label="Cart subtotal"
                value={scenario.cart}
                options={[
                  ["empty", `Empty cart (${money(0)})`],
                  ["below", `Below threshold (${money(cartCents(threshold, "below"))})`],
                  ["met", `Threshold met (${money(threshold)})`],
                ]}
                onChange={set("cart")}
              />
            )}
            {isObject(entry["countdown"]) && (
              <Choice
                label="Countdown state"
                value={scenario.countdown}
                options={[
                  ["active", "Active"],
                  ["expired", "Expired"],
                ]}
                onChange={set("countdown")}
              />
            )}
            <Choice
              label="Visitor"
              value={scenario.visitor}
              options={[
                ["eligible", "Eligible visitor"],
                ["excluded", "Excluded visitor / path"],
              ]}
              onChange={set("visitor")}
            />
            {messages.length > 1 && (
              <Choice
                label="Message shown"
                value={String(scenario.messageIndex % messages.length)}
                options={messages.map((_, i) => [String(i), `Message ${i + 1}`] as const)}
                onChange={(value) => set("messageIndex")(Number(value))}
              />
            )}
          </>
        ) : (
          <Choice
            label="Visitor"
            value={scenario.overlay}
            options={[
              ["triggered", "Triggered (shown)"],
              ["waiting", "Waiting for trigger"],
              ["suppressed", "Suppressed (cooldown / excluded path)"],
            ]}
            onChange={set("overlay")}
          />
        )}
      </div>
      {entry["enabled"] === false && (
        <p className="preview-suppressed">
          <Badge>Disabled</Badge>
          <span className="muted">Shoppers will not see this promo until you enable it.</span>
        </p>
      )}
      {bar && scenario.visitor === "excluded" && !isObject(entry["targeting"]) && (
        <p className="muted">This promo has no targeting rules, so it excludes no visitors.</p>
      )}
      {timer?.ended && (
        <p className="muted">
          This countdown has already ended. Shoppers currently see the expired state.
        </p>
      )}
      <div className="preview-canvas" data-view={view}>
        {devices.map((device) => (
          <Frame key={device} entry={entry} scenario={scenario} device={device} now={now} />
        ))}
      </div>
    </section>
  );
}
