"use client";
import { useMemo, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { ConvertFrame } from "./convert-frame";
import { DraftBar } from "./draft-bar";
import { DraftProvider } from "./draft-store";
import { AppWorkspace, EmbeddedContext, FocusModeContext, isRouteActive } from "./workspace";

export { AppWorkspace };

export interface ShellProps {
  children: ReactNode;
  reportingConfigured: boolean;
  workspaceConfigured: boolean;
  /** Server-resolved `CONVERT_ADMIN_EMBEDDED`: links stay clean because the host always embeds. */
  envEmbedded?: boolean;
  /** Request-time `?embedded=1` from the proxy. In-app links then carry it. */
  initialQueryEmbedded?: boolean;
  /** Shopify Admin opened this window and draws the menu. */
  shopify?: boolean;
  /** People sign in through Console, so Console can be asked for the shared menu's data. */
  consoleSignIn?: boolean;
  /** Standalone browser OIDC sign-in is enabled, so the account menu offers Sign out. */
  browserSignIn?: boolean;
  /** Pre-validated by `parseConsoleReturnUrl`. */
  consoleUrl?: string | undefined;
}

export function ConvertShell({
  children,
  reportingConfigured,
  workspaceConfigured,
  envEmbedded = false,
  initialQueryEmbedded = false,
  shopify = false,
  consoleSignIn = false,
  browserSignIn = false,
  consoleUrl,
}: ShellProps) {
  const pathname = usePathname();
  // Decided once for the window. A later change would remount the page and drop unsaved edits.
  const [embedded] = useState(envEmbedded || initialQueryEmbedded);
  const [inShopify] = useState(shopify);
  const [focusMode, setFocusMode] = useState(false);
  const context = useMemo(
    () => ({ embedded, queryEmbedded: embedded && !envEmbedded }),
    [embedded, envEmbedded],
  );
  const isReportingRoute = ["/", "/surveys"].some((href) => isRouteActive(pathname, href));

  return (
    <EmbeddedContext.Provider value={context}>
      <FocusModeContext.Provider value={setFocusMode}>
        <DraftProvider>
          {embedded ? (
            <AppWorkspace
              pathname={pathname}
              live={isReportingRoute ? reportingConfigured : workspaceConfigured}
              focusMode={focusMode}
              shopify={inShopify}
              footer={<DraftBar />}
            >
              {children}
            </AppWorkspace>
          ) : (
            <ConvertFrame
              pathname={pathname}
              consoleSignIn={consoleSignIn}
              browserSignIn={browserSignIn}
              consoleUrl={consoleUrl}
              focusMode={focusMode}
              footer={<DraftBar />}
            >
              {children}
            </ConvertFrame>
          )}
        </DraftProvider>
      </FocusModeContext.Provider>
    </EmbeddedContext.Provider>
  );
}

export default ConvertShell;
