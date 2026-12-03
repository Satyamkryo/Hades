import { createHash } from "node:crypto";
import { HadesConfigError } from "../errors.js";

/**
 * A preview id: `p-` plus 32 lower-case hex chars, the first 128 bits of the
 * SHA-256 of the Preview's canonical JSON (Requirement 3.3).
 */
export const PREVIEW_ID = /^p-[0-9a-f]{32}$/;

export function isPreviewId(value: unknown): value is string {
  return typeof value === "string" && PREVIEW_ID.test(value);
}

/**
 * Every function that turns a preview id into a path calls this first. A
 * failing id is "unknown" and never touches the file system.
 */
export function assertPreviewId(value: unknown): asserts value is string {
  if (!isPreviewId(value)) {
    throw new HadesConfigError("This preview is unknown or expired; preview again");
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") continue;
      out[key] = canonicalize(entry);
    }
    return out;
  }
  return value;
}

/**
 * Canonical JSON of a Preview's content: object keys sorted recursively, no
 * extra spaces. Covers everything that decides the Write (Requirement 3.3).
 */
export function canonicalJson(value: unknown): string {
  const text = JSON.stringify(canonicalize(value));
  if (text === undefined) {
    throw new HadesConfigError("A preview cannot be built from this content; preview again");
  }
  return text;
}

/** `p-` plus the first 128 bits (32 hex chars) of the SHA-256 of `canonical`. */
export function previewIdForCanonical(canonical: string): string {
  return `p-${createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 32)}`;
}

/** The preview id for a Preview's content: canonicalize, then hash. */
export function previewIdForContent(value: unknown): string {
  return previewIdForCanonical(canonicalJson(value));
}
