import { fail, failed, KEY_RE, plain, wholeNumber, type Failure, type Json } from "./promo-builder";

/** One text setting of a form. A blank optional one is left out of the entry. */
export interface TextRule<F> {
  readonly field: { [K in keyof F]-?: F[K] extends string ? K : never }[keyof F] & string;
  readonly optional?: true;
  /** The value to save, or why the text cannot be saved. */
  readonly read: (value: string) => unknown;
}

export const text = (label: string, max: number) => (value: string) => plain(value, label, max);
export const whole = (label: string, min: number, max: number) => (value: string) =>
  wholeNumber(value, label, min, max);
/** Reads the key of another entry, such as a ruleset. */
export const keyOf = (missing: string) => (value: string) =>
  KEY_RE.test(value) ? value : fail(missing);

export const RULESET_RULE = {
  field: "rulesetKey",
  optional: true,
  read: keyOf("Choose a ruleset from the list."),
} as const;

/** Copies text settings onto `entry`. One that still reads as `initial` keeps its saved value. */
export function applyText<F extends object>(
  entry: Json,
  rules: readonly TextRule<F>[],
  form: F,
  initial: F | undefined,
): Failure | null {
  for (const { field, optional, read } of rules) {
    const value = form[field as keyof F] as string;
    if (initial && value === initial[field as keyof F]) continue;
    if (optional && !value.trim()) {
      delete entry[field];
      continue;
    }
    const result = read(value);
    if (failed(result)) return result;
    entry[field] = result;
  }
  return null;
}
