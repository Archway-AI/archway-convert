"use client";
import { LockKeyhole, TriangleAlert, Store } from "lucide-react";
import { useContext, useLayoutEffect, type ReactNode } from "react";
import { Button, EmptyState } from "@archwayai/ui/ui";
import { adminApiPath } from "./admin-fetch";
import {
  AccountHasSignOut,
  FrameTitleContext,
  HadLiveSession,
  SignInPromptContext,
  WorkspaceReload,
} from "./workspace";

export function StoreMismatchMessage() {
  const canSignOut = useContext(AccountHasSignOut);
  return canSignOut
    ? "This session is for a different organization or store. Open the account menu and choose Sign out. Then open Convert from the intended store in Archway Console."
    : "This session is for a different organization or store. Open Convert from the intended store in Archway Console. If this keeps happening, ask your administrator to check the store connection.";
}

export function AccessState({
  error,
  status,
  consoleUrl,
  signInPath,
  message,
  shopify,
}: {
  error: string | undefined;
  status: number | undefined;
  consoleUrl: string | undefined;
  signInPath?: string | undefined;
  message: ReactNode;
  shopify: boolean;
}) {
  const reload = useContext(WorkspaceReload);
  const title = useContext(FrameTitleContext);
  const hadSession = useContext(HadLiveSession);
  const signIn = !shopify && (error === "unauthorized" || (!error && status === 401));
  const denied = error === "forbidden" || (!error && status === 403);
  const choose = error === "store_selection_required";
  const storeSignIn = !shopify && choose && !!signInPath;
  const prompt = signIn || storeSignIn;
  const reportPrompt = useContext(SignInPromptContext);
  useLayoutEffect(() => {
    reportPrompt?.(prompt);
    return () => reportPrompt?.(null);
  }, [reportPrompt, prompt]);

  if (prompt) {
    const destination = storeSignIn ? signInPath : consoleUrl;
    return (
      <section className="session-expired">
        <img src={adminApiPath("/icon.svg")} width="40" height="40" alt="Archway" />
        <h1>{storeSignIn ? "Sign in to open this store" : "Sign in to Convert"}</h1>
        {signIn && hadSession && (
          <p role="alert" className="panel publish-notice row">
            <TriangleAlert size={16} />
            Your session expired. Sign in to continue.
          </p>
        )}
        {storeSignIn && <p role="alert">{message}</p>}
        {destination ? (
          <a
            href={destination}
            className={storeSignIn ? "btn-primary" : "btn-secondary"}
            rel="noopener noreferrer"
          >
            Continue with Archway
          </a>
        ) : (
          <p role="alert">{message}</p>
        )}
        {storeSignIn && consoleUrl && (
          <a href={consoleUrl} className="btn-secondary" rel="noopener noreferrer">
            Open Archway Console
          </a>
        )}
      </section>
    );
  }
  const Icon = denied ? LockKeyhole : choose ? Store : TriangleAlert;
  return (
    <div role="alert" className={choose || denied ? "access-gate" : "load-error"}>
      <EmptyState
        icon={<Icon aria-hidden="true" />}
        title={
          denied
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
          {!(choose && consoleUrl) && (
            <Button variant="primary" onClick={reload ?? (() => window.location.reload())}>
              Try again
            </Button>
          )}
          {consoleUrl && (choose || denied) && (
            <a
              href={consoleUrl}
              className={denied ? "btn-secondary" : "btn-primary"}
              rel="noopener noreferrer"
            >
              Open Archway Console
            </a>
          )}
        </div>
      </EmptyState>
    </div>
  );
}
