import type { ProfileDiffPlan } from "@archwayai/convert-config";
import { recoveryMessage } from "../../report-error";
import { adminFetch, hasAppBridge } from "../admin-fetch";

export type Tracked = { readonly version: number; readonly digest: string };

export type EditorState =
  | { status: "checking"; mode: "live" | "validate" | "plan" }
  | { status: "valid"; plan: ProfileDiffPlan; reviewed: boolean }
  | { status: "error" | "applied"; message: string }
  | { status: "applying" };

export const isLocked = (state: EditorState) => state.status === "applying";

const post = (url: string, body: string, signal?: AbortSignal) =>
  adminFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    ...(signal ? { signal } : {}),
  });

const UNREACHABLE = "Could not reach Convert right now. Try again in a moment.";
const errorMessages: Readonly<Record<string, string>> = {
  store_selection_required:
    "Select a store in Archway Console before reviewing or publishing changes.",
  dual_credentials_rejected:
    "Your session sent conflicting credentials. Reload from Archway Console and try again.",
  forbidden: "Your account does not have permission to edit this store's configuration.",
  "You do not have permission to modify this tenant.":
    "Your account cannot publish changes to this store.",
  api_unavailable: UNREACHABLE,
  "Configuration API is unavailable.": UNREACHABLE,
  tenant_mismatch:
    "The active store changed. Refresh to verify the store before publishing changes.",
};
/** Pins a request to the reviewed store, so the server refuses it after a store switch. */
export const forTenant = (url: string, tenantId: string | undefined) =>
  tenantId ? `${url}?${new URLSearchParams({ tenantId })}` : url;
/** Routes send either readable copy or one of the codes above. */
const errorMessage = (error: unknown, fallback: string) => {
  const text = String(error ?? fallback);
  if (text === "dual_credentials_rejected" && hasAppBridge())
    return recoveryMessage(text, undefined, "shopify");
  return Object.hasOwn(errorMessages, text) ? errorMessages[text]! : text;
};

/**
 * What to do after the session was refused. Inside Shopify Admin the merchant reloads from there;
 * elsewhere they sign in through Archway Console, as `consoleMessage` says.
 */
const signInMessage = (consoleMessage: string) =>
  hasAppBridge() ? recoveryMessage("unauthorized", 401, "shopify") : consoleMessage;

async function json(response: Response): Promise<Record<string, unknown>> {
  return response.json().catch(() => ({}));
}

export async function submitPlan(
  text: string,
  signal: AbortSignal,
  tenantId?: string,
): Promise<{ ok: true; plan: ProfileDiffPlan } | { ok: false; message: string }> {
  const response = await post(forTenant("/api/config/plan", tenantId), text, signal);
  const data = await json(response);
  if (
    data.error === "unauthorized" ||
    (response.status === 401 && data.error !== "dual_credentials_rejected")
  )
    return {
      ok: false,
      message: signInMessage("Sign in through Archway Console to review changes."),
    };
  return response.ok
    ? { ok: true, plan: data as unknown as ProfileDiffPlan }
    : {
        ok: false,
        message: errorMessage(data.error, "Validation unavailable. Select Validate to retry."),
      };
}

export type ApplyOutcome =
  { ok: true; tracked: Tracked; message: string } | { ok: false; message: string };

/** Applies a profile and reports a version conflict separately from other failures. */
export async function publishProfile(
  text: string,
  tracked: Tracked,
  tenantId?: string,
): Promise<{ outcome: ApplyOutcome; conflict: boolean }> {
  const settled = (outcome: ApplyOutcome, conflict = false) => ({ outcome, conflict });
  try {
    const response = await post(
      forTenant("/api/config/apply", tenantId),
      JSON.stringify({
        profile: JSON.parse(text),
        expectedVersion: tracked.version,
        expectedDigest: tracked.digest,
      }),
    );
    const data = await json(response);
    if (response.status === 401 && data.error !== "dual_credentials_rejected")
      return settled({
        ok: false,
        message: signInMessage("Sign in through Archway Console to publish changes."),
      });
    if (response.ok && (data.applied === true || data.noOp === true)) {
      const next = { version: Number(data.version), digest: String(data.digest) };
      return settled({
        ok: true,
        tracked: next,
        message: data.applied
          ? `Changes applied. Version ${next.version} is live.`
          : `No changes to publish. Version ${next.version} is current.`,
      });
    }
    return settled(
      { ok: false, message: errorMessage(data.error, "Review the plan and retry.") },
      response.status === 409,
    );
  } catch {
    return settled({
      ok: false,
      message: "Unable to confirm changes. Check the current profile before retrying.",
    });
  }
}

export const submitApply = async (
  text: string,
  tracked: Tracked,
  tenantId?: string,
): Promise<ApplyOutcome> => (await publishProfile(text, tracked, tenantId)).outcome;

export type FreshBaseline = Tracked & {
  readonly source: "live" | "sample";
  readonly profile: { readonly [key: string]: unknown };
  readonly applyEnabled: boolean;
  readonly shopDomain: string | null;
  /** The verified store the baseline belongs to, when it came from a live source. */
  readonly tenantId?: string;
  /** The server's canonical Source JSON for `profile`. */
  readonly canonicalProfile?: string;
};

/** The current baseline, for rebasing a draft after the store changed underneath it. */
export async function fetchBaseline(
  signal: AbortSignal,
  tenantId?: string,
): Promise<{ ok: true; baseline: FreshBaseline } | { ok: false; message: string }> {
  const response = await adminFetch(forTenant("/api/config/baseline", tenantId), {
    cache: "no-store",
    signal,
  });
  const data = await json(response);
  if (response.status === 401 && data.error !== "dual_credentials_rejected")
    return {
      ok: false,
      message: signInMessage("Sign in through Archway Console to load the latest version."),
    };
  const complete =
    Number.isSafeInteger(data.version) &&
    typeof data.digest === "string" &&
    typeof data.profile === "object" &&
    data.profile !== null;
  return response.ok && complete
    ? { ok: true, baseline: data as unknown as FreshBaseline }
    : {
        ok: false,
        message: errorMessage(
          data.error,
          "The latest version is unavailable. Your edits are still saved in this tab.",
        ),
      };
}
