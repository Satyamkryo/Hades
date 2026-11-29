import { redact } from "@hades/engine";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Walk plain objects and arrays and apply the engine's `redact` for each
 * secret to every string. Returns a new value; the input is not mutated.
 */
export function redactDeep<T>(value: T, secretList: string[]): T {
  const apply = (text: string): string => {
    let out = text;
    for (const secret of secretList) {
      if (secret !== "") out = redact(out, secret);
    }
    return out;
  };
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return apply(node);
    if (Array.isArray(node)) return node.map(walk);
    if (isPlainObject(node)) {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(node)) {
        out[key] = walk(entry);
      }
      return out;
    }
    return node;
  };
  return walk(value) as T;
}
