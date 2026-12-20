import type { ReactNode } from "react";
import "@fontsource-variable/instrument-sans";
import "@fontsource-variable/geist-mono";
import {
  parseConsoleReturnUrl,
  parseEmbeddedMode,
  sidebarPrePaintScript,
  themePrePaintScript,
} from "../chrome";
import { hasLiveConfigSource } from "../plan";
import Shell from "./shell";
import "./admin.css";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Convert · Archway",
  description: "Experiment and survey reporting",
};

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="en"
      data-ds-theme="archway"
      data-ds-surface="app"
      data-ds-preset="teal"
      data-ds-mode="light"
      suppressHydrationWarning
    >
      <head>
        {/* Static package constants with pinned CSP hashes (see CONVERT_ADMIN_*_SCRIPT_SHA256). */}
        <script dangerouslySetInnerHTML={{ __html: themePrePaintScript }} />
        <script dangerouslySetInnerHTML={{ __html: sidebarPrePaintScript }} />
      </head>
      <body>
        <Shell
          reportingConfigured={Boolean(process.env.CONVERT_API_URL)}
          workspaceConfigured={hasLiveConfigSource()}
          serverEmbedded={parseEmbeddedMode({ envEmbedded: process.env.CONVERT_ADMIN_EMBEDDED })}
          consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
        >
          {children}
        </Shell>
      </body>
    </html>
  );
}
