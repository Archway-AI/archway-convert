"use client";
import type { ComponentProps, ReactNode } from "react";
import Link from "next/link";
import { AppFrame, type FrameNavItem } from "@archwayai/ui/frame";
import { useConsoleFrame } from "./console-frame";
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

/** The shared Archway menu around Convert in its own window, with or without Console. */
export function ConvertFrame({
  pathname,
  consoleSignIn,
  consoleUrl,
  focusMode,
  footer,
  children,
}: {
  pathname: string;
  consoleSignIn: boolean;
  consoleUrl: string | undefined;
  focusMode: boolean;
  /** Workspace actions such as the save bar, after the page. */
  footer: ReactNode;
  children: ReactNode;
}) {
  const consoleFrame = useConsoleFrame(consoleSignIn);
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
