import { z } from "zod";
import { PromoPlacementSchema } from "../schema.ts";
import {
  auditRawExport,
  countryList,
  currencyOf,
  finishImport,
  ImportContext,
  ImportInputError,
  inputIssues,
  inRange,
  keepValid,
  safeLabel,
  toMinorUnits,
  type ImportMigrationResult,
  type ImportOptions,
  type PromoInput,
} from "./core.ts";

const Id = z.union([z.string().min(1), z.number().int()]).transform(String);
const Money = z.union([
  z.number().nonnegative(),
  z
    .string()
    .regex(/^\d+(?:\.\d+)?$/)
    .transform(Number),
]);

const TargetingSchema = z
  .looseObject({
    pathPrefixes: z.array(z.string()).optional(),
    excludePaths: z.array(z.string()).optional(),
    countries: z.array(z.string()).optional(),
    devices: z.array(z.string()).optional(),
  })
  .optional();

const CtaSchema = z
  .looseObject({ label: z.string().optional(), url: z.string().optional() })
  .optional();

const BarSchema = z.looseObject({
  id: Id,
  name: z.string().optional(),
  enabled: z.boolean().optional(),
  messages: z.array(z.string()).optional(),
  message: z.string().optional(),
  freeShipping: z
    .looseObject({ threshold: Money, completedMessage: z.string().optional() })
    .optional(),
  countdown: z
    .looseObject({
      endsAt: z.string().optional(),
      durationMinutes: z.number().optional(),
      message: z.string().optional(),
      expiredMessage: z.string().optional(),
      onExpire: z.string().optional(),
    })
    .optional(),
  cta: CtaSchema,
  dismissible: z.boolean().optional(),
  targeting: TargetingSchema,
});

const PopupSchema = z.looseObject({
  id: Id,
  type: z.string().default("popup"),
  name: z.string().optional(),
  enabled: z.boolean().optional(),
  headline: z.string().optional(),
  body: z.string().optional(),
  badge: z.string().optional(),
  triggers: z
    .array(
      z.looseObject({
        type: z.string(),
        percent: z.number().optional(),
        seconds: z.number().optional(),
        min: Money.optional(),
        max: Money.optional(),
      }),
    )
    .default([]),
  frequency: z
    .looseObject({
      cooldownHours: z.number().optional(),
      maxViews: z.number().optional(),
      hideAfterSubscribe: z.boolean().optional(),
    })
    .optional(),
  form: z
    .looseObject({
      fields: z.array(z.string()).default([]),
      consentText: z.string().optional(),
      submitLabel: z.string().optional(),
      privacyUrl: z.string().optional(),
    })
    .optional(),
  coupon: z
    .looseObject({
      code: z.string().optional(),
      label: z.string().optional(),
      autoApply: z.boolean().optional(),
    })
    .optional(),
  cta: CtaSchema,
  targeting: TargetingSchema,
});

const PopConvertExportSchema = z.looseObject({
  store: z.looseObject({ currency: z.string().optional() }).optional(),
  bars: z.array(BarSchema).default([]),
  popups: z.array(PopupSchema).default([]),
  integrations: z.record(z.string(), z.unknown()).optional(),
});

type Bar = z.output<typeof BarSchema>;
type Popup = z.output<typeof PopupSchema>;
type Trigger = z.output<typeof PopupSchema>["triggers"][number];
type BarInput = Extract<PromoInput, { kind: "promo_bar" }>;
type OverlayInput = Extract<PromoInput, { kind: "promo_overlay" }>;

const DEFAULT_CONSENT =
  "I agree to receive marketing messages. Consent is not a condition of purchase. Reply STOP or unsubscribe at any time.";

