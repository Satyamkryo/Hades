import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { HadesConfigError } from "../errors.js";
import { assertOutsideRepo } from "../home/inside.js";
import { repoFolder } from "../home/layout.js";
import { writeAtomic } from "../review/verdict-store.js";
import { assertPreviewId, canonicalJson, isPreviewId, previewIdForCanonical } from "./preview-id.js";

/** A Stored preview expires 1 hour after it was built (Requirement 3.4). */
export const PREVIEW_TTL_MS = 60 * 60 * 1000;
/** At most this many Stored previews are kept per Repo folder (Requirement 3.4). */
export const MAX_STORED_PREVIEWS = 20;

export interface StoredPreview {
  schemaVersion: 1;
  previewId: string;
  /** ISO build time, kept so a rebuild with unchanged data gives the same hash. */
  builtAt: string;
  /** ISO expiry time (`builtAt` plus 1 hour). */
  expiresAt: string;
  /** The Preview content the id was hashed from. */
  content: unknown;
}

/** Result of looking a preview up. `unknown` and `expired` both mean "preview again". */
export type PreviewLookup =
  | { status: "found"; preview: StoredPreview }
  | { status: "unknown" | "expired"; warning?: string };

/** Result of comparing a Stored preview against freshly rebuilt content. */
export type PreviewCheck = { ok: true } | { ok: false; reason: string };

function previewsDir(hadesHome: string, repo: string): string {
  return path.join(repoFolder(hadesHome, repo), "previews");
}

function previewFile(hadesHome: string, repo: string, previewId: string): string {
  assertPreviewId(previewId);
  return path.join(previewsDir(hadesHome, repo), `${previewId}.json`);
}

/**
 * Build a Stored preview from content: canonical JSON, SHA-256 hash, id and
 * expiry. Rebuilding the same content with the same `builtAt` gives the same id.
 */
export function buildPreview(content: unknown, builtAt: string = new Date().toISOString()): StoredPreview {
  const canonical = canonicalJson(content);
  const built = Date.parse(builtAt);
  if (!Number.isFinite(built)) {
    throw new HadesConfigError("A preview cannot be built from this time; preview again");
  }
  return {
    schemaVersion: 1,
    previewId: previewIdForCanonical(canonical),
    builtAt,
    expiresAt: new Date(built + PREVIEW_TTL_MS).toISOString(),
    content,
  };
}

/** Remove Stored previews past the cap, oldest first, never the one just saved. */
async function prunePreviews(dir: string, keepId: string): Promise<string[]> {
  const warnings: string[] = [];
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return warnings;
  }
  const ids = names
    .filter((n) => n.endsWith(".json") && isPreviewId(n.slice(0, -5)))
    .map((n) => n.slice(0, -5));
  let excess = ids.length - MAX_STORED_PREVIEWS;
  if (excess <= 0) return warnings;
  const withTime: { id: string; mtime: number }[] = [];
  for (const id of ids) {
    if (id === keepId) continue;
    try {
      withTime.push({ id, mtime: (await stat(path.join(dir, `${id}.json`))).mtimeMs });
    } catch {
      warnings.push(`the old preview ${id} could not be removed`);
    }
  }
  withTime.sort((a, b) => a.mtime - b.mtime);
  for (const entry of withTime) {
    if (excess <= 0) break;
    try {
      await rm(path.join(dir, `${entry.id}.json`), { force: true });
      excess--;
    } catch {
      warnings.push(`the old preview ${entry.id} could not be removed`);
    }
  }
  return warnings;
}

/**
 * Save a Stored preview atomically under `<Repo folder>/previews/`, then prune
 * past the cap. Only files whose names match the preview id pattern are ever
 * touched. Refuses to write inside the Repo. Returns removal warnings.
 */
export async function savePreview(
  hadesHome: string,
  repo: string,
  preview: StoredPreview,
): Promise<{ path: string; warnings: string[] }> {
  const file = previewFile(hadesHome, repo, preview.previewId);
  assertOutsideRepo(repo, file);
  await mkdir(path.dirname(file), { recursive: true });
  const saved = await writeAtomic(file, JSON.stringify(preview));
  if (!saved) throw new HadesConfigError("could not save the preview; preview again");
  const warnings = await prunePreviews(path.dirname(file), preview.previewId);
  return { path: file, warnings };
}

/** Read the Stored preview `previewId` of this Repo. A bad id never touches the file system. */
export async function loadPreview(
  hadesHome: string,
  repo: string,
  previewId: string,
  now: number = Date.now(),
): Promise<PreviewLookup> {
  if (!isPreviewId(previewId)) return { status: "unknown" };
  let text: string;
  try {
    text = await readFile(previewFile(hadesHome, repo, previewId), "utf8");
  } catch {
    return { status: "unknown" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: "unknown", warning: `the Stored preview ${previewId} could not be read and was ignored` };
  }
  if (!isStoredPreview(parsed) || parsed.previewId !== previewId) {
    return { status: "unknown", warning: `the Stored preview ${previewId} is not valid and was ignored` };
  }
  // The filename already matched, but the content could have been edited in
  // place: recompute the canonical hash and refuse a tampered preview.
  if (previewIdForCanonical(canonicalJson(parsed.content)) !== parsed.previewId) {
    return { status: "unknown", warning: `the Stored preview ${previewId} is not valid and was ignored` };
  }
  const expires = Date.parse(parsed.expiresAt);
  if (!Number.isFinite(expires) || expires <= now) return { status: "expired" };
  return { status: "found", preview: parsed };
}

function isStoredPreview(value: unknown): value is StoredPreview {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate["schemaVersion"] === 1 &&
    isPreviewId(candidate["previewId"]) &&
    typeof candidate["builtAt"] === "string" &&
    typeof candidate["expiresAt"] === "string" &&
    "content" in candidate
  );
}

/**
 * Compare a Stored preview against freshly rebuilt content (built with the
 * Stored preview's build time). A mismatch gives a one-sentence reason and the
 * caller refuses without writing anything (Requirement 3.5).
 */
export function checkPreview(stored: StoredPreview, rebuiltContent: unknown): PreviewCheck {
  if (previewIdForCanonical(canonicalJson(rebuiltContent)) === stored.previewId) return { ok: true };
  return { ok: false, reason: "the preview no longer matches the current data, so preview again" };
}
