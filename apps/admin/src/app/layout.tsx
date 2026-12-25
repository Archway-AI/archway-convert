import type { ReactNode } from "react";
import { headers } from "next/headers";
import "@fontsource-variable/instrument-sans";
import "@fontsource-variable/geist-mono";
import { adminAuthMode, consoleBrowserSignInMode, consoleOidcMode } from "../auth";
import {
  parseConsoleReturnUrl,
  parseEmbeddedMode,
  parseShopifyApiKey,
  themePrePaintScript,
} from "../chrome";
import { EMBED_QUERY_HEADER, SHOPIFY_QUERY_HEADER } from "../embed-header";
import { hasLiveConfigSource } from "../plan";
import Shell from "./shell";
import "@archwayai/ui/styles.css";
import "@archwayai/ui/shell.css";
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
  const shopifyApiKey = parseShopifyApiKey(process.env.CONVERT_SHOPIFY_API_KEY);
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
        {shopifyApiKey && (
          <>
            {/* Shopify requires App Bridge as a synchronous script ahead of the app scripts. */}
            <meta name="shopify-api-key" content={shopifyApiKey} />
            <script
              src="https://cdn.shopify.com/shopifycloud/app-bridge.js"
              nonce={requestHeaders.get("x-nonce") ?? undefined}
            />
          </>
        )}
        {/* A static package constant with a pinned CSP hash (CONVERT_ADMIN_THEME_SCRIPT_SHA256). */}
        <script dangerouslySetInnerHTML={{ __html: themePrePaintScript }} />
      </head>
      <body>
        <Shell
          reportingConfigured={Boolean(process.env.CONVERT_API_URL) || adminAuthMode() !== "off"}
          workspaceConfigured={hasLiveConfigSource()}
          envEmbedded={envEmbedded}
          initialQueryEmbedded={initialQueryEmbedded}
          shopify={Boolean(shopifyApiKey) && requestHeaders.get(SHOPIFY_QUERY_HEADER) === "1"}
          consoleSignIn={consoleOidcMode() === "on"}
          browserSignIn={consoleBrowserSignInMode() === "on"}
          consoleUrl={parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL)}
        >
          {children}
        </Shell>
      </body>
    </html>
  );
}
