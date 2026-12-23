import { PageTitle, WorkspaceStateSync } from "./app/workspace";

/** What the merchant can do about a failed load. */
export function recoveryMessage(
  error: string | undefined,
  status: number | undefined,
  surface: "console" | "shopify" = "console",
) {
  if (error === "app_bridge_unavailable")
    return "Open Convert from Shopify Admin to load this workspace.";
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
    return "Select a store in Archway Console to load this workspace.";
  if (error === "dual_credentials_rejected")
    return "Your session sent conflicting credentials. Reload from Archway Console and try again.";
  if (error === "console_oidc_unavailable" || error === "auth_unavailable")
    return "Archway Console sign-in is temporarily unavailable. Wait a moment and refresh this page.";
  if (error === "console_oidc_unconfigured")
    return "Archway Console sign-in is not configured for this workspace.";
  if (error === "unauthorized" || status === 401)
    return "Your session expired. Sign in through Archway Console and refresh this page.";
  if (error === "forbidden" || status === 403)
    return "Your account does not have permission to view this store.";
  if (error === "api_unconfigured") return "This workspace is not connected to a live store yet.";
  if (status === 503)
    return "The Convert service is temporarily unavailable. Wait a moment and refresh this page.";
  return "Could not reach Convert right now. Check the connection and refresh this page.";
}

export function ReportError({
  title,
  error,
  status,
  consoleUrl,
  surface,
}: {
  title: string;
  error?: string | undefined;
  status?: number | undefined;
  /** Pre-validated by `parseConsoleReturnUrl`. */
  consoleUrl?: string | undefined;
  /** Where the merchant opened Convert, so the recovery step names the right place. */
  surface?: "console" | "shopify" | undefined;
}) {
  return (
    <>
      <WorkspaceStateSync state="unavailable" />
      <PageTitle>{title}</PageTitle>
      <div role="alert" className="warning">
        {recoveryMessage(error, status, surface)}
        {error === "store_selection_required" && consoleUrl && (
          <a href={consoleUrl} rel="noopener noreferrer">
            Open Archway Console
          </a>
        )}
      </div>
      {(error || status !== undefined) && (
        <details className="technical">
          <summary>Technical details</summary>
          {status !== undefined && <p>HTTP status: {status}</p>}
          {error && (
            <p>
              Error code: <code>{error}</code>
            </p>
          )}
        </details>
      )}
    </>
  );
}
