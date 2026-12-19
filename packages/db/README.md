# @archwayai/convert-db

PostgreSQL 18 schema, SQL migrations, and `FORCE ROW LEVEL SECURITY` tenant transaction helpers for Archway Convert.

## Usage

```ts
import { migrate, provisionTenant, withTenantTransaction } from "@archwayai/convert-db";
```

- `migrate(client)`: runs checksum-verified SQL migrations from `./migrations`.
- `provisionTenant(client, input)`: provisions a tenant record and initial configuration revision.
- `withTenantTransaction(client, tenantId, fn, options)`: executes a callback inside a tenant-scoped RLS transaction.

Licensed under Apache-2.0 (`LICENSE`).
