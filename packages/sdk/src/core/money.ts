/** Callers validate nonnegative safe integers. Keep the intermediate product exact. */
export function applyBasisPoints(cents: number, bps: number) {
  return Number((BigInt(cents) * BigInt(bps) + 5000n) / 10000n);
}

export function percentSaved(savingsCents: number, originalCents: number) {
  if (originalCents === 0) return 0;
  const base = BigInt(originalCents);
  return Number((BigInt(savingsCents) * 10000n + base / 2n) / base) / 100;
}
