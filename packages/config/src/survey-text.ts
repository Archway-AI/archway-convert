import { scanForSecretsOrPii } from "./schema.ts";

// A phone number or card number is 7 to 19 digits, possibly split by spaces, dots, dashes, or parentheses.
const DIGIT_RUN_RE = /\+?\(?\d[\d\s().-]*\d/g;
const MIN_PII_DIGITS = 7;
const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

function hasPhoneOrCardNumber(text: string): boolean {
  for (const run of text.match(DIGIT_RUN_RE) ?? []) {
    if (run.replace(/\D/g, "").length >= MIN_PII_DIGITS) return true;
  }
  return false;
}

/**
 * The single survey free-text gate (submit, clarify, follow-up backfill). Free text is the customer's own
 * words: keep it unless it carries unsafe controls, an email, phone, card number, or secret.
 */
export function sanitizeSurveyFreeText(text: string | undefined | null): string | null {
  if (text === undefined || text === null) return null;
  return !CONTROL_CHARS_RE.test(text.replace(/[\r\n\t]/g, "")) &&
    scanForSecretsOrPii(text).length === 0 &&
    !hasPhoneOrCardNumber(text)
    ? text
    : null;
}
