"use client";
import { useState } from "react";

import { Button, Disclosure, Input, SelectField, Switch } from "@archwayai/ui/ui";
import { formatSlot, POST_PURCHASE_SLOT } from "../../slots";
import {
  COMMERCE_SURVEY_LABEL_LIMIT,
  isCommerceSurveyIdentifier,
  toCommerceSurveyText,
} from "@archwayai/convert-config/survey-delivery";
import { moveItem } from "../reorder";
import { ReorderHandle } from "../reorder-handle";
import { X } from "lucide-react";
import type { PromoForm } from "./promo-builder";
import { ANSWER_LENGTH, type OptionRow } from "./survey-builder";

export function Text({
  label,
  value,
  onChange,
  type = "text",
  disabled,
  placeholder,
  invalid,
  error,
  currency,
  prefix,
}: {
  prefix?: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: "text" | "number" | "datetime-local";
  disabled?: boolean;
  placeholder?: string;
  invalid?: boolean;
  error?: string | undefined;
  currency?: string | undefined;
}) {
  const symbol = currency
    ? new Intl.NumberFormat("en-US", {
        style: "currency",
        currency,
        currencyDisplay: "narrowSymbol",
      })
        .formatToParts(0)
        .find((part) => part.type === "currency")?.value
    : undefined;
  const input = (
    <Input
      disabled={disabled}
      aria-label={prefix ? label : undefined}
      aria-invalid={error ? true : invalid}
      type={type}
      step={type === "number" ? "any" : undefined}
      spellCheck={false}
      value={value}
      placeholder={placeholder}
      onChange={(event) => onChange(event.target.value)}
    />
  );
  return (
    <label>
      <span>{label}</span>
      {prefix ? (
        <span className="path-input">
          <span aria-hidden="true">{prefix}</span>
          {input}
        </span>
      ) : currency ? (
        <span className="money-input" data-wide={symbol && symbol.length >= 3}>
          <span aria-hidden="true">{symbol}</span>
          {input}
        </span>
      ) : (
        input
      )}
      {error && (
        <small role="alert" className="field-error">
          {error}
        </small>
      )}
    </label>
  );
}

export function PlacementSlot({
  cart = false,
  allowCustom = false,
  slots,
  value,
  onChange,
}: {
  value: string;
  slots: readonly string[];
  cart?: boolean;
  allowCustom?: boolean;
  onChange: (slot: string) => void;
}) {
  const [custom, setCustom] = useState(false);
  const choices = [...new Set([value, ...slots])].map(
    (slot) =>
      [
        slot,
        cart && slot === "before_total"
          ? "Smart Cart drawer"
          : slot === "thank_you_after_details"
            ? "After order details"
            : slot === POST_PURCHASE_SLOT
              ? "After payment"
              : formatSlot(slot),
      ] as const,
  );
  const extra = ":custom:";
  return (
    <div className="placement-choice">
      <Choice
        label="Placement"
        value={custom ? extra : value}
        onChange={(next) => {
          setCustom(next === extra);
          if (next !== extra) onChange(next);
        }}
        options={allowCustom ? [...choices, [extra, "Custom placement"]] : choices}
      />
      {custom && <Text label="Placement slot" value={value} onChange={onChange} />}
    </div>
  );
}

export function Choice<T extends string>({
  displayLabel,
  disabled = false,
  error,
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  displayLabel?: string;
  value: T;
  disabled?: boolean;
  error?: string | undefined;
  options: readonly (readonly [T, string])[];
  onChange: (value: T) => void;
}) {
  return (
    <label data-empty={!value || value === "none" || undefined}>
      <span>{displayLabel ?? label}</span>
      <SelectField
        disabled={disabled}
        aria-label={label}
        value={"v" + value}
        options={options.map(([id, text]) => ({ value: "v" + id, label: text }))}
        onValueChange={(selected) => {
          const option = options.find(([id]) => "v" + id === selected);
          if (option) onChange(option[0]);
        }}
      />
      {error && (
        <small role="alert" className="field-error">
          {error}
        </small>
      )}
    </label>
  );
}

export function Toggle({
  disabled = false,
  label,
  checked,
  onChange,
}: {
  label: string;
  disabled?: boolean;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <Switch disabled={disabled} aria-label={label} checked={checked} onCheckedChange={onChange} />
      {label === "On" || label === "Off" ? <span className="sr-only">{label}</span> : label}
    </label>
  );
}

export type SetField<T> = <K extends keyof T>(key: K) => (value: T[K]) => void;

