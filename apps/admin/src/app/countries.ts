const regions = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });

export function countryName(code: string) {
  return /^[A-Z]{2}$/.test(code) ? (regions.of(code) ?? code) : code;
}
