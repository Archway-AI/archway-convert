# Security policy

## Reporting a vulnerability

Do not open a public GitHub issue for suspected security vulnerabilities.

Report vulnerabilities privately through [GitHub Security Advisories](https://github.com/Archway-AI/archway-convert/security/advisories/new) or email `security@archwayai.com` with:

- The affected package, route, extension, or migration
- Steps to reproduce or a minimal proof of concept
- Impact assessment (for example tenant isolation, authentication bypass, signature replay, or secret exposure)

We acknowledge reports within 3 business days and coordinate disclosure after a fix is verified.

## Security architecture highlights

- **Tenant isolation.** All 30 application tables enforce PostgreSQL 18 `ENABLE + FORCE ROW LEVEL SECURITY` scoped by transaction-local `app.workspace_id` under least-privilege roles (`convert_app`, `convert_workflow_worker`, `convert_shop_lookup`).
- **Signed request verification.** Storefront sessions, `CHECKOUTBLOCKS1` renders, post-purchase changesets, and host webhooks require strong HMAC or JWT verification with replay protection.
- **No raw secrets or PII in profiles.** `packages/config` rejects plaintext tokens, credentials, and PII in `convert-profile.json` and `archway.convert.config.v1` envelopes, allowing only `$secretRef` pointers.
- **Zero-PII experiment exposures.** Exposure and rollup records store keyed HMAC hashes rather than raw customer or cart identifiers.
- **Production fail-closed startup.** `apps/api/src/runtime/env.ts` enforces minimum 32-byte production secrets, TLS on remote PostgreSQL connections, and unambiguous admin authentication modes.
