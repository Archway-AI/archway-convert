// The Rust kernel only reads Unicode scalar values, so TypeScript rejects lone UTF-16
// surrogates too. `isWellFormed` is ES2024 (Node 20+); the workspace lib stops at ES2023.
export const wellFormed = (value: string): boolean =>
  (value as string & { isWellFormed(): boolean }).isWellFormed();
export const WELL_FORMED = "Strings must be well-formed Unicode";
