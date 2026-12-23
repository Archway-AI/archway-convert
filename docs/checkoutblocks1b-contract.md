# CHECKOUTBLOCKS1B v1.1: Archway Commerce provider contract

CHECKOUTBLOCKS1B is the contract between Archway Commerce hosted pages and Archway Convert. Commerce asks Convert for
one content block per placement, renders it natively, and posts survey answers back. Version 1.1 adds post-purchase
surveys on the Thank-You page. Every 1.1 field is optional, so a 1.0 caller sees exactly the 1.0 behaviour.

| Route                                                       | Purpose                                  |
| ----------------------------------------------------------- | ---------------------------------------- |
| `POST /v1/checkout-blocks/commerce-render`                  | First deliverable block in the slot      |
| `POST /v1/checkout-blocks/commerce-render/blocks/:blockKey` | Only the named block, or nothing         |
| `POST /v1/surveys/commerce-submit`                          | Store a survey answer for an order       |
| `POST /v1/surveys/commerce-clarify`                         | Store the answer to a follow-up question |

## Authentication

All four routes share one scheme.

- Headers: `X-Archway-Client-Id` (required), `X-Archway-Org-Id` (required with a custom tenant resolver, otherwise it
  or `X-Archway-Tenant-Id` names the tenant), `X-Archway-Timestamp` (Unix seconds, required) and
  `X-Archway-Signature: v1=<64 lowercase hex characters>`, the HMAC-SHA256 of `<timestamp>.<raw body>`. The `v1=`
  prefix is mandatory: a bare hex digest, uppercase hex or any other version answers `401 invalid_signature`.
- The timestamp must fall inside the tolerance window (300 s by default).
- Body `orgId` and `clientId` must equal the verified headers, or the route answers `403 {"error":"tenant_mismatch"}`.
  `orgId` is compared as a UUID in any case, so `"ABCD…"` and `"abcd…"` name the same org. Without a custom resolver
  `orgId` must also equal the resolved tenant.
- The tenant that data is written to is always the one the signature resolved, never a body field.
- Every response is `Cache-Control: private, no-store`, errors and unsigned rejections included.
- The plain CHECKOUTBLOCKS1 signature (`/v1/surveys/submit` and friends) never authenticates these routes.

### Replay and retries

The replay guard binds `(method, path, resolved tenant, X-Archway-Timestamp, X-Archway-Signature)` for the tolerance
window. Resending the same signed bytes with the same timestamp inside that window answers
`401 {"error":"replayed_request"}`, even when the first attempt succeeded. A retry must therefore be signed again with a
fresh `X-Archway-Timestamp`. Retrying the same body that way is safe: both survey writes are idempotent.

Only a request that passes every authentication and tenant check claims its replay slot. A request refused with
`401` or with the pre-replay `403 tenant_mismatch` leaves the slot unclaimed, so the same signed bytes can still be
sent once with corrected headers.

### Response signatures

A response produced by a route handler carries `X-Archway-Timestamp` and
`X-Archway-Signature: v1=<64 lowercase hex characters>` (the same mandatory `v1=` prefix), the HMAC-SHA256 of `<timestamp>.<response body>` (an empty body for `204`). That covers `200`, `204`, and the handler's own
`400`, `403`, `404`, `429` and `500` answers. Commerce must verify it before rendering.

A request rejected before authentication completes is answered unsigned, still with `Cache-Control: private, no-store`:

| Status | Body                                                            | Cause                                                                     |
| ------ | --------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `400`  | `{"error":"invalid_request","issues":["$: body is not UTF-8"]}` | Body bytes are not UTF-8                                                  |
| `401`  | `{"error":"missing_tenant"}`                                    | No `X-Archway-Client-Id`, or no org or tenant header                      |
| `401`  | `{"error":"invalid_signature"}`                                 | Missing, malformed, stale or wrong timestamp or signature; unknown tenant |
| `401`  | `{"error":"replayed_request"}`                                  | The replay slot is already claimed                                        |
| `403`  | `{"error":"tenant_mismatch"}`                                   | Org, tenant or client headers disagree with each other or with the body   |
| `413`  | `{"error":"payload_too_large"}`                                 | Raw body over 256 KiB, refused before the signature is checked            |
| `429`  | `{"error":"rate_limited"}`                                      | Pre-authentication client IP bucket (survey routes only)                  |
| `500`  | `{"error":"internal_error"}`                                    | The tenant resolver or secret lookup failed                               |

