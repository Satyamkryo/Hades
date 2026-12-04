import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { readArchiveRecord, sha256Hex, ARCHIVE_STEERING_MARKER } from "@hades/engine";

const MAX_ARCHIVE_BYTES = 64 * 1024;

export type ArchiveData =
  | { found: false; reason: "missing" | "no-marker" | "too-large" | "not-a-file" }
  | {
      found: true;
      path: string;
      bytes: number;
      text: string;
      builtAt?: string;
      head?: string;
      entries: Record<string, number>;
      matchesRecord: boolean;
    };

/**
 * The Archive Steering file, shown exactly as written. The Hook row is fixed
 * copy ("not written yet"): the Hook file is paused, so nothing warns on edit
 * yet. Missing, marker-less, oversized or non-regular files give the empty
 * state without showing file text.
 */
export async function readArchive(
  hadesHome: string,
  _id: string,
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<ArchiveData> {
  void _id;
  void env;
  const rel = path.join(".kiro", "steering", "hades-archive.md");
  const file = path.join(root, ".kiro", "steering", "hades-archive.md");
  let st;
  try {
    st = await lstat(file);
  } catch {
    return { found: false, reason: "missing" };
  }
  if (!st.isFile()) return { found: false, reason: "not-a-file" };
  if (st.size > MAX_ARCHIVE_BYTES) return { found: false, reason: "too-large" };
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return { found: false, reason: "missing" };
  }
  if (!text.includes(ARCHIVE_STEERING_MARKER)) return { found: false, reason: "no-marker" };
  const entries: Record<string, number> = {};
  let section: string | undefined;
  for (const line of text.split("\n")) {
    const heading = /^##\s+(.*)\s*$/.exec(line);
    if (heading !== null) {
      section = heading[1]!.trim();
      entries[section] = 0;
    } else if (section !== undefined && line.startsWith("- ")) {
      // Count real entries only: not "- No ... recorded.", not the gitleaks
      // note, and "- and N more ..." adds N.
      const item = line.trim();
      const more = /^- and (\d+) more\b/.exec(item);
      if (more !== null) entries[section]! += Number(more[1]);
      else if (!/^- No .* recorded\.$/.test(item) && !item.startsWith("- gitleaks:")) entries[section]! += 1;
    }
  }
  let builtAt: string | undefined;
  let head: string | undefined;
  const built = /^Built\s+(.*?)\s+from\s+HEAD\s+([0-9a-f]{7,40})\./m.exec(text);
  if (built !== null) {
    builtAt = built[1]!;
    head = built[2]!;
  }
  let matchesRecord = false;
  try {
    const record = await readArchiveRecord(hadesHome, root);
    const hash = record?.files["steering"]?.hash;
    matchesRecord = hash !== undefined && hash === sha256Hex(Buffer.from(text, "utf8"));
  } catch {
    matchesRecord = false;
  }
  return {
    found: true,
    path: ".kiro/steering/hades-archive.md",
    bytes: st.size,
    text,
    ...(builtAt !== undefined ? { builtAt } : {}),
    ...(head !== undefined ? { head } : {}),
    entries,
    matchesRecord,
  };
}
