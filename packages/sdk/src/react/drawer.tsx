"use client";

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

export function AnnouncementBar({ children }: { children: ReactNode }) {
  return <div role="status">{children}</div>;
}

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
  const [clock, setClock] = useState({ base: nowMs, elapsed: 0 });
  const state = evaluateCountdownTimer(config, nowMs + (clock.base === nowMs ? clock.elapsed : 0));
  const anchor = useRef(0);
  useEffect(() => {
    anchor.current = performance.now();
  }, [nowMs]);
  useEffect(() => {
    if (state.expired) return;
    const id = setTimeout(
      () => {
        setClock({ base: nowMs, elapsed: Math.floor(performance.now() - anchor.current) });
      },
      state.remainingMs % 1000 || 1000,
    );
    return () => clearTimeout(id);
  }, [nowMs, state.expired, state.remainingMs]);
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
      {signals.map(({ iconKey, label, sublabel }) => (
        <li key={iconKey + label}>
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
      {label}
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
    <div>
      <label>
        {label}
        <input
          aria-describedby={id}
          value={value}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      </label>
      <output id={id}>{code && (unlocked ? "Unlocked" : "Not in unlocked codes")}</output>
      {onApply && (
        <button type="button" disabled={!code} onClick={() => onApply(code)}>
          Apply
        </button>
      )}
    </div>
  );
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
  const dateState = validateDeliveryDate(deliveryDate, deliveryConfig);
  const messageId = useId();
  const dateId = useId();
  const invalidDate = !!deliveryDate && !dateState.valid;
  return (
    <fieldset>
      <legend>Gift options</legend>
      <label>
        Gift message
        <input
          value={message}
          maxLength={messageState.maxLength}
          onChange={(event) => onMessageChange(event.currentTarget.value)}
          onBlur={() => onMessageChange(messageState.value)}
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
        Delivery date
        <input
          type="date"
          value={deliveryDate}
          min={dateState.minDate}
          onChange={(event) => onDeliveryDateChange(event.currentTarget.value)}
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
  className,
}: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  label?: string;
  closeLabel?: string;
  className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!open || !dialog) return;
    dialog.showModal();
    return () => dialog.close();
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
      <button type="button" onClick={onClose}>
        {closeLabel}
      </button>
      {children}
    </dialog>
  );
}
