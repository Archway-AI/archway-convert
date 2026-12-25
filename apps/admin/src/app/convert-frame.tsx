"use client";
import type { ComponentProps, ReactNode } from "react";
import Link from "next/link";
import { AppFrame, type FrameNavItem } from "@archwayai/ui/frame";
import { adminApiPath } from "./admin-fetch";
import { useConsoleFrame } from "./console-frame";
import { useDraftStore } from "./draft-store";
import { FrameTitleContext, isRouteActive, routes, useThemeMode } from "./workspace";

function FrameLink({ href, ...rest }: ComponentProps<"a"> & { href: string }) {
  // Console and the other apps are whole addresses, so they leave this app.
  if (!href.startsWith("/")) return <a {...rest} href={href} />;
  return <Link {...(rest as Omit<ComponentProps<typeof Link>, "href">)} href={href} />;
}

const items: readonly FrameNavItem[] = routes.map(([href, label, , icon]) => ({
  id: href,
  label,
  href,
  icon,
}));
const pages = items.filter(({ id }) => id !== "/config");
const settings = items.find(({ id }) => id === "/config")!;

function submitSignOut() {
  if (typeof document === "undefined") return;
  const form = document.createElement("form");
  form.method = "post";
  form.action = adminApiPath("/auth/sign-out");
  document.body.appendChild(form);
  form.submit();
}

/** The shared Archway menu around Convert in its own window, with or without Console. */
export function ConvertFrame({
  pathname,
  consoleSignIn,
  shownStore,
  browserSignIn = false,
  consoleUrl,
  focusMode,
  footer,
  children,
}: {
  pathname: string;
  consoleSignIn: boolean;
  /** The store of a view without a draft. The draft says it for the others. */
  shownStore: string | undefined;
  browserSignIn?: boolean;
  consoleUrl: string | undefined;
  focusMode: boolean;
  /** Workspace actions such as the save bar, after the page. */
  footer: ReactNode;
  children: ReactNode;
}) {
  const consoleFrame = useConsoleFrame(
    consoleSignIn,
    useDraftStore().workspace?.tenantId ?? shownStore,
  );
  const [mode, toggleMode] = useThemeMode();
  const current = items.find(({ id }) => isRouteActive(pathname, id));
  const title = current?.label ?? "Convert";
  return (
    <AppFrame
      appSlug="convert"
      appName="Convert"
      console={consoleFrame}
      title={title}
      nav={{ kind: "menu", currentId: current?.id ?? "", groups: [{ items: pages }], settings }}
      account={{
        name: "Store operator",
        items: [
          // With Console's answer, the menu already links to it.
          ...(consoleUrl && typeof consoleFrame === "string"
            ? [{ label: "Archway Console", href: consoleUrl }]
            : []),
          { label: mode === "dark" ? "Use light mode" : "Use dark mode", onSelect: toggleMode },
          ...(browserSignIn ? [{ label: "Sign out", onSelect: submitSignOut }] : []),
        ],
      }}
      LinkComponent={FrameLink}
      mainId="main-content"
    >
      <FrameTitleContext.Provider value={title}>
        <div className="convert-page" data-focus-mode={focusMode ? "true" : undefined}>
          {children}
        </div>
      </FrameTitleContext.Provider>
      {footer}
    </AppFrame>
  );
}
