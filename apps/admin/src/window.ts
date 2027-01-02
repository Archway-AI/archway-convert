export const WINDOW_PRESETS = [7, 14, 30, 90] as const;

/** The `?days=` window of a page. Anything the API would refuse falls back to 30 days. */
export function parseWindowDays(value: string | string[] | undefined): number {
  if (typeof value !== "string" || !/^[1-9]\d{0,2}$/.test(value)) return 30;
  const days = Number(value);
  return days <= 365 ? days : 30;
}

export function reportWindowPath(basePath: string, days: number): string {
  return days === 30 ? basePath : `${basePath}${basePath.includes("?") ? "&" : "?"}days=${days}`;
}