/** Maps a Pop Convert export (smart bars, popups) to Convert promo placements plus a migration gap report. */
export function importPopConvertExport(
  raw: unknown,
  options: ImportOptions = {},
): ImportMigrationResult {
  const parsed = PopConvertExportSchema.safeParse(raw);
  if (!parsed.success) throw new ImportInputError("pop-convert", inputIssues(parsed.error));
  const data = parsed.data;
  const ctx = new ImportContext("pop-convert", "popconvert");
  auditRawExport(ctx, raw);
  const currencyCode = currencyOf("pop-convert", data.store?.currency, options);

  const promos: PromoInput[] = [];
  data.bars.forEach((bar, i) => {
    const at = `$.bars[${i}]`;
    const mapped = mapBar(ctx, bar, at, currencyCode);
    if (mapped && keepValid(ctx, PromoPlacementSchema, mapped, at)) promos.push(mapped);
  });
  data.popups.forEach((popup, i) => {
    const at = `$.popups[${i}]`;
    const mapped = mapPopup(ctx, popup, at, currencyCode);
    if (mapped && keepValid(ctx, PromoPlacementSchema, mapped, at)) promos.push(mapped);
  });

  for (const provider of Object.keys(data.integrations ?? {}).toSorted()) {
    ctx.unmapped(
      `Pop Convert ${safeLabel(provider)} integration`,
      `$.integrations.${provider}`,
      "reconnect the ESP through a campaignsWebhookSlotRef secret reference; its tokens were not imported",
    );
  }

  return finishImport(
    ctx,
    { rulesets: [], blocks: [], surveys: [], promoPlacements: promos },
    options,
  );
}

function mapBar(
  ctx: ImportContext,
  bar: Bar,
  path: string,
  currencyCode: string,
): BarInput | undefined {
  const sources = bar.messages ?? (bar.message === undefined ? [] : [bar.message]);
  const messages = sources
    .slice(0, 20)
    .map((m, i) => ctx.text(m, `${path}.messages[${i}]`, 500))
    .filter((m): m is string => m !== undefined && m !== "[redacted]");
  if (messages.length === 0) {
    ctx.warn("dropped", path, "Bar has no usable message");
    return undefined;
  }
  const completedMessage = ctx.text(
    bar.freeShipping?.completedMessage,
    `${path}.freeShipping.completedMessage`,
    500,
  );
  const targeting = mapTargeting(ctx, bar.targeting, `${path}.targeting`);
  const countdown = mapCountdown(ctx, bar.countdown, `${path}.countdown`);
  return {
    kind: "promo_bar",
    key: ctx.key("promo", "bar", bar.name ?? bar.id),
    enabled: bar.enabled ?? true,
    messages,
    ...(bar.freeShipping
      ? {
          freeShippingThresholdCents: toMinorUnits(bar.freeShipping.threshold, currencyCode),
          currencyCode,
        }
      : {}),
    ...(completedMessage ? { completedMessage } : {}),
    ...(bar.dismissible !== undefined ? { dismissible: bar.dismissible } : {}),
    ...cta(ctx, bar.cta, `${path}.cta`),
    ...(countdown ? { countdown } : {}),
    ...(targeting
      ? {
          targeting: {
            ...targeting.common,
            ...(targeting.include ? { pathPrefixes: targeting.include } : {}),
          },
        }
      : {}),
  };
}

function mapCountdown(
  ctx: ImportContext,
  countdown: Bar["countdown"],
  path: string,
): BarInput["countdown"] {
  if (!countdown) return undefined;
  const message = ctx.text(countdown.message, `${path}.message`, 200);
  const expiredMessage = ctx.text(countdown.expiredMessage, `${path}.expiredMessage`, 200);
  const copy = {
    ...(message ? { message } : {}),
    ...(expiredMessage ? { expiredMessage } : {}),
    onExpire:
      countdown.onExpire === "show_message" && expiredMessage ? "show_expired_message" : "hide",
  } as const;
  if (countdown.endsAt !== undefined) {
    const ms = Date.parse(countdown.endsAt);
    if (/(?:Z|[+-]\d{2}:\d{2})$/.test(countdown.endsAt) && Number.isFinite(ms)) {
      return { ...copy, mode: "fixed", endsAtIso: new Date(ms).toISOString() };
    }
    ctx.warn("dropped", `${path}.endsAt`, "Countdown end needs an ISO date-time with a time zone");
    return undefined;
  }
  const seconds = Math.round((countdown.durationMinutes ?? 0) * 60);
  if (inRange(seconds, 1, 604800)) return { ...copy, mode: "evergreen", durationSeconds: seconds };
  ctx.warn("dropped", path, "Countdown needs an end time or a duration up to 7 days");
  return undefined;
}

