# Convert design

This app follows the [Archway app design guide](https://github.com/Archway-AI/archway-ui/blob/main/DESIGN.md). Read that first. This file holds only what is true for Convert.

`DESIGN.md` in `archway-console` lists the agreed drawings. This app's are 2.7 Convert.

## Today, 22 December 2026

- In its own window, Convert draws the shared menu, `AppFrame` from `@archwayai/ui/frame`, with its own pages in it. It does this with or without Console.
- On a Commerce store it is not a tab in Commerce's menu yet, because `AppFrame` has no tab row.
- Inside another host (`?embedded=1` or `CONVERT_ADMIN_EMBEDDED=1`) it draws no Archway frame, only its own links. Inside Shopify it draws no links either: Shopify Admin shows them in its menu, and "All apps" in the header goes back to the Archway app's first page. A window keeps the layout it opened with.
- A number with nothing behind it is "-", not zero. Incremental revenue is "-" until a comparison has an order that can be counted; a test with orders in two currencies cannot be.
- On Overview, concluded experiments still show estimated profit lift for the selected dates when profit tracking is enabled. Later refunds can change the estimate. Promotion stays closed.
- Pages follow their own width, not the window's, because the menu takes some of it. Use `@container convert-page` in `admin.css`.
- There is no sign-in page. A first visit says that the session expired.
- The server receives and forwards the Console token.

## Where it is in the code

| Part                               | Path                                    |
| ---------------------------------- | --------------------------------------- |
| Which layout a window gets         | `apps/admin/src/app/shell.tsx`          |
| The shared menu                    | `apps/admin/src/app/convert-frame.tsx`  |
| The layout inside another host     | `apps/admin/src/app/workspace.tsx`      |
| Organization and apps from Console | `apps/admin/src/app/api/console/frame/` |
| Checking the Console token         | `apps/admin/src/auth.ts`                |
| What a refusal says                | `apps/admin/src/report-error.tsx`       |

## The design for this app

What the shared design asks of this app and not of every app. It is not a list of what exists. That is under Today.

- Convert always needs a store.
- On a Commerce store it is drawn inside Commerce's menu, under Apps. Its own pages are tabs below the title. The frame cannot do that yet. Until it can, use the app's own menu in `AppFrame`. See "Apps inside Commerce" in Console's `DESIGN.md`.
- Previews of pages, carts and checkouts show the merchant's own design. Do not restyle them with Archway tokens.

## Look at it

`pnpm --filter ./apps/admin dev`

Change this file in the same pull request as the screens.
