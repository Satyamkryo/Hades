import { lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
 * Guard against tests touching the real `~/.hades`. It only reads: `readdir` and `lstat`
 * (names, sizes, mtimes), never file content, and never creates or changes anything.
 */
export function listRealHades(root: string = path.join(homedir(), ".hades")): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      // The dashboard's browser owns this folder and writes to it while its window is open.
      if (dir === root && name === "dashboard-profile") continue;
      const full = path.join(dir, name);
      try {
        const st = lstatSync(full);
        out.set(path.relative(root, full), `${st.isDirectory() ? "dir" : "file"} size=${st.size} mtimeMs=${st.mtimeMs}`);
        if (st.isDirectory() && !st.isSymbolicLink()) walk(full);
      } catch {
        // Vanished between readdir and lstat: recorded as absent.
      }
    }
  };
  try {
    lstatSync(root);
  } catch {
    return out; // no folder: an empty listing, so a folder that appears is a change too
  }
  walk(root);
  return out;
}

/** Differences between two listings, as readable lines. Empty when nothing changed. */
export function diffListings(before: Map<string, string>, after: Map<string, string>): string[] {
  const lines: string[] = [];
  for (const [name, info] of after) {
    const old = before.get(name);
    if (old === undefined) lines.push(`added: ${name}`);
    else if (old !== info) lines.push(`changed: ${name} (${old} -> ${info})`);
  }
  for (const name of before.keys()) if (!after.has(name)) lines.push(`removed: ${name}`);
  return lines;
}

/** Record the listing now; the returned function throws if the real `~/.hades` changed since. */
export function startRealHomeGuard(): () => void {
  const root = path.join(homedir(), ".hades");
  const before = listRealHades(root);
  return () => {
    const changes = diffListings(before, listRealHades(root));
    if (changes.length > 0) {
      throw new Error(
        `A test touched the real ${root}. Every test must pass a temp hadesHome.\n${changes.slice(0, 20).join("\n")}`,
      );
    }
  };
}