function mapPopup(
  ctx: ImportContext,
  popup: Popup,
  path: string,
  currencyCode: string,
): OverlayInput | undefined {
  if (popup.type === "spin_wheel" || popup.type === "spin_to_win") {
    ctx.unmapped("Pop Convert Spin-to-Win wheel", path, "Convert has no gamified discount wheel");
    return undefined;
  }
  const triggers = popup.triggers.flatMap((t, i) =>
    mapTrigger(ctx, t, `${path}.triggers[${i}]`, currencyCode),
  );
  if (triggers.length === 0) {
    ctx.warn("dropped", path, "Popup has no trigger Convert supports");
    return undefined;
  }
  const heading = ctx.text(popup.headline, `${path}.headline`, 200, popup.name ?? "Special offer");
  const body = ctx.text(popup.body, `${path}.body`, 2000);
  const badge = ctx.text(popup.badge, `${path}.badge`, 200);
  const frequency = popup.frequency && {
    ...(inRange(popup.frequency.cooldownHours, 0, Number.MAX_SAFE_INTEGER)
      ? { cooldownHours: popup.frequency.cooldownHours }
      : {}),
    ...(Number.isInteger(popup.frequency.maxViews) && popup.frequency.maxViews! > 0
      ? { maxImpressions: popup.frequency.maxViews }
      : {}),
    ...(popup.frequency.hideAfterSubscribe !== undefined
      ? { suppressAfterConversion: popup.frequency.hideAfterSubscribe }
      : {}),
  };
  const leadCapture = mapLeadCapture(ctx, popup.form, `${path}.form`);
  const couponCode = ctx.text(popup.coupon?.code, `${path}.coupon.code`, 64);
  const couponLabel = ctx.text(popup.coupon?.label, `${path}.coupon.label`, 160);
  const targeting = mapTargeting(ctx, popup.targeting, `${path}.targeting`);
  return {
    kind: "promo_overlay",
    key: ctx.key("promo", "popup", popup.name ?? popup.id),
    enabled: popup.enabled ?? true,
    heading: heading ?? "Special offer",
    ...(body ? { body } : {}),
    ...(badge ? { badge } : {}),
    triggers: triggers.slice(0, 10),
    ...(frequency && Object.keys(frequency).length > 0 ? { frequency } : {}),
    ...(leadCapture ? { leadCapture } : {}),
    ...(couponCode && couponCode !== "[redacted]"
      ? {
          incentive: {
            couponCode,
            ...(couponLabel ? { label: couponLabel } : {}),
            ...(popup.coupon?.autoApply !== undefined ? { autoApply: popup.coupon.autoApply } : {}),
          },
        }
      : {}),
    ...cta(ctx, popup.cta, `${path}.cta`),
    ...(targeting
      ? {
          targeting: {
            ...targeting.common,
            ...(targeting.include ? { includePathPrefixes: targeting.include } : {}),
          },
        }
      : {}),
  };
}

function mapTrigger(
  ctx: ImportContext,
  t: Trigger,
  path: string,
  currencyCode: string,
): OverlayInput["triggers"] {
  switch (t.type) {
    case "exit_intent":
      return [{ type: "exit_intent" }];
    case "scroll":
    case "scroll_percent":
      if (inRange(t.percent, 1, 100) && Number.isInteger(t.percent)) {
        return [{ type: "scroll_percent", minPercent: t.percent }];
      }
      break;
    case "time_on_page":
    case "delay":
      if (inRange(t.seconds, 0, 3600)) {
        return [{ type: "dwell_seconds", minSeconds: Math.round(t.seconds) }];
      }
      break;
    case "cart_value": {
      const min = t.min === undefined ? undefined : toMinorUnits(t.min, currencyCode);
      const max = t.max === undefined ? undefined : toMinorUnits(t.max, currencyCode);
      if (
        (min !== undefined || max !== undefined) &&
        (min === undefined || max === undefined || min <= max)
      ) {
        return [
          {
            type: "cart_value",
            ...(min !== undefined ? { minCents: min } : {}),
            ...(max !== undefined ? { maxCents: max } : {}),
          },
        ];
      }
      break;
    }
    default:
      ctx.warn("unsupported", path, `Trigger "${safeLabel(t.type)}" has no Convert equivalent`);
      return [];
  }
  ctx.warn("dropped", path, `Trigger "${safeLabel(t.type)}" has an out-of-range value`);
  return [];
}

