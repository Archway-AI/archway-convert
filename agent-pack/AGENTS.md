# Archway Convert agent rules

These rules apply to any agent that operates Archway Convert through the `archway-convert` MCP server or the HTTP API. The server enforces most of them. Follow them anyway so a refusal never surprises you.

## Secrets and personal data

- Never put a raw secret, token, password, card number, email address or phone number into a tool argument, config document, overlay or message. The server scans every argument and fails closed.
- Reference credentials only as `{ "$secretRef": "<provider>:<project>/<config>:<KEY>" }`. Never resolve or print the value behind a reference.
- Trace and analytics outputs are redacted by design. Do not try to recover shopper values from them, and do not paste shopper data into a trace context. Use synthetic carts.

## Config changes

1. Export the current config with `convert_config_export` and keep its `revision`.
2. Edit a copy. Validate it with `convert_config_validate`, including any environment overlay.
3. Run `convert_config_diff` against the live revision. Read every operation, including deletes.
4. Ask a human to approve the diff. Do not approve your own change.
5. Call `convert_config_apply` with `dry_run: false`, `confirm: true`, the `plan_hash` and `base_revision` (as `expected_revision`) from the approved diff, and a fresh `idempotency_key`. Retry only with the same `idempotency_key`.

A revision or plan-hash conflict means the live config moved. Export again and restart from step 2. Never widen the scope of an approved plan.

## Experiments

- Use `convert_experiment_sample_size` before launch and `convert_experiment_promote_plan` before any promotion.
- Promote a winner with `convert_experiment_promote_winner` only after the plan reports that every guardrail passes, a human approves, and you pass `confirm: true` with `expected_revision` (or `expected_version` and `expected_digest`).
- Never ask for, or work around, a forced promotion. Premature or guardrail-failing promotions are refused on purpose. Report the refusal and the plan instead.
- Never edit a holdout variant to make a result look better.

## Debugging

Trace before you change anything. When an offer or promo does not appear as expected:

1. Run `convert_trace_offer` with a synthetic cart, or `convert_trace_promo` with the placement key.
2. Read the rule statuses, condition details, and drop or binding reasons.
3. Change the config only to fix the cause the trace shows, then trace again with the draft ruleset before you validate and diff.

Trace tools are read-only and never record exposures.
