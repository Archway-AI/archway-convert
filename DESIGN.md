# Convert design

This app follows the [Archway app design guide](https://github.com/Archway-AI/archway-ui/blob/main/DESIGN.md). Read that first. This file holds only what is true for Convert.

`DESIGN.md` in `archway-console` lists the agreed drawings. This app's are 2.7 Convert.

## Today, 22 December 2026

- `ConvertShell` draws its own frame. It is not in the shared frame yet.
- There is no sign-in page. A first visit says that the session expired.
- The server receives and forwards the Console token.

## Where it is in the code

| Part                       | Path                              |
| -------------------------- | --------------------------------- |
| Frame today                | `apps/admin/src/app/shell.tsx`    |
| Checking the Console token | `apps/admin/src/auth.ts`          |
| What a refusal says        | `apps/admin/src/report-error.tsx` |

## The design for this app

What the shared design asks of this app and not of every app. It is not a list of what exists. That is under Today.

- Convert always needs a store.
- On a Commerce store it is drawn inside Commerce's menu, under Apps. Its own pages are tabs below the title. The frame cannot do that yet. Until it can, use the app's own menu in `AppFrame` and say so under Today. See "Apps inside Commerce" in Console's `DESIGN.md`.
- Previews of pages, carts and checkouts show the merchant's own design. Do not restyle them with Archway tokens.

## Look at it

`pnpm --filter ./apps/admin dev`

Change this file in the same pull request as the screens.
