"use client";

import { inline, outline, dismiss, group, muted } from "./store-layout.js";
import { AnnouncementBar } from "./promo-kit.js";
import { useCountdown } from "./use-countdown.js";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  evaluateCountdownTimer,
  previewDiscountCode,
  shouldShowWelcomeBack,
  type CountdownTimerConfig,
  type TrustSignal,
  type WelcomeBackConfig,
} from "../core/cart-drawer.js";
import {
  validateDeliveryDate,
  validateGiftMessage,
  type DeliveryDateConfig,
  type GiftMessageConfig,
} from "../core/gift-options.js";

/** Supply the initial clock for hydration. The browser advances it from mount. */
export function CountdownTimer({
  config,
  nowMs,
  label = "Time remaining",
}: {
  config: CountdownTimerConfig;
  nowMs: number;
  label?: string;
}) {
  const state = useCountdown(nowMs, (time) => evaluateCountdownTimer(config, time));
  if (state.hidden) return null;
  return (
    <span role="timer" aria-label={label}>
      {state.label}
    </span>
  );
}

export function WelcomeBackBanner({
  children,
  ...config
}: WelcomeBackConfig & { children?: ReactNode }) {
  if (!shouldShowWelcomeBack(config)) return null;
  return (
    <AnnouncementBar>
      {children ??
        `Welcome back! You have ${config.savedCartItems} saved ${config.savedCartItems === 1 ? "item" : "items"} in your cart.`}
    </AnnouncementBar>
  );
}

export function TrustSignals({
  signals,
  renderIcon,
  label: listLabel = "Shopping benefits",
}: {
  signals: readonly TrustSignal[];
  renderIcon?: (iconKey: string) => ReactNode;
  label?: string;
}) {
  return (
    <ul aria-label={listLabel}>
      {signals.map(({ iconKey, label, sublabel }, index) => (
        <li key={`${index}:${iconKey}:${label}`}>
          <span aria-hidden="true" data-icon={iconKey}>
            {renderIcon?.(iconKey)}
          </span>
          {label}
          {sublabel && <small> {sublabel}</small>}
        </li>
      ))}
    </ul>
  );
}

interface TextControl {
  label?: string;
  value: string;
  onChange: (value: string) => void;
}

export function CartNoteInput({
  label = "Order note",
  value,
  onChange,
  maxLength,
}: TextControl & { maxLength?: number }) {
  return (
    <label>
      <span style={{ fontSize: 13 }}>{label}</span>
      <textarea
        value={value}
        maxLength={maxLength}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    </label>
  );
}

export function DiscountCodeInput({
  label = "Discount code",
  value,
  onChange,
  unlockedCodes = [],
  onApply,
}: TextControl & {
  unlockedCodes?: readonly string[];
  onApply?: (code: string) => void;
}) {
  const { code, unlocked } = previewDiscountCode(value, unlockedCodes);
  const id = useId();
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "minmax(0,1fr) auto",
        gap: "0.5em",
        alignItems: "end",
      }}
    >
      <label>
        <span style={{ fontSize: 13 }}>{label}</span>
        <input
          aria-describedby={code && !unlocked ? id : undefined}
          value={value}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      </label>
      {code && !unlocked && (
        <output style={{ gridColumn: "1/-1", gridRow: 2 }} id={id}>
          Not in unlocked codes
        </output>
      )}
      {onApply && (
        <button style={outline} type="button" disabled={!code} onClick={() => onApply(code)}>
          Apply
        </button>
      )}
    </div>
  );
}

const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

function deliveryLabel(value: string) {
  const [year, month, day] = value.split("-");
  const name = months[Number(month) - 1];
  return name && day ? `${Number(day)} ${name} ${year}` : value;
}

function deliveryIso(value: string) {
  const parts = /^(\d{1,2})\s+([a-z]{3})\s+(\d{4})$/i.exec(value.trim());
  if (!parts) return value.trim();
  const month = months.findIndex((name) => name.toLowerCase() === parts[2]!.toLowerCase()) + 1;
  return `${parts[3]}-${String(month).padStart(2, "0")}-${parts[1]!.padStart(2, "0")}`;
}