### Rate limits

The two survey routes share the storefront survey limits with `/v1/surveys/submit`, `/clarify` and `/impression`:

- Before authentication, one bucket per client IP with ten times the tenant budget, so a shared NAT is not starved.
  Its `429` is unsigned.
- After authentication, one bucket per verified tenant and client IP. Its `429` comes from the handler and is signed.

Both answer `429 {"error":"rate_limited"}` with `Retry-After`. The render routes have no request rate limit; they are
bounded by the 800 ms render budget.

## Render

### Request

```json
{
  "orgId": "<tenant uuid>",
  "clientId": "app_convert_pilot",
  "slot": "thank_you_after_details",
  "cartToken": "<opaque cart token>",
  "cartLines": [
    {
      "productId": "gid://shopify/Product/1",
      "variantId": "gid://shopify/ProductVariant/1",
      "quantity": 1
    }
  ],
  "subtotal": "79.98",
  "countryCode": "US",
  "currencyCode": "USD",
  "orderId": "gid://shopify/Order/1001",
  "placementId": "blk_survey",
  "acceptedTypes": ["upsell_offer", "callout_banner", "control_holdout", "survey_card"]
}
```

The 1.1 fields:

- `orderId`: a numeric order id or order GID. Required for a `survey_card`. It also hides surveys the order already
  answered, records survey impressions, and stamps Thank-You experiment exposures with the order.
- `placementId`: a Commerce identifier (`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`). When it equals the key of any block
  configured for the tenant, the render is bound to that block, whether the block is enabled or disabled and whatever
  its surface or slot. A bound render that cannot deliver its block answers `204`. Only a value that names no
  configured block leaves normal slot order in place.
- `acceptedTypes`: the content types this placement can render. Non-empty, no duplicates, at most four. When omitted it
  is `["upsell_offer", "callout_banner", "control_holdout"]`, so a 1.0 caller never receives a `survey_card`.

`/blocks/:blockKey` binds the render to `blockKey` (a Convert key slug, `^[a-z0-9][a-z0-9_-]{0,127}$`) whether or
not it is configured in the slot. A malformed key answers
`400 {"error":"invalid_request","issues":["blockKey: invalid block key"]}`. The path key wins over `placementId`.

### Selection

Convert renders the slot, then walks its blocks in configured order and returns the first that passes every check:

1. Its type is in `acceptedTypes`.
2. When the render is bound, its block key is the bound key. A bound render never falls back to a sibling. When its
   block is disabled, configured in another slot, already answered or ineligible, it returns `204` instead of the
   next upsell in the slot, and records nothing.
3. It projects onto the Commerce shape below, and the encoded JSON is at most 16,384 bytes.

A `survey_card` additionally needs `slot` `thank_you_after_details`, an `orderId`, an enabled survey that this order has
not answered, and matching product and country targeting.

`200` returns one top-level content object. `204` means nothing applies and Commerce shows its configured fallback.
Convert also returns `204` when it misses its 800 ms render budget.

### Content objects

No content object carries a placement key (`id`, `slot`, `blockKey`, `tenantId` and the like) or a URL.