function mapLeadCapture(
  ctx: ImportContext,
  form: Popup["form"],
  path: string,
): OverlayInput["leadCapture"] {
  if (!form) return undefined;
  const channels = [
    ...new Set(
      form.fields.flatMap((f) =>
        f === "email" ? ["email" as const] : f === "phone" || f === "sms" ? ["sms" as const] : [],
      ),
    ),
  ];
  const other = form.fields.filter((f) => !["email", "phone", "sms"].includes(f));
  if (other.length > 0) {
    ctx.warn(
      "dropped",
      `${path}.fields`,
      `Convert captures email and SMS only; dropped ${other.length} other field(s)`,
    );
  }
  if (channels.length === 0) return undefined;
  const consentText = ctx.text(form.consentText, `${path}.consentText`, 2000);
  if (!consentText) {
    ctx.warn(
      "approximated",
      `${path}.consentText`,
      "No consent text in the export; used a default that needs legal review",
    );
  }
  const submitLabel = ctx.text(form.submitLabel, `${path}.submitLabel`, 200);
  const privacy = href(ctx, form.privacyUrl, `${path}.privacyUrl`);
  return {
    channels,
    consentRequired: true,
    consentText: consentText ?? DEFAULT_CONSENT,
    ...(submitLabel ? { submitLabel } : {}),
    ...(privacy ? { privacyPolicyHref: privacy } : {}),
  };
}

function mapTargeting(ctx: ImportContext, t: z.output<typeof TargetingSchema>, path: string) {
  if (!t) return undefined;
  const include = paths(ctx, t.pathPrefixes, `${path}.pathPrefixes`);
  const suppress = paths(ctx, t.excludePaths, `${path}.excludePaths`);
  const countries = countryList(t.countries);
  const devices = [
    ...new Set(
      (t.devices ?? []).map((d) => d.trim().toLowerCase()).filter((d) => /^[a-z]{1,32}$/.test(d)),
    ),
  ];
  const common = {
    ...(countries ? { countries } : {}),
    ...(devices.length > 0 ? { devices: devices.slice(0, 20) } : {}),
    ...(suppress ? { suppressOnPaths: suppress } : {}),
  };
  if (!include && Object.keys(common).length === 0) return undefined;
  return { common, include };
}

function paths(ctx: ImportContext, values: readonly string[] | undefined, path: string) {
  const out = (values ?? []).filter((p, i) => {
    const ok =
      /^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/.test(p) &&
      !/(?:^|\/)\.\.(?:\/|$)/.test(p) &&
      !/%2f/i.test(p);
    if (!ok)
      ctx.warn("dropped", `${path}[${i}]`, "Path must be a plain absolute path without a query");
    return ok;
  });
  return out.length > 0 ? [...new Set(out)].slice(0, 100) : undefined;
}

function cta(ctx: ImportContext, value: Popup["cta"], path: string) {
  const ctaLabel = ctx.text(value?.label, `${path}.label`, 200);
  const ctaHref = href(ctx, value?.url, `${path}.url`);
  return { ...(ctaLabel ? { ctaLabel } : {}), ...(ctaHref ? { ctaHref } : {}) };
}

function href(ctx: ImportContext, url: string | undefined, path: string): string | undefined {
  if (url === undefined) return undefined;
  const value = url.trim();
  const relative = /^\/(?!\/)[^\s<>"'\\]*$/.test(value) && !/(?:^|\/)\.\.(?:\/|$)/.test(value);
  let absolute = false;
  if (/^https:\/\//i.test(value) && URL.canParse(value)) {
    const parsed = new URL(value);
    absolute = !parsed.username && !parsed.password && parsed.hostname.includes(".");
  }
  if ((relative || absolute) && ctx.text(value, path, 2048) === value) return value;
  ctx.warn("dropped", path, "Link must be a relative path or a public HTTPS URL");
  return undefined;
}
