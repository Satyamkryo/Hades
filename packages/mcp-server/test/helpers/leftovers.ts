import { readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Summoning temp folders left in the OS temp dir, by basename. */
export function summonLeftovers(): string[] {
  return readdirSync(os.tmpdir())
    .filter((n) => n.startsWith("hades-summon-") || n.startsWith("hades-patch-"))
    .sort();
}

/**
 * Poll until no NEW leftovers remain (or the timeout hits), returning what is
 * still there. Unregistration (git worktree list) happens before the folder
 * removal finishes, so a scan right after a run can catch a half-deleted dir;
 * polling absorbs that async tail. Empty husks are cleared as in
 * {@link remainingAfterHuskCleanup}; anything with content after the timeout is
 * a real leak.
 */
export async function awaitNoNewLeftovers(baseline: string[], timeoutMs = 15000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = remainingAfterHuskCleanup(summonLeftovers()).filter((n) => !baseline.includes(n));
    if (remaining.length === 0 || Date.now() > deadline) return remaining;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * Best-effort cleanup of transient empty husks, returning what remains.
 * A cancelled run unregisters its worktree and then removes the folder; on
 * Windows a transient file lock can make the bounded removal leave an EMPTY
 * dir behind even though the worktree itself is gone. Such husks are removed
 * here. Anything with content (a real leak) is returned so the caller fails.
 */
export function remainingAfterHuskCleanup(names: string[]): string[] {
  const remaining: string[] = [];
  for (const name of names) {
    const dir = path.join(os.tmpdir(), name);
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (error) {
      if (isNotFound(error)) continue; // Already gone.
      remaining.push(name); // Unreadable: do not treat it as cleaned up.
      continue;
    }
    if (entries.length !== 0) {
      remaining.push(name);
      continue;
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      remaining.push(name);
      continue;
    }
    try {
      readdirSync(dir);
      remaining.push(name); // Still there.
    } catch (error) {
      if (!isNotFound(error)) remaining.push(name); // Removed only if ENOENT.
    }
  }
  return remaining.sort();
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}
