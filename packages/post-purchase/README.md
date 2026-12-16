# Post-purchase offers

Use the same server-side flow for Commerce and Shopify at
`purchase.checkout.post-purchase.render`. After payment, pin the enabled funnel,
original cart, catalog, tenant, order and signing key on the server. The signing
key must be at least 16 UTF-8 bytes. Persist the active step, the steps already
shown before it and its Unix millisecond start time. Never send the session to
the browser. Send only the returned offer and public display copy.

Pass a trusted Unix millisecond clock to render and to each decision. The first
step starts the funnel. Step timers must be whole seconds from 15 to 600 and
default to 300. Step keys must be unique, next-step references must exist and
the step graph must be acyclic. An invalid funnel or session renders `invalid`
with a redirect and every decision on it returns `invalid`.

An order sees at most two offers. For a returned `nextStepKey`, append the
current step to `stepHistory`, persist the new step and its start time exactly
once, and add any accepted variant to `acceptedVariantIds` so later steps never
offer it again. A decision on the second offer always redirects. A redirect
completes the funnel. Forward returned events to telemetry without attaching the
offer or session.

Offers carry the cart currency and a whole-number discount. The discount rounds
half-up to the cent, like `convert-kernel`, and the charge is the price minus
the discount. Offers that would charge nothing are not shown.

The host implements the charge port using its order-edit and payment APIs.
Honor the same idempotency key across both operations and verify the quoted
total and currency before charging. The ledger must serialize decisions across
workers and durably save each record, including its offer digest, before the
external call. A decision whose offer terms differ from the recorded attempt
returns `conflict` without charging. Reconciliation may return `not_found` only
when retrying is safe. Keep the original signed offer available for
reconciliation after an interrupted response.

`pending_approval` waits for the merchant: it is never resubmitted or declined.
`requires_action` waits for the shopper's payment challenge: accepting again
reports it without resubmitting, and declining records the step as declined and
moves on. The in-memory ledger and fake charge port in `./testing` are for tests
only.