```ts
type CommerceContentBlock =
  | {
      type: "upsell_offer";
      heading: string; // <= 100 chars
      variantIds: string[]; // 1..3 variant GIDs
      ctaLabel: string; // <= 40 chars
      mode?: "new_checkout" | "one_click_order_amend"; // "one_click_order_amend" only on thank_you_after_details with orderId
      customAttributes?: { key: string; value: string }[]; // <= 5
      experiment?: { experimentId: string; variantKey: string };
    }
  | {
      type: "callout_banner";
      tone: "info" | "success" | "warning" | "neutral";
      title: string;
      body: string;
    }
  | { type: "control_holdout"; experiment?: { experimentId: string; variantKey: string } }
  | {
      type: "survey_card";
      surveyKey: string;
      prompt: string; // <= 200 chars
      questionType: "single_choice" | "multi_response" | "nps" | "date" | "open_ended";
      maxSelections?: number; // multi_response only, 1..options.length (+1 with allowOther)
      options?: { key: string; label: string }[]; // choice types only, 2..20, labels <= 100 chars, never "other" with allowOther
      allowOther?: true; // choice types only
      otherLabel?: string; // <= 100 chars, only with allowOther
      submitLabel: string; // "Submit"
    };
```

Every string is trimmed plain text: no control characters (C0, DEL, C1), no U+2028 or U+2029, and no `<` or `>`.
Upsell and banner copy may contain Unicode format characters (`Cf`), so emoji ZWJ sequences such as `👩‍💻` render.
Keys are Commerce identifiers.

Survey text (`prompt`, option labels and `otherLabel`) is stricter:

- No invisible format characters (Unicode `Cf`: Bidi overrides, zero-width spaces and joiners, soft hyphens). This
  also refuses emoji ZWJ sequences in survey text.
- No link, matched case-insensitively anywhere in the text by
  `/(?:javascript|vbscript):|[a-z][a-z0-9+.-]{1,15}:\S|\/\/\S|\bwww\.\S/i`: an executable `javascript:` or
  `vbscript:` scheme even when a space or the end of the text follows the colon (`javascript:`, `1javascript:`,
  `vbscript: x`), an RFC 3986 scheme of 2..16 characters followed directly by a non-space character (`https://example.org`, `javascript:alert(1)`, `data:text/html,x`, `mailto:a@b.com`,
  `tel:+1555`, `sms:12345`, `geo:42,42`), a protocol-relative `//host`, or a bare `www.` host. A colon followed by a
  space is prose and passes (`Your data: how often?`, `Note: pick one`), and so do times such as `10:30 AM`, because
  a scheme starts with a letter. Copy such as `Size:M` with no space after the colon is refused.

Projection drops what it cannot deliver safely. An unsafe option is left out, and an unsafe `otherLabel` is omitted
while `allowOther` stays. A `survey_card` with an unsafe prompt or survey key, or a choice question left with fewer
than two safe named options, is not delivered at all. Commerce should render text as text, never as HTML.

With `allowOther`, the key `"other"` is reserved for the synthetic Other choice that Commerce renders from
`allowOther` and `otherLabel`. A survey configured with its own `"other"` option never lists it in `options`; its
label becomes `otherLabel` when none is configured. The two-option minimum counts named options only, and
`maxSelections` counts the Other choice as one more.

### Recording

Convert records only what it delivered. A delivered `survey_card` records one survey impression per
`(tenant, survey, order)` and one `checkout_block_viewed` event. It records no experiment exposure. A delivered
experiment block records its exposure, stamped with `orderId` when present. A `204` records nothing.

## Survey submit

```json
{
  "orgId": "<tenant uuid>",
  "clientId": "app_convert_pilot",
  "surveyKey": "srv_post_purchase_attribution",
  "orderId": "gid://shopify/Order/1001",
  "selectedOptionKey": "podcast",
  "subtotal": "79.98",
  "currencyCode": "USD",
  "responsePosition": 1,
  "submitDeltaMs": 1200,
  "utmSource": "newsletter",
  "utmCampaign": "spring",
  "couponCode": "THANKS15"
}
```

Send exactly one answer field, matching `questionType`:

| `questionType`   | Answer field                                                                             |
| ---------------- | ---------------------------------------------------------------------------------------- |
| `single_choice`  | `selectedOptionKey`; `"other"` selects the Other choice when `allowOther`                |
| `multi_response` | `selectedOptionKeys` (1..21 unique keys, at most `maxSelections`; may include `"other"`) |
| `nps`            | `npsScore` (integer 0..10)                                                               |
| `open_ended`     | `freeText` (1..280 chars)                                                                |
| `date`           | `dateAnswer` (`YYYY-MM-DD`, year not `0000`)                                             |

