"use client";

import { Badge, Button } from "@archwayai/ui/ui";
import type { PromoForm } from "./promo-builder";
import type { OptionRow } from "./survey-builder";

export function Text({
  label,
  value,
  onChange,
  type = "text",
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: "text" | "number" | "datetime-local";
  placeholder?: string;
}) {
  return (
    <label>
      {label}
      <input
        type={type}
        // Browsers refuse to submit decimals without this. The builders check for whole numbers.
        step={type === "number" ? "any" : undefined}
        spellCheck={false}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

export function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly (readonly [T, string])[];
  onChange: (value: T) => void;
}) {
  return (
    <label>
      {label}
      <select
        value={value}
        onChange={(event) => {
          const match = options.find(([option]) => option === event.target.value);
          if (match) onChange(match[0]);
        }}
      >
        {options.map(([option, text]) => (
          <option key={option} value={option}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
}

export function Toggle({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      {label}
    </label>
  );
}

export type SetField<T> = <K extends keyof T>(key: K) => (value: T[K]) => void;

/** The promo settings shared by the guided builder and the focused promo editor. */
export function PromoFields({
  form,
  set,
  cartTrigger,
}: {
  form: PromoForm;
  set: SetField<PromoForm>;
  /** The saved placement opens on cart value, which only Source JSON can edit. */
  cartTrigger: boolean;
}) {
  const bar = form.kind === "promo_bar";
  return bar ? (
    <>
      <div className="row">
        <Text label="Message" value={form.message} onChange={set("message")} />
        <Text
          label="Second message (optional)"
          value={form.secondMessage}
          onChange={set("secondMessage")}
        />
        <Text
          label="Completed message (optional)"
          value={form.completedMessage}
          onChange={set("completedMessage")}
        />
        <Text
          label="Free shipping threshold (optional)"
          type="number"
          value={form.freeShippingThreshold}
          onChange={set("freeShippingThreshold")}
        />
      </div>
      <div className="row">
        <Choice
          label="Countdown"
          value={form.countdown}
          options={[
            ["none", "None"],
            ["fixed", "Fixed end time"],
            ["evergreen", "Evergreen"],
          ]}
          onChange={set("countdown")}
        />
        {form.countdown === "fixed" && (
          <Text
            label="Ends at"
            type="datetime-local"
            value={form.endsAt}
            onChange={set("endsAt")}
          />
        )}
        {form.countdown === "evergreen" && (
          <Text
            label="Duration (hours)"
            type="number"
            value={form.durationHours}
            onChange={set("durationHours")}
          />
        )}
      </div>
    </>
  ) : (
    <>
      <div className="row">
        <Text label="Heading" value={form.heading} onChange={set("heading")} />
        <Choice
          label="Trigger"
          value={form.trigger}
          options={[
            ["exit_intent", "Exit intent"],
            ["scroll_percent", "Scroll depth"],
            ["dwell_seconds", "Time on page"],
            ...(cartTrigger ? [["cart_value", "Cart value (saved)"] as const] : []),
          ]}
          onChange={set("trigger")}
        />
        {(form.trigger === "scroll_percent" || form.trigger === "dwell_seconds") && (
          <Text
            label={form.trigger === "scroll_percent" ? "Scroll depth (%)" : "Seconds on page"}
            type="number"
            value={form.triggerValue}
            onChange={set("triggerValue")}
          />
        )}
      </div>
      <Toggle
        label="Capture leads with consent"
        checked={form.leadCapture}
        onChange={set("leadCapture")}
      />
      {form.leadCapture && (
        <div className="row">
          <Toggle label="Email" checked={form.email} onChange={set("email")} />
          <Toggle label="SMS" checked={form.sms} onChange={set("sms")} />
          <Text label="Consent text" value={form.consentText} onChange={set("consentText")} />
          <Text label="Submit label" value={form.submitLabel} onChange={set("submitLabel")} />
          <Text
            label="Webhook secret slot (optional)"
            placeholder="doppler:convert/campaigns-webhook"
            value={form.slotRef}
            onChange={set("slotRef")}
          />
        </div>
      )}
    </>
  );
}

export const placementKinds = [
  ["promo_bar", "Promo bar"],
  ["promo_overlay", "Overlay"],
] as const;

/** The answers of a choice survey, shared by the guided builder and the focused survey editor. */
export function OptionRows({
  rows,
  onChange,
}: {
  rows: readonly OptionRow[];
  onChange: (rows: readonly OptionRow[]) => void;
}) {
  return (
    <fieldset className="option-rows">
      <legend>Options</legend>
      <p className="muted">
        Keys stay fixed so recorded answers keep matching. Labels can change at any time.
      </p>
      {rows.map((row, index) => (
        <div className="row" key={row.key ?? `new-${index}`}>
          <Text
            label={`Option ${index + 1}`}
            value={row.label}
            onChange={(label) => onChange(rows.with(index, { ...row, label }))}
          />
          {row.key ? <Badge>{row.key}</Badge> : <span className="muted">New option</span>}
          <Button
            variant="secondary"
            aria-label={`Remove option ${row.label || index + 1}`}
            onClick={() => onChange(rows.toSpliced(index, 1))}
          >
            Remove
          </Button>
        </div>
      ))}
      <Button
        variant="secondary"
        disabled={rows.length >= 20}
        onClick={() => onChange([...rows, { label: "" }])}
      >
        + Add option
      </Button>
    </fieldset>
  );
}
