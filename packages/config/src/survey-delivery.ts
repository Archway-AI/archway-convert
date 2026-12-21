/**
 * What Archway Commerce accepts in a survey. The API builds survey cards with these rules and the admin
 * previews with them, so the two cannot drift. Browser-safe: this module imports nothing.
 */

export const COMMERCE_SURVEY_IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const COMMERCE_SURVEY_PROMPT_LIMIT = 200;
export const COMMERCE_SURVEY_LABEL_LIMIT = 100;
/** The most named options a survey card lists, and the most answers it lets a shopper pick. */
export const COMMERCE_MAX_SURVEY_OPTIONS = 20;
const COMMERCE_MIN_SURVEY_OPTIONS = 2;
/** The answer key the synthetic write-in choice records. */
export const OTHER_OPTION_KEY = "other";

/** C0, DEL, C1, LS, PS, and markup brackets. Format characters stay legal so emoji ZWJ sequences render. */
const DISALLOWED_PLAIN_CHAR_RE = /[\p{Cc}\u2028\u2029<>]/u;
/** Survey text also refuses invisible format characters: Bidi overrides, zero-width spaces, soft hyphens. */
const DISALLOWED_SURVEY_CHAR_RE = /\p{Cf}/u;
/**
 * An executable `javascript:` or `vbscript:` scheme even with nothing after the colon, an RFC 3986 scheme immediately
 * followed by a non-space (`https://x`, `sms:1`, `geo:1,2`), a protocol-relative `//host`, or a bare `www.` host:
 * survey copy never carries a link. Prose such as `Note: pick one` or `10:30` passes.
 */
const SURVEY_URL_RE = /(?:javascript|vbscript):|[a-z][a-z0-9+.-]{1,15}:\S|\/\/\S|\bwww\.\S/i;

/** A Commerce-safe identifier that can never name an `Object.prototype` member. */
export function isCommerceSurveyIdentifier(value: string): boolean {
  return COMMERCE_SURVEY_IDENTIFIER_RE.test(value) && !Object.hasOwn(Object.prototype, value);
}

/** Trimmed text of at most `limit` code points, or undefined when Commerce would refuse it. */
export function toCommercePlain(value: string, limit: number): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0 || DISALLOWED_PLAIN_CHAR_RE.test(trimmed)) return undefined;
  if ([...trimmed].length > limit) return undefined;
  return trimmed;
}

/** `toCommercePlain` that also refuses invisible characters and links. */
export function toCommerceSurveyText(value: string, limit: number): string | undefined {
  const plain = toCommercePlain(value, limit);
  if (plain === undefined || DISALLOWED_SURVEY_CHAR_RE.test(plain) || SURVEY_URL_RE.test(plain)) {
    return undefined;
  }
  return plain;
}

export interface CommerceSurveyOption {
  readonly key: string;
  readonly label: string;
}

export interface CommerceSurveyChoices {
  /** The options Commerce lists, with sanitized labels, in the order given. */
  readonly namedOptions: readonly CommerceSurveyOption[];
  /** The write-in label. Undefined without a write-in choice, or when Commerce uses its own default. */
  readonly otherLabel: string | undefined;
  /** The options Commerce leaves out, as given. */
  readonly droppedOptions: readonly CommerceSurveyOption[];
  /** The most answers a shopper can pick, counting the write-in choice. */
  readonly selectableCount: number;
  /** Whether enough named options remain. Commerce drops the whole survey otherwise. */
  readonly deliverable: boolean;
}

/**
 * With `allowOther`, the `"other"` key belongs to the write-in choice, so a configured `"other"` option is never listed
 * twice; its label stands in for a missing `otherLabel`.
 */
export function resolveCommerceSurveyChoiceOptions(
  options: readonly CommerceSurveyOption[],
  allowOther: boolean,
  otherLabel: string | undefined,
): CommerceSurveyChoices {
  let configuredOtherLabel: string | undefined;
  const named = new Map<string, string>();
  const droppedOptions: CommerceSurveyOption[] = [];
  for (const option of options) {
    if (allowOther && option.key === OTHER_OPTION_KEY) {
      configuredOtherLabel ??= toCommerceSurveyText(option.label, COMMERCE_SURVEY_LABEL_LIMIT);
      continue;
    }
    const label = toCommerceSurveyText(option.label, COMMERCE_SURVEY_LABEL_LIMIT);
    if (
      named.size === COMMERCE_MAX_SURVEY_OPTIONS ||
      !isCommerceSurveyIdentifier(option.key) ||
      label === undefined ||
      named.has(option.key)
    ) {
      droppedOptions.push(option);
      continue;
    }
    named.set(option.key, label);
  }
  let writeInLabel: string | undefined;
  if (allowOther) {
    writeInLabel =
      otherLabel !== undefined
        ? toCommerceSurveyText(otherLabel, COMMERCE_SURVEY_LABEL_LIMIT)
        : configuredOtherLabel;
  }
  return {
    namedOptions: [...named].map(([key, label]) => ({ key, label })),
    otherLabel: writeInLabel,
    droppedOptions,
    selectableCount: Math.min(named.size + (allowOther ? 1 : 0), COMMERCE_MAX_SURVEY_OPTIONS),
    deliverable: named.size >= COMMERCE_MIN_SURVEY_OPTIONS,
  };
}
