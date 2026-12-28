"use client";
import { LockKeyhole, TriangleAlert, Store } from "lucide-react";
import { useContext } from "react";
import { Button, EmptyState } from "@archwayai/ui/ui";
import { adminApiPath } from "./admin-fetch";
import { FrameTitleContext, HadLiveSession, WorkspaceReload } from "./workspace";
export function AccessState({
  error,
  status,
  consoleUrl,
  message,
  shopify,
}: {
  error: string | undefined;
  status: number | undefined;
  consoleUrl: string | undefined;
  message: string;
  shopify: boolean;
}) {
  const reload = useContext(WorkspaceReload);
  const title = useContext(FrameTitleContext);
  const hadSession = useContext(HadLiveSession);
  const signIn = !shopify && (error === "unauthorized" || (!error && status === 401));
  const denied = error === "forbidden" || (!error && status === 403);
  const choose = error === "store_selection_required";
  if (signIn && consoleUrl)
    return (
      <section className="session-expired">
        <img src={adminApiPath("/icon.svg")} width="40" height="40" alt="Archway" />
        <h1>Sign in to Convert</h1>
        {hadSession && (
          <p role="alert" className="panel publish-notice row">
            <TriangleAlert size={16} />
            Your session expired. Sign in to continue.
          </p>
        )}
        <a href={consoleUrl} className="btn-secondary" rel="noopener noreferrer">
          Continue with Archway
        </a>
      </section>
    );
  const Icon = signIn || denied ? LockKeyhole : choose ? Store : TriangleAlert;
  return (
    <div role="alert" className={choose || denied ? "access-gate" : "load-error"}>
      <EmptyState
        icon={<Icon aria-hidden="true" />}
        title={
          signIn
            ? "Sign in to Convert"
            : denied
              ? "You do not have access to Convert"
              : choose
                ? "Choose a store in Archway Console"
                : error === "app_bridge_unavailable"
                  ? "Open Convert from Shopify Admin"
                  : (title ?? "Convert") + " did not load"
        }
        description={message}
      >
        <div className="actions">
          {!signIn && !(choose && consoleUrl) && (
            <Button variant="primary" onClick={reload ?? (() => window.location.reload())}>
              Try again
            </Button>
          )}
          {consoleUrl && (choose || signIn || denied) && (
            <a
              href={consoleUrl}
              className={denied ? "btn-secondary" : "btn-primary"}
              rel="noopener noreferrer"
            >
              {signIn ? "Continue with Archway" : "Open Archway Console"}
            </a>
          )}
        </div>
      </EmptyState>
    </div>
  );
}
