import { WorkspaceStateSync } from "./app/workspace";

/** What the merchant can do about a failed load. */
export function recoveryMessage(error: string | undefined, status: number | undefined) {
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
}: {
  title: string;
  error?: string | undefined;
  status?: number | undefined;
  /** Pre-validated by `parseConsoleReturnUrl`. */
  consoleUrl?: string | undefined;
}) {
  return (
    <>
      <WorkspaceStateSync state="unavailable" />
      <h1>{title}</h1>
      <div role="alert" className="warning">
        {recoveryMessage(error, status)}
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