`otherText` is optional. When sent it is 1..280 characters after trimming, and it is accepted only when the answer
selects `"other"` on a survey with `allowOther`; otherwise the route answers `400 {"error":"invalid_option"}`.

### Request bounds

| Field                                    | Constraint                                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Body                                     | At most 256 KiB, UTF-8 JSON, no unknown fields                                                         |
| `cartLines` (render)                     | At most 250; `quantity` an integer 1..10,000                                                           |
| `subtotal`                               | `^\d{1,16}(?:\.\d{1,4})?$`; see below for the currency exponent and the safe-integer cap               |
| `currencyCode` / `countryCode`           | `^[A-Z]{3}$` / `^[A-Z]{2}$`                                                                            |
| `orderId`                                | A numeric order id or order GID, at most 64 chars                                                      |
| `surveyKey`                              | `^[a-z0-9][a-z0-9_-]{0,127}$`                                                                          |
| `selectedOptionKeys`                     | 1..21 unique option keys                                                                               |
| `npsScore`                               | Integer 0..10                                                                                          |
| `freeText`, `otherText`                  | 1..280 chars after trimming; tabs and line breaks allowed, other control and format characters refused |
| `dateAnswer`                             | ISO date, year not `0000`                                                                              |
| `utmSource`, `utmCampaign`, `couponCode` | 1..255 chars after trimming, no control or format characters                                           |
| `responsePosition`, `submitDeltaMs`      | Non-negative 32-bit integers                                                                           |

A raw body over 256 KiB is refused with an unsigned `413 {"error":"payload_too_large"}` before the signature is
checked. Any other body outside these bounds (malformed JSON, schema or bounds failures) is checked after
authentication and answers a signed `400 {"error":"invalid_request","issues":[...]}`.

`subtotal` is a decimal string that requires `currencyCode` and is converted exactly to the currency's ISO-4217
minor units:

- Trailing zero decimals past the exponent are accepted: `"3500.00"` in `JPY` is `3500`, and `"79.9800"` in `USD`
  is `7998`.
- Non-zero digits past the exponent are refused: `"10.5"` in `JPY` or `"1.005"` in `USD`.
- The converted minor-unit amount must not exceed `Number.MAX_SAFE_INTEGER` (2^53 - 1).

A refused value answers `400 {"error":"invalid_request","issues":["subtotal: invalid decimal amount"]}`. The minor-unit
amount is stored as the answer's attributed revenue.

The response matches `/v1/surveys/submit`:

```ts
type CommerceSubmitResponse = {
  status: "recorded";
  alreadySubmitted: boolean;
  metafield: "pending" | "pending_approval" | "written" | "failed";
  followUp?: {
    parentOptionKey: string;
    prompt: string;
    options?: { key: string; label: string }[];
    allowFreeText: boolean;
  };
  incentive?: { couponCode: string; label?: string; autoApply?: boolean };
  approvalRequestId?: string; // with metafield "pending_approval"
};
```

For example:

```json
{
  "status": "recorded",
  "alreadySubmitted": false,
  "metafield": "written",
  "followUp": {
    "parentOptionKey": "podcast",
    "prompt": "Which show?",
    "options": [{ "key": "daily_story", "label": "Daily Story" }],
    "allowFreeText": true
  },
  "incentive": { "couponCode": "THANKS15", "label": "15% off your next order", "autoApply": true }
}
```

The first answer for an order wins. Resubmitting is safe: it answers `alreadySubmitted: true`, never stores a second
answer, and retries only a failed order metafield write. `metafield: "pending"` means another request holds the write
claim. `followUp` and `incentive` appear only when configured.

## Survey clarify

```json
{
  "orgId": "<tenant uuid>",
  "clientId": "app_convert_pilot",
  "surveyKey": "srv_post_purchase_attribution",
  "orderId": "gid://shopify/Order/1001",
  "selectedOptionKey": "daily_story"
}
```

