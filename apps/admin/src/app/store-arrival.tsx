import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import {
  authorizeAdminAuthorization,
  isShopifyPrincipal,
  needsShopifyClientHydration,
  resolveServerPageAuthorization,
  validateConsoleOidcConfig,
} from "../auth";
import { parseConsoleReturnUrl, parseEmbeddedMode } from "../chrome";
import { EMBED_QUERY_HEADER, SHOPIFY_QUERY_HEADER } from "../embed-header";
import { UUID } from "../http";
import { ReportError } from "../report-error";
import { StoreMismatchMessage } from "./access-state";

export type StoreArrival = {
  org_id?: string | string[] | undefined;
  store_id?: string | string[] | undefined;
};

const identifier = /^[A-Za-z0-9._:-]{1,128}$/;
const valid = (value: unknown): value is string =>
  typeof value === "string" && identifier.test(value);

function chooseStore(title: string, message?: ReactNode, signInPath?: string) {
  const oidc = validateConsoleOidcConfig();
  const issuer = oidc.ok && parseConsoleReturnUrl(oidc.config.issuer);
  const consoleUrl = issuer
    ? issuer + "/stores?app=convert"
    : parseConsoleReturnUrl(process.env.CONVERT_CONSOLE_URL);
  return {
    kind: "choose" as const,
    page: (
      <ReportError
        title={title}
        error="store_selection_required"
        message={message}
        consoleUrl={consoleUrl}
        signInPath={signInPath}
      />
    ),
  };
}

/** A Console link can stop a page from showing the wrong store. It never selects a tenant. */
export async function openStorePage(
  requestHeaders: Headers | undefined,
  returnTo: string,
  query: StoreArrival | undefined,
  title: string,
) {
  const org = query?.org_id;
  const store = query?.store_id;
  const named = org !== undefined || store !== undefined;
  if (!requestHeaders)
    return named ? chooseStore(title) : { kind: "authorized" as const, authorization: null };
  const validPair = valid(org) && valid(store);
  const destination = validPair
    ? returnTo +
      (returnTo.includes("?") ? "&" : "?") +
      new URLSearchParams({ org_id: org, store_id: store })
    : returnTo;
  const shopify = needsShopifyClientHydration(requestHeaders);
  if (shopify) {
    if (!named) return { kind: "shopify" as const };
    // Leave the embedded experience alone. A standalone Console link can offer
    // browser sign-in without redirecting a Shopify visitor automatically.
    const embedded = parseEmbeddedMode({
      envEmbedded: process.env.CONVERT_ADMIN_EMBEDDED,
      searchEmbedded: requestHeaders.get(EMBED_QUERY_HEADER),
    });
    if (!validPair || embedded || requestHeaders.has(SHOPIFY_QUERY_HEADER))
      return chooseStore(title);
  }
  const auth = await resolveServerPageAuthorization(requestHeaders, destination);
  if (shopify)
    return auth.kind === "redirect"
      ? chooseStore(title, "Sign in to confirm access to the linked store.", auth.location)
      : chooseStore(title);
  if (auth.kind === "denied") return auth;
  // Do not lose malformed hints in a redirect and then open a different store.
  if (named && !validPair) return chooseStore(title);
  if (auth.kind === "redirect") redirect(auth.location);
  if (!validPair) return auth;

  // Use the page's resolved credential, without another session read.
  const access = await authorizeAdminAuthorization(auth.authorization);
  if (access.kind === "denied")
    return access.error === "store_selection_required" ? chooseStore(title) : access;
  if (access.kind !== "granted" || isShopifyPrincipal(access.principal))
    return chooseStore(
      title,
      "This workspace cannot confirm the store in the link. Open Convert from the store in Archway Console.",
    );
  const requestedStore = UUID.test(store) ? store.toLowerCase() : store;
  if (access.principal.orgId !== org || access.principal.storeId !== requestedStore)
    return chooseStore(title, <StoreMismatchMessage />);
  return auth;
}
