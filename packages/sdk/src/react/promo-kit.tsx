"use client";

import { inline, dismiss, group, outline, buttonText, muted } from "./store-layout.js";
import { useCountdown } from "./use-countdown.js";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  evaluatePromoCountdown,
  evaluatePromoOverlay,
  evaluateSmartBar,
  resolveTrustBadges,
  submitLeadCapture,
  type LeadCaptureInput,
  type PromoCountdownConfig,
  type PromoOverlayConfig,
  type PromoOverlayInput,
  type LeadCaptureConfig,
  type SmartBarConfig,
  type SmartBarInput,
  type TrustBadge,
} from "../core/promo-kit.js";

function externalLinkRel(href: string): "noopener noreferrer" | undefined {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href.trim()) ? "noopener noreferrer" : undefined;
}

type BarProps = {
  config: SmartBarConfig;
  input: SmartBarInput;
  onDismiss?: ((key: string) => void) | undefined;
};

export function AnnouncementBar(props: BarProps | { children: ReactNode }) {
  if ("children" in props) return <div role="status">{props.children}</div>;
  return <SmartBar key={props.config.key} {...props} />;
}

function SmartBar({ config, input, onDismiss }: BarProps) {
  const [dismissed, setDismissed] = useState(false);
  const bar = evaluateSmartBar(config, input);
  if (dismissed || !bar.visible) return null;
  return (
    <div>
      <div role="status">{bar.message}</div>
      {!bar.unlocked && bar.progressPercent !== undefined && (
        <progress aria-label="Free shipping" max={100} value={bar.progressPercent} />
      )}
      {bar.ctaHref && (
        <a href={bar.ctaHref} rel={externalLinkRel(bar.ctaHref)}>
          {bar.ctaLabel ?? bar.ctaHref}
        </a>
      )}
      {bar.dismissible && (
        <button
          type="button"
          aria-label="Dismiss announcement"
          onClick={() => {
            setDismissed(true);
            onDismiss?.(config.key);
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}

export function TrustBadgeStrip({ items }: { items: readonly TrustBadge[] }) {
  const badges = resolveTrustBadges(items);
  if (badges.length === 0) return null;
  return (
    <ul role="list" style={{ fontSize: 13, lineHeight: "18px" }}>
      {badges.map(({ id, label, sublabel, iconKey, iconUrl, ariaLabel }) => (
        <li key={id} aria-label={ariaLabel}>
          {iconUrl ? (
            <img src={iconUrl} alt="" />
          ) : (
            iconKey && <span aria-hidden="true" data-icon={iconKey} />
          )}
          {label}
          {sublabel && <small> {sublabel}</small>}
        </li>
      ))}
    </ul>
  );
}

function Coupon({ incentive }: { incentive: NonNullable<PromoOverlayConfig["incentive"]> }) {
  const [message, setMessage] = useState("");
  return (
    <div style={{ display: "grid", gap: 8, fontSize: 13 }}>
      {incentive.label && <p style={muted}>{incentive.label}</p>}{" "}
      <div style={{ display: "grid", justifyItems: "start", gap: 8 }}>
        <code style={{ fontSize: 13 }}>{incentive.couponCode}</code>
        <button
          type="button"
          style={outline}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(incentive.couponCode);
              setMessage("Copied");
            } catch {
              setMessage("Select and copy the code manually.");
            }
          }}
        >
          Copy code
        </button>
        <span role="status">{message}</span>
      </div>
    </div>
  );
}

export function PromoCountdownBar({
  config,
  nowMs,
}: {
  config: PromoCountdownConfig;
  nowMs: number;
}) {
  const timer = useCountdown(nowMs, (time) => evaluatePromoCountdown(config, time));
  if (!timer.visible) return null;
  return (
    <div
      role="timer"
      aria-live={timer.expired ? "polite" : "off"}
      aria-label={timer.message ? undefined : "Offer countdown"}
    >
      {timer.message}
      {!timer.expired && <> {timer.formatted}</>}
    </div>
  );
}

type Bridge = Pick<LeadCaptureInput, "tenantId" | "onLeadCaptured" | "endpointUrl" | "timeoutMs">;
type OverlayProps = {
  config: PromoOverlayConfig;
  input: PromoOverlayInput;
  open: boolean;
  onOpen?: () => void;
  onDismiss: () => void;
  bridge?: Bridge | undefined;
};

/** The caller owns trigger timing and visitor state. Recheck eligibility before displaying. */
export function PromoOverlay(props: OverlayProps) {
  if (!props.open && (!props.onOpen || !props.config.teaserLabel)) return null;
  const { eligible } = evaluatePromoOverlay(props.config, props.input);
  if (!eligible) return null;
  if (!props.open)
    return (
      <button style={buttonText} type="button" onClick={props.onOpen}>
        {props.config.teaserLabel}
      </button>
    );
  return (
    <OfferDialog
      key={JSON.stringify([
        props.bridge?.tenantId,
        props.config.key,
        props.config.experiment,
        props.config.leadCapture,
      ])}
      {...props}
    />
  );
}

function OfferDialog(props: OverlayProps) {
  const { config, onDismiss } = props;
  const ref = useRef<HTMLDialogElement>(null);
  const escapeHandled = useRef(false);
  const title = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    // Some DOM implementations expose the methods but throw when called.
    try {
      if (!dialog.open) dialog.showModal?.();
    } catch {
      // Fall back to a non-modal dialog below.
    }
    if (!dialog.open) {
      dialog.setAttribute("open", "");
      dialog.querySelector("button")?.focus();
    }
    return () => {
      try {
        if (dialog.open) dialog.close?.();
      } catch {
        // Removing the attribute also handles partial dialog implementations.
      }
      dialog.removeAttribute("open");
    };
  }, []);
  return (
    <dialog
      ref={ref}
      style={{ padding: 0 }}
      aria-labelledby={title}
      onCancel={(event) => {
        event.preventDefault();
        if (escapeHandled.current) return;
        onDismiss();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          escapeHandled.current = true;
          queueMicrotask(() => {
            escapeHandled.current = false;
          });
          onDismiss();
        }
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onDismiss();
      }}
    >
      <div style={{ padding: "1rem", display: "grid", gap: "1rem" }}>
        <div style={{ ...inline, justifyContent: "space-between" }}>
          <h2 style={{ fontSize: 14, fontWeight: 500 }} id={title}>
            {config.heading}
          </h2>
          <button style={dismiss} type="button" aria-label="Dismiss offer" onClick={onDismiss}>
            × Dismiss
          </button>
        </div>
        {config.badge && <span>{config.badge}</span>}
        {config.body && <p>{config.body}</p>}
        {config.ctaHref && (
          <a href={config.ctaHref} rel={externalLinkRel(config.ctaHref)}>
            {config.ctaLabel ?? config.ctaHref}
          </a>
        )}
        {config.leadCapture ? (
          <CaptureForm {...props} lead={config.leadCapture} />
        ) : (
          config.incentive && <Coupon incentive={config.incentive} />
        )}
      </div>
    </dialog>
  );
}

