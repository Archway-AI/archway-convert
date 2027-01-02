import type { ReactNode } from "react";
import { Disclosure } from "@archwayai/ui/ui";
import { AccessState } from "./app/access-state";
import { PageTitle, WorkspaceStateSync } from "./app/workspace";

/** What the merchant can do about a failed load. */
export function recoveryMessage(
  error: string | undefined,
  status: number | undefined,
  surface: "console" | "shopify" = "console",
) {
  if (error === "invalid_audit")
    return "Convert returned invalid activity data. No entries are shown.";
  if (error === "app_bridge_unavailable")
    return "Reopen Convert to load the workspace or renew your Shopify session.";
  if (error === "shopify_admin_auth_unconfigured")
    return "Shopify Admin sign-in is not configured for this workspace.";
  // Checked before any status: this code arrives as a 401 but needs its own recovery step.
  if (surface === "shopify" && error === "dual_credentials_rejected")
    return "Your session sent conflicting credentials. Reload Convert from Shopify Admin and try again.";
  if (surface === "shopify" && (error === "unauthorized" || status === 401))
    return "Your Shopify session could not be verified. Reload Convert from Shopify Admin.";
  if (surface === "shopify" && (error === "forbidden" || status === 403))
    return "This store is not connected to Convert, or your account cannot view it.";
  if (error === "store_selection_required")
    return "Convert needs a connected store to open this workspace.";
  if (error === "dual_credentials_rejected")
    return "Your session sent conflicting credentials. Reload from Archway Console and try again.";
  if (error === "console_oidc_unavailable" || error === "auth_unavailable")
    return "Archway Console sign-in is temporarily unavailable. Wait a moment and refresh this page.";
  if (error === "console_oidc_unconfigured")
    return "Archway Console sign-in is not configured for this workspace.";
  if (error === "unauthorized" || status === 401)
    return "Sign in through Archway Console and refresh this page.";
  if (error === "forbidden" || status === 403)
    return "Your account does not have permission to view this store.";
  if (error === "api_unconfigured") return "This workspace is not connected to a live store yet.";
  if (status === 503 || error === "api_unavailable")
    return "The Convert service is temporarily unavailable. Try again.";
  return "Could not reach Convert right now. Check the connection and refresh this page.";
}

export function recoveryMessageWithRetry(...args: Parameters<typeof recoveryMessage>) {
  return recoveryMessage(...args).replace(/ Try again\.$/, "");
}

export function ReportError({
  title,
  message,
  error,
  status,
  consoleUrl,
  signInPath,
  surface,
}: {
  title: string;
  message?: ReactNode;
  error?: string | undefined;
  status?: number | undefined;
  /** Pre-validated by `parseConsoleReturnUrl`. */
  consoleUrl?: string | undefined;
  /** Local start path from the browser sign-in resolver. */
  signInPath?: string | undefined;
  /** Where the merchant opened Convert, so the recovery step names the right place. */
  surface?: "console" | "shopify" | undefined;
}) {
  return (
    <>
      <WorkspaceStateSync state="unavailable" />
      <PageTitle>{title}</PageTitle>
      <AccessState
        status={status}
        error={error}
        shopify={surface === "shopify"}
        consoleUrl={consoleUrl}
        signInPath={signInPath}
        message={message ?? recoveryMessageWithRetry(error, status, surface)}
      />
      {!(
        consoleUrl &&
        (error === "forbidden" ||
          error === "unauthorized" ||
          (!error && (status === 401 || status === 403)))
      ) &&
        (error || status !== undefined) && (
          <Disclosure className="technical" summary="For developers">
            {status !== undefined && <p>HTTP status: {status}</p>}
            {error && (
              <p>
                Error code: <code>{error}</code>
              </p>
            )}
          </Disclosure>
        )}
    </>
  );
}
