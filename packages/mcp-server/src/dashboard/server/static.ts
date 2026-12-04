import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

const PATH_PATTERN = /^[A-Za-z0-9._/@-]+$/;

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

/**
 * Serve a file from one of the two build roots (`dist/dashboard/ui` for the
 * pages, `dist/dashboard/assets` for `/assets/`). The raw path is decoded
 * once and must match the allowlisted pattern, contain no `..` segment,
 * resolve inside its root and be a regular file with an allowlisted type.
 * Both roots are build copies inside the package, so nothing outside
 * `dist/dashboard/` is ever served.
 */
export async function resolveStaticFile(
  root: string,
  rawPath: string,
): Promise<{ file: string; contentType: string } | { error: "not-found" }> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { error: "not-found" };
  }
  if (!PATH_PATTERN.test(decoded)) return { error: "not-found" };
  const segments = decoded.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return { error: "not-found" };
  const ext = path.extname(decoded).toLowerCase();
  const contentType = CONTENT_TYPES[ext];
  if (contentType === undefined) return { error: "not-found" };
  const joined = path.join(root, ...segments);
  let realRoot: string;
  let realFile: string;
  try {
    realRoot = realpathSync.native(root);
    realFile = realpathSync.native(joined);
  } catch {
    return { error: "not-found" };
  }
  if (realFile !== realRoot && !realFile.startsWith(`${realRoot}${path.sep}`)) return { error: "not-found" };
  try {
    if (!(await stat(realFile)).isFile()) return { error: "not-found" };
  } catch {
    return { error: "not-found" };
  }
  return { file: realFile, contentType };
}
