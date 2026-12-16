# archway-convert

First-party Conversion Rate Optimization (CRO) & Merchandising app for **Archway Commerce** and **Shopify Plus**, built on `@archwayai/host-kit`, `@archwayai/workflow-kit`, `@archwayai/ui`, and `@archwayai/mdx-blocks` / `@archwayai/cms-core`.

## Core Capabilities

- **Rules & Personalization Engine:** Deterministic IF/THEN data sources, co-purchase recommendations, cart/line-attribute targeting, and deterministic A/B experiments.
- **Shoppable CRO Landing Pages:** Composes `archway-content` (`@archwayai/mdx-blocks`, `@archwayai/cms-core`) with live offer/variant bindings, UTM targeting, and conversion split tests.
- **Smart Cart SDK (`@archway/convert-sdk`):** Headless React hooks & primitives for tiered free-shipping/GWP progress bars, cross-sell carousels, Gift Wrap / Shipping Protection add-ons, and switch-to-subscription toggles (`archway-subscriptions`).
- **Checkout Cross-Sells & Upgrades (`CHECKOUTBLOCKS1`):** Served via Commerce's signed, fail-open (`<=800ms`) Checkout Block Provider hook — zero third-party JS on PCI checkout.
- **Post-Purchase 1-Click Upsell Funnels:** `purchase.checkout.post-purchase.render` flows backed by Commerce's post-purchase order-edit & off-session charge seam.
- **Thank-You Attribution Surveys (Fairing Parity):** Declarative `survey_card` writing directly to order metafields and feeding `archway-pixel` / `archway-attribution`.
- **Tiered Discounts, Bundles & GWP Rules UI:** Compiles merchant rules into Archway Commerce WASM Merchant Functions and Shopify Functions.
- **Config-as-Code (`convert-profile.json`):** Versioned declarative JSON profile with `export`, `diff`/`plan`, and idempotent `apply` parity across Admin UI, HTTP API, CLI, and MCP.

## Architecture & Decisions

- Keystone Decision: `Wiki/Decisions/2026-12-16-estate-reviews-cro-and-archway-convert.md`
- Config-as-Code Standard: `Wiki/Decisions/2026-12-16-estate-config-as-code-and-headless-control.md`
- Estate Runtime Standard: `Wiki/Decisions/2026-12-14-archway-estate-rust-and-typescript.md`
- Licensed under Apache-2.0 (`LICENSE`).