type Submission =
  | { phase: "idle" | "pending" | "failed" }
  | {
      phase: "success";
      result: Extract<Awaited<ReturnType<typeof submitLeadCapture>>, { ok: true }>;
    };

function CaptureForm({ config, input, bridge, lead }: OverlayProps & { lead: LeadCaptureConfig }) {
  const [channel, setChannel] = useState(lead.channels[0]!);
  const [consent, setConsent] = useState(false);
  const [submission, setSubmission] = useState<Submission>({ phase: "idle" });
  const busy = useRef(false);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const channelName = useId();
  useEffect(() => {
    if (submission.phase === "success") statusRef.current?.focus();
  }, [submission.phase]);
  if (submission.phase === "success")
    return (
      <div style={{ display: "grid", gap: 12 }}>
        <p style={{ ...muted, fontSize: 13 }} ref={statusRef} tabIndex={-1} role="status">
          Thank you
        </p>
        {submission.result.incentive && <Coupon incentive={submission.result.incentive} />}
      </div>
    );
  const pending = submission.phase === "pending";
  const email = channel === "email";
  const { context } = input;
  return (
    <form
      aria-busy={pending}
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy.current || !consent) return;
        if (!bridge) {
          setSubmission({ phase: "failed" });
          return;
        }
        const contact = new FormData(event.currentTarget).get("contact");
        if (typeof contact !== "string") return;
        busy.current = true;
        setSubmission({ phase: "pending" });
        const result = await submitLeadCapture(lead, {
          tenantId: bridge.tenantId,
          ...(bridge.onLeadCaptured !== undefined && { onLeadCaptured: bridge.onLeadCaptured }),
          ...(bridge.endpointUrl !== undefined && { endpointUrl: bridge.endpointUrl }),
          ...(bridge.timeoutMs !== undefined && { timeoutMs: bridge.timeoutMs }),
          overlayKey: config.key,
          channel,
          ...(email ? { email: contact } : { phone: contact }),
          consentGranted: consent,
          pagePath: context.pathname,
          ...(context.utm && { utm: context.utm }),
          ...(config.experiment && { experiment: config.experiment }),
        });
        busy.current = false;
        setSubmission(result.ok ? { phase: "success", result } : { phase: "failed" });
      }}
    >
      <fieldset disabled={pending} style={group} aria-label="Contact details">
        <strong style={{ fontWeight: 500 }}>Contact details</strong>
        <div style={inline}>
          {lead.channels.length > 1 &&
            lead.channels.map((option) => (
              <label style={{ ...inline, fontSize: 14 }} key={option}>
                <input
                  type="radio"
                  name={channelName}
                  checked={channel === option}
                  onChange={() => {
                    setChannel(option);
                    setConsent(false);
                    setSubmission({ phase: "idle" });
                  }}
                />
                {option === "email" ? "Email" : "SMS"}
              </label>
            ))}
        </div>
        <label>
          {email ? "Email address" : "Phone number"}
          <input
            key={channel}
            style={{ fontSize: 14 }}
            required
            name="contact"
            type={email ? "email" : "tel"}
            autoComplete={email ? "email" : "tel"}
          />
        </label>
        <label style={{ fontSize: 14 }}>
          <input
            type="checkbox"
            required
            checked={consent}
            onChange={(event) => setConsent(event.currentTarget.checked)}
          />
          {lead.consentText}
        </label>
        {lead.privacyPolicyHref && (
          <a
            style={{ fontSize: 13 }}
            href={lead.privacyPolicyHref}
            rel={externalLinkRel(lead.privacyPolicyHref)}
          >
            Privacy policy
          </a>
        )}
        <button style={buttonText} disabled={!consent || pending} type="submit">
          {pending ? "Submitting…" : (lead.submitLabel ?? "Submit")}
        </button>
      </fieldset>
      {submission.phase === "failed" && (
        <p role="alert" style={{ fontSize: 13 }}>
          Could not submit. Check your details and try again.
        </p>
      )}
    </form>
  );
}
