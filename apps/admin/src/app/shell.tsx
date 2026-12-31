"use client";
import { useSyncExternalStore, useMemo, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { ConvertFrame } from "./convert-frame";
import { DraftBar } from "./draft-bar";
import { LeaveDialog } from "./leave-dialog";
import { DraftProvider } from "./draft-store";
import {
  AppWorkspace,
  ShopifyNavMenu,
  AllAppsLink,
  DraftSlotContext,
  EditorNoticeSlotContext,
  EmbeddedContext,
  FocusModeContext,
  isRouteActive,
  subscribeLocation,
} from "./workspace";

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
  const [queryEmbedded] = useState(initialQueryEmbedded);
  const [embedded] = useState(envEmbedded || initialQueryEmbedded);
  const [inShopify] = useState(shopify);
  const [focusMode, setFocusMode] = useState(false);
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [editor, setEditor] = useState<{ dirty: boolean; noticeSlot: HTMLDivElement } | null>(null);
  const opened = useSyncExternalStore(
    subscribeLocation,
    () => window.location.search,
    () => "",
  );
  const context = useMemo(
    () => ({ embedded, queryEmbedded, opened }),
    [embedded, queryEmbedded, opened],
  );
  const isReportingRoute = ["/", "/experiments", "/surveys"].some((href) =>
    isRouteActive(pathname, href),
  );

  return (
    <EmbeddedContext.Provider value={context}>
      <FocusModeContext.Provider value={setFocusMode}>
        <DraftProvider>
          <DraftSlotContext.Provider value={setSlot}>
            <EditorNoticeSlotContext.Provider value={setEditor}>
              {inShopify && <ShopifyNavMenu />}
              {embedded && !inShopify ? (
                <AppWorkspace
                  pathname={pathname}
                  live={isReportingRoute ? reportingConfigured : workspaceConfigured}
                  focusMode={focusMode}
                  footer={<DraftBar slot={slot} editor={editor ?? undefined} />}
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
                >
                  {inShopify && <AllAppsLink />}
                  {children}
                </ConvertFrame>
              )}
              {(!embedded || inShopify) && <DraftBar slot={slot} editor={editor ?? undefined} />}
              <LeaveDialog />
            </EditorNoticeSlotContext.Provider>
          </DraftSlotContext.Provider>
        </DraftProvider>
      </FocusModeContext.Provider>
    </EmbeddedContext.Provider>
  );
}

export default ConvertShell;
