import type { ProfileDiffPlan } from "@archwayai/convert-config";

export type Tracked = { readonly version: number; readonly digest: string };

export type EditorState =
  | { status: "checking"; mode: "live" | "validate" | "plan" }
  | { status: "valid"; plan: ProfileDiffPlan; reviewed: boolean }
  | { status: "error" | "applied"; message: string }
  | { status: "applying" };

export const isLocked = (state: EditorState) => state.status === "applying";

const post = (url: string, body: string, signal?: AbortSignal) =>
  fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body,
    ...(signal ? { signal } : {}),
  });

const errorMessages: Readonly<Record<string, string>> = {
  store_selection_required:
    "Select a store in Archway Console before reviewing or applying changes.",
  dual_credentials_rejected:
    "Your session sent conflicting credentials. Reload from Archway Console and try again.",
  forbidden: "Your account does not have permission to edit this store's configuration.",
  api_unavailable: "Configuration API is unavailable. Retry in a moment.",
};
/** Routes send either readable copy or one of the codes above. */
const errorMessage = (error: unknown, fallback: string) => {
  const text = String(error ?? fallback);
  return Object.hasOwn(errorMessages, text) ? errorMessages[text]! : text;
};

async function json(response: Response): Promise<Record<string, unknown>> {
  return response.json().catch(() => ({}));
}

export async function submitPlan(
  text: string,
  signal: AbortSignal,
): Promise<{ ok: true; plan: ProfileDiffPlan } | { ok: false; message: string }> {
  const response = await post("/api/config/plan", text, signal);
  const data = await json(response);
  if (
    data.error === "unauthorized" ||
    (response.status === 401 && data.error !== "dual_credentials_rejected")
  )
    return {
      ok: false,
      message: "Sign in through the Archway Console gateway to review changes.",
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

export async function submitApply(text: string, tracked: Tracked): Promise<ApplyOutcome> {
  try {
    const response = await post(
      "/api/config/apply",
      JSON.stringify({
        profile: JSON.parse(text),
        expectedVersion: tracked.version,
        expectedDigest: tracked.digest,
      }),
    );
    const data = await json(response);
    if (response.status === 401 && data.error !== "dual_credentials_rejected")
      return {
        ok: false,
        message: "Sign in through the Archway Console gateway to apply changes.",
      };
    if (response.ok && (data.applied === true || data.noOp === true)) {
      const next = { version: Number(data.version), digest: String(data.digest) };
      return {
        ok: true,
        tracked: next,
        message: data.applied
          ? `Changes applied. Version ${next.version} is live.`
          : `No changes to apply. Version ${next.version} is current.`,
      };
    }
    return { ok: false, message: errorMessage(data.error, "Review the plan and retry.") };
  } catch {
    return {
      ok: false,
      message: "Unable to confirm changes. Check the current profile before retrying.",
    };
  }
}
