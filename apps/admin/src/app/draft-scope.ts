/** The storage scope of a verified workspace, or null when a live store cannot be identified. */
export function draftScope(workspace: {
  readonly source: "live" | "sample";
  readonly tenantId?: string | undefined;
  readonly shopDomain?: string | undefined;
}): string | null {
  if (workspace.source === "sample") return "sample";
  const tenant = workspace.tenantId ?? workspace.shopDomain;
  return tenant ? `live:${tenant}` : null;
}
