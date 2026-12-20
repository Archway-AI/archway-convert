export const MAX_CONFIG_BODY_BYTES = 1024 * 1024;
export const MAX_CONFIG_JSON_DEPTH = 32;
export const MAX_CONFIG_JSON_NODES = 10_000;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

export function jsonShapeErrors(value: unknown, label = "$"): string[] {
  const errors: string[] = [];
  const stack: Array<{ value: unknown; path: string; depth: number }> = [
    { value, path: label, depth: 0 },
  ];
  let nodes = 0;
  while (stack.length > 0) {
    const { value: node, path, depth } = stack.pop()!;
    if (++nodes > MAX_CONFIG_JSON_NODES) {
      errors.push(`${label}: JSON exceeds ${MAX_CONFIG_JSON_NODES} nodes`);
      return errors;
    }
    if (depth > MAX_CONFIG_JSON_DEPTH) {
      errors.push(`${path}: JSON nesting exceeds ${MAX_CONFIG_JSON_DEPTH} levels`);
      return errors;
    }
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        stack.push({ value: node[i], path: `${path}[${i}]`, depth: depth + 1 });
      }
    } else if (node !== null && typeof node === "object") {
      if (!isPlainObject(node)) {
        errors.push(`${path}: only plain JSON objects are accepted`);
        continue;
      }
      for (const key of Object.keys(node)) {
        if (FORBIDDEN_KEYS.has(key)) {
          errors.push(`${path}: forbidden key "${key}"`);
          continue;
        }
        if (node[key] !== undefined) {
          stack.push({ value: node[key], path: `${path}.${key}`, depth: depth + 1 });
        }
      }
    } else if (
      typeof node !== "string" &&
      typeof node !== "boolean" &&
      node !== null &&
      !(typeof node === "number" && Number.isFinite(node))
    ) {
      errors.push(`${path}: not a JSON value`);
    }
  }
  return errors;
}
