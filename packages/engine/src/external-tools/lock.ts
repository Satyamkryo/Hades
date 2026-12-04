import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import path from "node:path";

export const LOCK_STALE_MS = 60_000;
export const LOCK_POLL_MS = 1_000;
export const LOCK_HEARTBEAT_MS = 10_000;

export interface LockState {
  pid: number;
  startedAt: number;
  mtimeMs: number;
}

/** `<tool>/.install.lock`. */
export function lockFile(toolDir: string): string {
  return path.join(toolDir, ".install.lock");
}

async function readState(toolDir: string): Promise<LockState | undefined> {
  let text: string;
  try {
    text = await readFile(lockFile(toolDir), "utf8");
  } catch {
    return undefined;
  }
  const mtimeOfFile = async (): Promise<number | undefined> => {
    try {
      return (await stat(lockFile(toolDir))).mtimeMs;
    } catch {
      return undefined;
    }
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Malformed lock content: recover based on the lock file's actual age,
    // keeping incomplete locks in place during the grace period.
    const mtimeMs = await mtimeOfFile();
    if (mtimeMs === undefined) return undefined;
    return { pid: -1, startedAt: 0, mtimeMs };
  }
  const rec = parsed as { pid?: unknown; startedAt?: unknown };
  if (typeof rec.pid !== "number" || typeof rec.startedAt !== "number") {
    const mtimeMs = await mtimeOfFile();
    if (mtimeMs === undefined) return undefined;
    return { pid: -1, startedAt: 0, mtimeMs };
  }
  let mtimeMs = 0;
  try {
    mtimeMs = (await stat(lockFile(toolDir))).mtimeMs;
  } catch {
    return undefined;
  }
  return { pid: rec.pid, startedAt: rec.startedAt, mtimeMs };
}

/**
 * Try to take the tool lock once: `wx` create holding `{ pid, startedAt }`.
 * A lock not touched for 60 s is stale: removed, then `wx` tried again.
 * Stale takeover is serialized by re-reading just before removal: only a
 * contender that still observes the same stale state removes it, so a
 * replacement created after the stale observation is not deleted.
 * Returns true when this call now holds the lock.
 */
export async function tryAcquireLock(toolDir: string, now: number = Date.now()): Promise<boolean> {
  await mkdir(toolDir, { recursive: true });
  const file = lockFile(toolDir);
  try {
    await writeFile(file, JSON.stringify({ pid: process.pid, startedAt: now }), { flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const state = await readState(toolDir);
  if (state === undefined) {
    // Gone between the calls: try once more.
    try {
      await writeFile(file, JSON.stringify({ pid: process.pid, startedAt: now }), { flag: "wx" });
      return true;
    } catch {
      return false;
    }
  }
  if (now - state.mtimeMs <= LOCK_STALE_MS) return false;
  // Re-read before removal: if another contender already replaced the stale
  // lock (or the holder refreshed it), the observed state differs and this
  // contender backs off instead of deleting the replacement.
  const fresh = await readState(toolDir);
  if (
    fresh === undefined ||
    fresh.mtimeMs !== state.mtimeMs ||
    fresh.pid !== state.pid ||
    fresh.startedAt !== state.startedAt ||
    now - fresh.mtimeMs <= LOCK_STALE_MS
  ) {
    return false;
  }
  await rm(file, { force: true }).catch(() => undefined);
  try {
    await writeFile(file, JSON.stringify({ pid: process.pid, startedAt: now }), { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

/** Refresh the lock mtime (the holder's heartbeat), only when this process still owns it. */
export async function touchLock(toolDir: string, now: number = Date.now()): Promise<void> {
  const state = await readState(toolDir).catch(() => undefined);
  if (state === undefined || state.pid !== process.pid) return;
  const { utimes } = await import("node:fs/promises");
  const at = new Date(now);
  await utimes(lockFile(toolDir), at, at).catch(() => undefined);
}

/** Release the lock, only when this process still owns it. */
export async function releaseLock(toolDir: string): Promise<void> {
  const state = await readState(toolDir).catch(() => undefined);
  if (state !== undefined && state.pid !== process.pid && state.pid !== -1) return;
  // pid -1 (malformed lock we may have created after takeover) is released
  // only when we created it: re-check content is ours or malformed.
  if (state !== undefined && state.pid === -1) {
    // Malformed locks are never owned; only remove when stale to avoid
    // deleting another process's fresh malformed write.
    if (Date.now() - state.mtimeMs <= LOCK_STALE_MS) return;
  }
  await rm(lockFile(toolDir), { force: true }).catch(() => undefined);
}

export { readState as readLockState };
