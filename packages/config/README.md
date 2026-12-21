# @archwayai/convert-config

Canonical `convert-profile.json` and `archway.convert.config.v1` schema, deterministic canonicalizer, dry-run diff planner, idempotent apply service, MCP manifest/handler, and CLI for Archway Convert.

## Usage

```ts
import {
  parseConvertProfile,
  planProfileDiff,
  validateConvertConfigV1,
} from "@archwayai/convert-config";
```

Subpath exports:

- `@archwayai/convert-config/schema`: Zod and JSON Schema validation without PostgreSQL imports.
- `@archwayai/convert-config/envelope-v1`: canonical `archway.convert.config.v1` validation and diffing.
- `@archwayai/convert-config/service`: PostgreSQL-backed export, plan, apply, and experiment winner promotion.
- `@archwayai/convert-config/currency`: ISO-4217 minor-unit money parsing and formatting.
- `@archwayai/convert-config/survey-delivery`: browser-safe rules for the survey text, keys and options Archway Commerce delivers.
- `@archwayai/convert-config/cli`: `archway-convert-config` CLI entry point.

Licensed under Apache-2.0 (`LICENSE`).
