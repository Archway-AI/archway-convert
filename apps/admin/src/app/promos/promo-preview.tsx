"use client";
import { PromoStyleSchema } from "@archwayai/convert-config/schema";
import { Badge, Button } from "@archwayai/ui/ui";
import { useId, useState, type CSSProperties } from "react";
import { formatMinorUnitsMoney } from "../../money";
import { DevicePreview } from "../device-preview";
import { Choice } from "../config/form-fields";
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

const deviceLabels = { desktop: "Computer", mobile: "Phone" } as const;

function Suppressed({ reason }: { reason: string }) {
  if (reason.toLowerCase().includes("cooldown"))
    return (
      <div className="preview-store">
        <Badge tone="warn">{reason}</Badge>
        <div className="row">
          <span className="preview-image" aria-hidden="true" />
          Cart item
        </div>
        <p className="muted">The pop-up stays hidden until the wait is over.</p>
      </div>
    );
  return (
    <p className="preview-suppressed">
      <Badge tone="warn">{reason}</Badge>
      <span className="muted">This shopper does not see the promo.</span>
    </p>
  );
}

const Unavailable = () => (
  <p className="preview-suppressed muted">Fix the highlighted settings to see a preview.</p>
);

type Scenario = Omit<BarScenario, "device"> & {
  readonly countdown: CountdownState;
  readonly overlay: OverlayState;
};

interface PreviewStyle {
  readonly bgColor?: string | undefined;
  readonly textColor?: string | undefined;
  readonly accentColor?: string | undefined;
  readonly accentTextColor?: string | undefined;
  readonly borderRadiusPx?: number | undefined;
  readonly imageUrl?: string | undefined;
}

function readPreviewStyle(entry: Json): PreviewStyle {
  const parsed = PromoStyleSchema.safeParse(entry["style"]);
  return parsed.success ? parsed.data : {};
}

function containerStyle(style: PreviewStyle): CSSProperties | undefined {
  const out: CSSProperties = {};
  if (style.bgColor) out.backgroundColor = style.bgColor;
  if (style.textColor) out.color = style.textColor;
  if (style.borderRadiusPx !== undefined) out.borderRadius = `${style.borderRadiusPx}px`;
  return Object.keys(out).length > 0 ? out : undefined;
}

function accentStyle(style: PreviewStyle): CSSProperties | undefined {
  const out: CSSProperties = {};
  if (style.accentColor) out.backgroundColor = style.accentColor;
  if (style.accentTextColor) out.color = style.accentTextColor;
  return Object.keys(out).length > 0 ? out : undefined;
}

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
  const style = readPreviewStyle(entry);
  const messages = list(entry["messages"]);
  const rotation = entry["rotationSeconds"];
  const ctaStyles = accentStyle(style);
  return (
    <div className="preview-bar" style={containerStyle(style)}>
      {style.imageUrl && <img className="preview-bar-image" src={style.imageUrl} alt="" />}
      <span>{bar.message}</span>
      {timer?.visible && (!timer.expired || timer.message) && (
        <span className="preview-timer">
          {timer.message}
          {!timer.expired && ` ${timer.formatted}`}
        </span>
      )}
      {messages.length > 1 && typeof rotation === "number" && (
        <span className="preview-rotation">Rotates every {rotation}s</span>
      )}
      {bar.ctaHref && (
        <span className="preview-link" style={ctaStyles}>
          {bar.ctaLabel ?? bar.ctaHref}
        </span>
      )}
    </div>
  );
}

const channelLabels: Readonly<Record<string, string>> = { email: "Email", sms: "SMS" };

