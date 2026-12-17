export interface GiftMessageConfig {
  maxLength?: number | undefined;
}

/** The limit uses UTF-16 code units, matching an input's maxLength. */
export function validateGiftMessage(message: string, { maxLength = 250 }: GiftMessageConfig = {}) {
  if (!Number.isSafeInteger(maxLength) || maxLength < 0) throw new RangeError("Invalid maxLength");
  const value = message.trim().replace(/\s+/gu, " ");
  const error =
    value.length > maxLength ? "too_long" : /[<>]|\p{Cc}/u.test(value) ? "invalid_text" : null;
  return { value, valid: !error, error, maxLength } as const;
}

export interface DeliveryDateConfig {
  todayIso: string;
  minLeadTimeDays?: number | undefined;
  blackoutDates?: readonly string[] | undefined;
  /** Sunday is 0 and Saturday is 6. */
  blackoutWeekdays?: readonly number[] | undefined;
}

// UTC midnight keeps calendar arithmetic independent of time zone and DST.
function parseDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return null;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value) ? date : null;
}

export function validateDeliveryDate(value: string, config: DeliveryDateConfig) {
  const { todayIso, minLeadTimeDays = 0, blackoutDates, blackoutWeekdays } = config;
  const today = parseDate(todayIso);
  if (!today || !Number.isSafeInteger(minLeadTimeDays) || minLeadTimeDays < 0)
    throw new RangeError("Invalid delivery date or lead time");
  if (
    blackoutDates?.some((day) => !parseDate(day)) ||
    blackoutWeekdays?.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
  )
    throw new RangeError("Invalid blackout day");
  today.setUTCDate(today.getUTCDate() + minLeadTimeDays);
  if (!Number.isFinite(today.getTime()) || today.getUTCFullYear() > 9999)
    throw new RangeError("Lead time exceeds date range");
  const minDate = today.toISOString().slice(0, 10);
  const date = parseDate(value);
  const error = !date
    ? "invalid_date"
    : value < minDate
      ? "too_early"
      : blackoutDates?.includes(value) || blackoutWeekdays?.includes(date.getUTCDay())
        ? "blackout"
        : null;
  return { value, valid: !error, error, minDate } as const;
}