function PromoAppearanceFields({ form, set }: { form: PromoForm; set: SetField<PromoForm> }) {
  return (
    <Disclosure className="promo-style-fields" summary="Appearance" openOnError>
      <div className="row">
        <Text
          label="Background color"
          placeholder="#1c1917"
          value={form.styleBgColor}
          onChange={set("styleBgColor")}
        />
        <Text
          label="Text color"
          placeholder="#ffffff"
          value={form.styleTextColor}
          onChange={set("styleTextColor")}
        />
        <Text
          label="Accent color"
          placeholder="#d97706"
          value={form.styleAccentColor}
          onChange={set("styleAccentColor")}
        />
        <Text
          label="Accent text color"
          placeholder="#ffffff"
          value={form.styleAccentTextColor}
          onChange={set("styleAccentTextColor")}
        />
      </div>
      <div className="row">
        <Text
          label="Corner radius (px)"
          type="number"
          placeholder="0-32"
          value={form.styleBorderRadiusPx}
          onChange={set("styleBorderRadiusPx")}
        />
        <Text
          label="Image URL (HTTPS)"
          placeholder="https://cdn.example.com/promo.jpg"
          value={form.styleImageUrl}
          onChange={set("styleImageUrl")}
        />
      </div>
    </Disclosure>
  );
}

/** The promo settings shared by the guided builder and the focused promo editor. */
export function PromoFields({
  form,
  set,
  currency = "USD",
}: {
  form: PromoForm;
  set: SetField<PromoForm>;
  currency?: string;
}) {
  const bar = form.kind === "promo_bar";
  const threshold = form.freeShippingThreshold.trim();
  return bar ? (
    <>
      <div className="row">
        <Text
          label={threshold ? "Free shipping threshold" : "Free shipping threshold (optional)"}
          type="number"
          currency={currency}
          value={form.freeShippingThreshold}
          onChange={set("freeShippingThreshold")}
        />
        <Text
          label={threshold ? "Message below the threshold" : "Message"}
          error={!form.message.trim() ? "Enter a message." : undefined}
          value={form.message}
          onChange={set("message")}
        />
        <Text
          label="Second message (optional)"
          value={form.secondMessage}
          onChange={set("secondMessage")}
        />
        {form.countdown === "none" &&
          (form.secondMessage.trim().length > 0 || form.rotationSeconds.trim().length > 0) && (
            <Text
              label="Rotation (seconds)"
              type="number"
              placeholder="3-60"
              value={form.rotationSeconds}
              onChange={set("rotationSeconds")}
            />
          )}
        <Text
          label={threshold ? "Message when unlocked" : "Completed message (optional)"}
          value={form.completedMessage}
          onChange={set("completedMessage")}
        />
      </div>
    </>
  ) : (
    <>
      <div className="row">
        <Text label="Heading" value={form.heading} onChange={set("heading")} />
      </div>
      <Choice
        label="Sign up by"
        value={
          !form.leadCapture
            ? "none"
            : form.email && form.sms
              ? form.twoStepCapture
                ? "two-step"
                : "either"
              : form.sms
                ? "sms"
                : "email"
        }
        options={[
          ["none", "No sign-up"],
          ["email", "Email"],
          ["sms", "SMS"],
          ["either", "Email or SMS"],
          ["two-step", "Email, then SMS"],
        ]}
        onChange={(method) => {
          set("leadCapture")(method !== "none");
          set("email")(method !== "sms" && method !== "none");
          set("sms")(method !== "email" && method !== "none");
          set("twoStepCapture")(method === "two-step");
        }}
      />
      <Text
        label="Teaser label (optional)"
        placeholder="Get 15% off"
        value={form.teaserLabel}
        onChange={set("teaserLabel")}
      />
      {form.leadCapture && (
        <div className="row">
          <Text label="Consent text" value={form.consentText} onChange={set("consentText")} />
          <Text label="Button label" value={form.submitLabel} onChange={set("submitLabel")} />
        </div>
      )}
    </>
  );
}

export function PromoTriggerFields({
  form,
  set,
  cartTrigger,
}: {
  form: PromoForm;
  set: SetField<PromoForm>;
  /** The saved placement opens on cart value, which only Source JSON can edit. */
  cartTrigger: boolean;
}) {
  return (
    <div className="row">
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
  showKeys = true,
}: {
  rows: readonly OptionRow[];
  onChange: (rows: readonly OptionRow[]) => void;
  showKeys?: boolean;
}) {
  return (
    <fieldset className="option-rows survey-answers">
      <legend className="sr-only">Answers</legend>
      {rows.map((row, index) => (
        <div className="answer-edit-row" key={row.key ?? `new-${index}`}>
          <ReorderHandle
            item="answer"
            index={index}
            count={rows.length}
            onMove={(from, to) => onChange(moveItem(rows, from, to))}
          />
          <Text
            label={`Option ${index + 1}`}
            value={row.label}
            onChange={(label) => onChange(rows.with(index, { ...row, label }))}
          />
          <Button
            variant="ghost"
            aria-label={`Remove option ${row.label || index + 1}`}
            onClick={() => onChange(rows.toSpliced(index, 1))}
          >
            <X size={14} />
          </Button>
          {row.label.trim().length > ANSWER_LENGTH ? (
            <p className="warning" role="status" style={{ gridColumn: "1 / -1" }}>
              Shorten this answer to {ANSWER_LENGTH} characters.
            </p>
          ) : (
            row.label.trim() &&
            (!toCommerceSurveyText(row.label, COMMERCE_SURVEY_LABEL_LIMIT) ||
              (row.key && !isCommerceSurveyIdentifier(row.key))) && (
              <p className="warning" role="status" style={{ gridColumn: "1 / -1" }}>
                Commerce skips this answer. Remove links or markup and use a valid answer key of up
                to 64 characters.
              </p>
            )
          )}
        </div>
      ))}
      <Button
        variant="secondary"
        disabled={rows.length >= 20}
        onClick={() => onChange([...rows, { label: "" }])}
      >
        Add answer
      </Button>
      {showKeys && rows.some(({ key }) => key) && (
        <Disclosure className="technical" summary="Answer keys">
          <SurveyAnswerKeys rows={rows} />
        </Disclosure>
      )}
    </fieldset>
  );
}