function LeadCapturePreview({
  capture,
  twoStep,
  buttonStyle,
}: {
  capture: Json;
  twoStep: boolean;
  buttonStyle?: CSSProperties | undefined;
}) {
  const channels = list(capture["channels"]).map((channel) => str(channel));
  const isTwoStep = twoStep && channels.includes("email") && channels.includes("sms");
  const [chosen, setChosen] = useState("");
  const [consented, setConsented] = useState(false);
  const [step, setStep] = useState<1 | 2>(1);
  const channel = isTwoStep
    ? step === 1
      ? "email"
      : "sms"
    : channels.includes(chosen)
      ? chosen
      : (channels[0] ?? "email");
  return (
    <div className="preview-lead">
      {isTwoStep && (
        <p className="preview-step-indicator">
          Step {step} of 2: {step === 1 ? "Email address" : "SMS phone number"}
        </p>
      )}
      {!isTwoStep && channels.length > 1 && (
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
      <label className="preview-answer">
        <input
          type="checkbox"
          checked={consented}
          onChange={(e) => setConsented(e.target.checked)}
        />
        {str(capture["consentText"])}
      </label>
      {isTwoStep && step === 1 ? (
        <Button
          variant="primary"
          disabled={!consented}
          style={buttonStyle}
          onClick={() => setStep(2)}
        >
          Continue to SMS
        </Button>
      ) : (
        <div className="row">
          {isTwoStep && (
            <Button variant="secondary" onClick={() => setStep(1)}>
              Back
            </Button>
          )}
          <Button variant="primary" disabled={!consented} style={buttonStyle}>
            {str(capture["submitLabel"]) || "Submit"}
          </Button>
        </div>
      )}
    </div>
  );
}

function OverlayPreview({
  onDismiss,
  entry,
  scenario,
  device,
  now,
}: {
  onDismiss: () => void;
  entry: Json;
  scenario: Scenario;
  device: Device;
  now: number;
}) {
  const title = useId();
  const overlay = attempt(() => simulateOverlay(entry, { device, state: scenario.overlay }, now));
  if (!overlay) return <Unavailable />;
  if (overlay.suppressed) return <Suppressed reason={overlay.suppressed} />;
  const style = readPreviewStyle(entry);
  const pillStyle = accentStyle(style);
  const teaserLabel = str(entry["teaserLabel"]);
  if (!overlay.triggered)
    return (
      <div className="preview-suppressed">
        <Badge>Waiting for trigger</Badge>
        <span className="muted">The overlay opens once a trigger fires.</span>
        {teaserLabel && (
          <span className="preview-teaser-pill" style={pillStyle}>
            {teaserLabel}
          </span>
        )}
      </div>
    );
  const { leadCapture, incentive } = entry;
  return (
    <>
      <section className="preview-overlay" aria-labelledby={title} style={containerStyle(style)}>
        {style.imageUrl && <img className="preview-overlay-image" src={style.imageUrl} alt="" />}
        {str(entry["badge"]) && <Badge tone="accent">{str(entry["badge"])}</Badge>}
        <h3 id={title}>{str(entry["heading"])}</h3>
        {str(entry["body"]) && (
          <p className={style.textColor || style.bgColor ? undefined : "muted"}>
            {str(entry["body"])}
          </p>
        )}
        {isObject(leadCapture) && (
          <LeadCapturePreview
            capture={leadCapture}
            twoStep={entry["twoStepCapture"] === true}
            buttonStyle={pillStyle}
          />
        )}
        {isObject(leadCapture) && (
          <button type="button" className="preview-decline" onClick={onDismiss}>
            No thanks
          </button>
        )}
        {isObject(incentive) &&
          (overlay.showIncentiveImmediately ? (
            <p>
              {str(incentive["label"])} <code>{str(incentive["couponCode"])}</code>
            </p>
          ) : (
            <p className="muted">The coupon appears after signup.</p>
          ))}
        {str(entry["ctaHref"]) && (
          <span className="preview-link" style={pillStyle}>
            {str(entry["ctaLabel"]) || str(entry["ctaHref"])}
          </span>
        )}
      </section>
      {teaserLabel && (
        <div className="preview-teaser-row">
          <span className="muted">Minimized teaser pill:</span>
          <span className="preview-teaser-pill" style={pillStyle}>
            {teaserLabel}
          </span>
        </div>
      )}
    </>
  );
}

function Frame({
  entry,
  scenario,
  device,
  now,
  shopDomain,
  onDismiss,
}: Parameters<typeof BarPreview>[0] & { shopDomain?: string | undefined; onDismiss: () => void }) {
  const preview =
    entry["kind"] === "promo_bar"
      ? attempt(() => simulateBar(entry, { ...scenario, device }))
      : null;
  const style = readPreviewStyle(entry);
  const bar = entry["kind"] === "promo_bar";
  const Promo = bar ? BarPreview : OverlayPreview;
  const promo = (
    <Promo onDismiss={onDismiss} entry={entry} scenario={scenario} device={device} now={now} />
  );
  return (
    <div
      className="preview-frame"
      data-device={device}
      role="group"
      aria-label={deviceLabels[device]}
    >
      {bar && promo}
      {bar && (
        <div className="preview-store">
          <div className="preview-nav between">
            {shopDomain || "Your storefront"}
            <span>Cart ({scenario.cart === "empty" ? 0 : 1})</span>
          </div>
          {scenario.cart !== "empty" && (
            <div className="row">
              <span className="preview-image" />
              <span>
                Cart item
                {typeof entry["freeShippingThresholdCents"] === "number" && (
                  <>
                    <br />
                    {formatMinorUnitsMoney(
                      cartCents(
                        entry["freeShippingThresholdCents"],
                        scenario.cart,
                        str(entry["currencyCode"], "USD"),
                      ),
                      str(entry["currencyCode"], "USD"),
                    )}
                  </>
                )}
              </span>
            </div>
          )}
          {preview &&
            !preview.suppressed &&
            !preview.unlocked &&
            preview.progressPercent !== undefined && (
              <progress
                aria-label="Free shipping"
                max={100}
                value={preview.progressPercent}
                style={style.accentColor ? { color: style.accentColor } : undefined}
              />
            )}
        </div>
      )}
      {!bar && promo}
    </div>
  );
}

/** Shopper states for one promo, evaluated by the storefront SDK and drawn without its theme. */
export function PromoPreview({
  stale,
  emptyMessage,
  entry,
  now,
  shopDomain,
}: {
  entry: Json;
  now: number;
  shopDomain?: string | undefined;
  stale?: boolean;
  emptyMessage?: boolean;
}) {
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
  return (
    <DevicePreview
      title="Preview"
      renderDevice={(device) =>
        emptyMessage ? (
          <div
            className="preview-frame"
            data-device={device}
            role="group"
            aria-label={deviceLabels[device]}
          >
            <div className="preview-bar">Enter a message to see the preview.</div>
            <div className="preview-store">
              <div className="preview-nav between">
                {shopDomain || "Your storefront"}
                <span>Cart (1)</span>
              </div>
              <div className="row">
                <span className="preview-image" />
                Cart item
              </div>
            </div>
          </div>
        ) : (
          <Frame
            shopDomain={shopDomain}
            onDismiss={() => set("overlay")("suppressed")}
            entry={entry}
            scenario={scenario}
            device={device}
            now={now}
          />
        )
      }
      notice={
        entry["enabled"] === false
          ? {
              badge: "Off",
              text: "Shoppers will not see this promo until you enable it.",
            }
          : undefined
      }
      beforeCanvas={
        bar ? (
          <div className="preview-scenarios">
            <h3 className="card-heading">Show the preview as</h3>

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
            {typeof threshold === "number" && (
              <Choice
                label="Cart subtotal"
                value={scenario.cart}
                options={[
                  ["empty", `Empty cart (${money(0)})`],
                  [
                    "below",
                    `Below the threshold, ${money(cartCents(threshold, "below", str(entry["currencyCode"], "USD")))}`,
                  ],
                  ["met", `Threshold met (${money(threshold)})`],
                ]}
                onChange={set("cart")}
              />
            )}
            {messages.length > 1 && (
              <Choice
                label="Message shown"
                value={String(scenario.messageIndex % messages.length)}
                options={messages.map((_, i) => [String(i), `Message ${i + 1}`] as const)}
                onChange={(value) => set("messageIndex")(Number(value))}
              />
            )}
            <Choice
              label="Visitor"
              value={scenario.visitor}
              options={[
                ["eligible", "Sees the promo"],
                ["excluded", "Excluded visitor / path"],
              ]}
              onChange={set("visitor")}
            />
            {stale && (
              <p className="muted" role="status">
                Invalid changes keep the last valid preview.
              </p>
            )}
          </div>
        ) : null
      }
      statesTitle=""
      states={
        !bar && (
          <Choice
            label="Visitor"
            displayLabel="Show the preview as"
            value={scenario.overlay}
            options={[
              ["triggered", "Triggered, shown"],
              ["waiting", "Waiting for trigger"],
              [
                "suppressed",
                isObject(entry["frequency"]) && Number(entry["frequency"]["cooldownHours"]) > 0
                  ? "Suppressed by cooldown"
                  : "Hidden after dismissal",
              ],
            ]}
            onChange={set("overlay")}
          />
        )
      }
      details={
        <>
          {!bar && stale && <p className="muted">Invalid changes keep the last valid preview.</p>}
          {bar && scenario.visitor === "excluded" && !isObject(entry["targeting"]) && (
            <p className="muted">This promo has no targeting rules, so it excludes no visitors.</p>
          )}
          {timer?.ended && (
            <p className="muted">
              This countdown has already ended. The announcement can still appear without the timer.
            </p>
          )}
        </>
      }
    />
  );
}
