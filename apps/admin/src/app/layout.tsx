import type { ReactNode } from "react";
import { headers } from "next/headers";
import "@fontsource-variable/instrument-sans";
import "@fontsource-variable/geist-mono";
import { consoleOidcMode } from "../auth";
import {
  parseConsoleReturnUrl,
  parseEmbeddedMode,
  sidebarPrePaintScript,
  themePrePaintScript,
} from "../chrome";
import { EMBED_QUERY_HEADER } from "../embed-header";
import { hasLiveConfigSource } from "../plan";
import Shell from "./shell";
import "./admin.css";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Convert · Archway",
  description: "Experiment and survey reporting",
};

export default async function Layout({ children }: { children: ReactNode }) {
  const requestHeaders = await headers();
  const envEmbedded = parseEmbeddedMode({ envEmbedded: process.env.CONVERT_ADMIN_EMBEDDED });
  const initialQueryEmbedded = parseEmbeddedMode({
    searchEmbedded: requestHeaders.get(EMBED_QUERY_HEADER),
  });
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
          reportingConfigured={Boolean(process.env.CONVERT_API_URL) || consoleOidcMode() !== "off"}
          workspaceConfigured={hasLiveConfigSource()}
          envEmbedded={envEmbedded}
          initialQueryEmbedded={initialQueryEmbedded}
          consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
        >
          {children}
        </Shell>
      </body>
    </html>
  );
}