export function GiftOptionsPanel({
  message,
  deliveryDate,
  messageConfig,
  deliveryConfig,
  onMessageChange,
  onDeliveryDateChange,
}: {
  message: string;
  deliveryDate: string;
  messageConfig?: GiftMessageConfig;
  deliveryConfig: DeliveryDateConfig;
  onMessageChange: (value: string) => void;
  onDeliveryDateChange: (value: string) => void;
}) {
  const messageState = validateGiftMessage(message, messageConfig);
  const [typed, setTyped] = useState<string | null>(null);
  const date = typed === null ? deliveryDate : deliveryIso(typed);
  const dateState = validateDeliveryDate(date, deliveryConfig);
  const messageId = useId();
  const dateId = useId();
  const invalidDate = !!date && !dateState.valid;
  return (
    <fieldset style={group} aria-label="Gift options">
      <label>
        <span style={{ fontSize: 13 }}>Gift message</span>
        <input
          value={message}
          maxLength={messageState.maxLength}
          onChange={(event) => onMessageChange(event.currentTarget.value)}
          onBlur={() => {
            if (messageState.value !== message) onMessageChange(messageState.value);
          }}
          aria-invalid={!messageState.valid}
          aria-describedby={messageId}
        />
      </label>
      <span role="status" id={messageId}>
        {messageState.error === "too_long"
          ? "Shorten the message."
          : messageState.error && "Use plain text without angle brackets."}
      </span>
      <label>
        <span style={{ fontSize: 13 }}>Delivery date</span>
        <input
          type="text"
          placeholder="DD MMM YYYY"
          value={typed ?? deliveryLabel(deliveryDate)}
          ref={(field) => {
            field?.setCustomValidity(invalidDate ? "Choose an available delivery date." : "");
          }}
          onChange={(event) => {
            const raw = event.currentTarget.value;
            setTyped(raw);
            const iso = deliveryIso(raw);
            onDeliveryDateChange(
              validateDeliveryDate(iso, deliveryConfig).error === "invalid_date" ? "" : iso,
            );
          }}
          onBlur={() => {
            if (!date || dateState.error !== "invalid_date") setTyped(null);
          }}
          aria-invalid={invalidDate}
          aria-describedby={dateId}
        />
      </label>
      <span role="status" id={dateId}>
        {invalidDate && "Choose an available delivery date."}
      </span>
    </fieldset>
  );
}

/** Native modal semantics handle focus containment and return focus to the opener. */
export function SmartCartDrawer({
  open,
  onClose,
  children,
  label = "Cart",
  closeLabel = "Close cart",
  empty = false,
  className,
}: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  label?: string;
  closeLabel?: string;
  /** Only set after the host has confirmed an empty cart. */
  empty?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!open || !dialog) return;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={className}
      aria-label={label}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div style={{ ...inline, justifyContent: "space-between" }}>
        <h2>{label}</h2>
        <button style={dismiss} type="button" onClick={onClose}>
          <span aria-hidden="true">× </span>
          {closeLabel}
        </button>
      </div>
      {empty ? (
        <div
          style={{
            textAlign: "center",
            paddingBlock: "4.5em",
            display: "grid",
            justifyItems: "center",
            gap: "0.8em",
          }}
        >
          <svg
            aria-hidden="true"
            width="40"
            height="40"
            viewBox="0 0 40 40"
            style={{
              margin: "auto",
              borderRadius: 8,
              background: "color-mix(in srgb,currentColor 5%,transparent)",
            }}
          >
            <path
              d="M14 17h12l-1 9H15z M17 17a3 3 0 0 1 6 0"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
            />
          </svg>
          <h3>Your cart is empty</h3>
          <p style={muted}>Items you add will appear here.</p>
          <button type="button" style={outline} onClick={onClose}>
            Continue shopping
          </button>
        </div>
      ) : (
        children
      )}
    </dialog>
  );
}