Send `selectedOptionKey`, `freeText`, or both. The response is:

```ts
type CommerceClarifyResponse = {
  status: "recorded" | "already_recorded";
  orderId: string; // canonical order GID
  surveyKey: string;
  metafield: "pending" | "pending_approval" | "written" | "failed" | "skipped";
  approvalRequestId?: string; // with metafield "pending_approval"
};
```

`skipped` means the follow-up names no metafield. The first clarification wins; a retry answers `already_recorded` and
retries only a failed follow-up metafield write.

## Status matrix

| Status | `error`                                                   | Routes          | Signed                                  |
| ------ | --------------------------------------------------------- | --------------- | --------------------------------------- |
| `200`  |                                                           | All             | Yes                                     |
| `204`  |                                                           | Render          | Yes, over an empty body                 |
| `400`  | `invalid_request`                                         | All             | Yes, except a non-UTF-8 body            |
| `400`  | `invalid_option`                                          | Submit, clarify | Yes                                     |
| `401`  | `invalid_signature`, `missing_tenant`, `replayed_request` | All             | No                                      |
| `403`  | `tenant_mismatch`                                         | All             | No (checked before the replay claim)    |
| `403`  | `tenant_inactive`                                         | Submit, clarify | Yes                                     |
| `404`  | `survey_not_found`                                        | Submit          | Yes                                     |
| `404`  | `no_parent_response`                                      | Clarify         | Yes                                     |
| `413`  | `payload_too_large`                                       | All             | No                                      |
| `429`  | `rate_limited`                                            | Submit, clarify | Pre-authentication: no; per tenant: yes |
| `500`  | `internal_error`                                          | All             | Only when raised by the handler         |

An inactive tenant's render answers `204`, never `403`.

## Shared guarantees

Both survey routes run the same code as `/v1/surveys/submit` and `/v1/surveys/clarify`:

- The storefront survey rate limits described under [Rate limits](#rate-limits).
- Each write runs in a tenant-scoped transaction under PostgreSQL FORCE ROW LEVEL SECURITY.
- Free text is scrubbed of PII before it is stored. Submit free text never reaches the host or analytics. A
  follow-up answer is written to its own order metafield only when the follow-up names one.
- Order metafield writes are claimed before the host call, so a double submit writes once.
- `survey_submitted` is emitted once per order, with no free text.

## Backward compatibility

- 1.0 request bodies are unchanged and valid. Without `acceptedTypes` Convert never returns `survey_card`.
- `orderId`, `placementId` and `acceptedTypes` are optional. Unknown fields are still refused, as before.
- The `/blocks/:blockKey` route and the two survey routes are new. No existing route changed shape.
- `/v1/surveys/impression`, `/submit` and `/clarify` keep the CHECKOUTBLOCKS1 signature.

## Archway Commerce checklist

- [ ] Sign every request over `<timestamp>.<raw body>` and verify every response signature, `204` included. Treat
      an unsigned `401`, `403`, `413`, `429` or `500` as a refusal, never as content.
- [ ] Send `acceptedTypes` with `"survey_card"` only from placements that render it.
- [ ] Send `orderId` on Thank-You renders.
- [ ] Give the survey placement its own `placementId` equal to the survey block key, or call
      `/blocks/:blockKey`. Use a different `placementId` for the upsell placement.
- [ ] Treat `204` as "render the configured fallback", never as an error.
- [ ] Render all strings as plain text and the options in the order received.
- [ ] Submit the answer field that matches `questionType`. For the Other choice send `"other"` as the selected key,
      with optional `otherText`.
- [ ] Send `subtotal` with `currencyCode` to attribute revenue.
- [ ] Show `followUp` when present and post its answer to `commerce-clarify`. Show `incentive` when present.
- [ ] Retry a failed submit or clarify with the same body and a fresh `X-Archway-Timestamp`. Both are idempotent;
      resending the same timestamp and signature answers `401 replayed_request`.
- [ ] Never cache a response.