export function SurveyAnswerKeys({ rows }: { rows: readonly OptionRow[] }) {
  if (!rows.some(({ key }) => key)) return null;
  return (
    <>
      <p>Keys stay fixed so recorded answers keep matching. Labels can change at any time.</p>
      <ul>
        {rows.map(
          ({ key }, index) =>
            key && (
              <li key={key}>
                Answer {index + 1}: <code>{key}</code>
              </li>
            ),
        )}
      </ul>
    </>
  );
}

export function CountdownFields({ form, set }: { form: PromoForm; set: SetField<PromoForm> }) {
  const [editingEnd, setEditingEnd] = useState(false);
  const date = new Date(form.endsAt + "Z");
  const end =
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 16) === form.endsAt
      ? new Intl.DateTimeFormat("en-GB", {
          day: "numeric",
          month: "short",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          timeZone: "UTC",
        }).format(date)
      : form.endsAt.replace("T", " ");
  const seconds = Math.round(Number(form.durationHours) * 3600);
  const valid = seconds >= 1 && seconds <= 604800;
  if (form.countdown === "none")
    return (
      <Choice
        label="Countdown"
        value={form.countdown}
        options={[
          ["none", "None"],
          ["fixed", "Fixed end"],
          ["evergreen", "Visitor window"],
        ]}
        onChange={set("countdown")}
      />
    );
  return (
    <div className="countdown-columns">
      <fieldset>
        <legend>Fixed end</legend>
        <Choice
          label="Countdown"
          value={form.countdown === "fixed" ? "fixed" : "none"}
          options={[
            ["none", "None"],
            ["fixed", "Fixed end"],
          ]}
          onChange={set("countdown")}
        />
        <div onFocus={() => setEditingEnd(true)} onBlur={() => setEditingEnd(false)}>
          <Text
            label={`Ends at (${form.timeZone ?? "UTC"})`}
            disabled={form.countdown !== "fixed"}
            placeholder="YYYY-MM-DD HH:mm"
            value={editingEnd && form.countdown === "fixed" ? form.endsAt.replace("T", " ") : end}
            onChange={(v) => set("endsAt")(v.replace(" ", "T"))}
          />
        </div>
        <Text
          label="Rotation (seconds)"
          type="number"
          placeholder="3-60"
          value={form.rotationSeconds}
          onChange={set("rotationSeconds")}
        />
        {form.endsAt && (
          <div className="preview-bar">
            {form.message} · {end}
          </div>
        )}
      </fieldset>
      <fieldset>
        <legend>Visitor window</legend>
        <Choice
          label="Visitor countdown"
          displayLabel="Countdown"
          value={form.countdown === "evergreen" ? "evergreen" : "none"}
          options={[
            ["none", "None"],
            ["evergreen", "Visitor window"],
          ]}
          onChange={set("countdown")}
        />
        <Text
          label="Duration (hours)"
          disabled={form.countdown !== "evergreen"}
          error={
            form.countdown === "evergreen" && !valid
              ? form.durationHours.trim()
                ? "Use 1 second to 168 hours."
                : "Enter a duration."
              : undefined
          }
          value={form.durationHours}
          onChange={set("durationHours")}
        />
        {form.countdown === "evergreen" && (
          <div className="preview-bar">
            {form.message}
            {valid &&
              ` · ${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")} remaining`}
          </div>
        )}
      </fieldset>
    </div>
  );
}
export function PromoExtras({ form, set }: { form: PromoForm; set: SetField<PromoForm> }) {
  return (
    <>
      {form.kind === "promo_overlay" && form.leadCapture && (
        <Disclosure className="technical" summary="Webhook settings">
          <Text
            label="Webhook secret slot (optional)"
            placeholder="doppler:convert/campaigns-webhook"
            value={form.slotRef}
            onChange={set("slotRef")}
          />
        </Disclosure>
      )}
      <PromoAppearanceFields form={form} set={set} />
    </>
  );
}
