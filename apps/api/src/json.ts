export type JsonBody = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

export function parseJsonBody(raw: string): JsonBody {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}
