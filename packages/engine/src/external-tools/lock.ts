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
  await rm(file, { force: true }).catch(() => undefined);
  try {
    await writeFile(file, JSON.stringify({ pid: process.pid, startedAt: now }), { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

/** Refresh the lock mtime (the holder's heartbeat). */
export async function touchLock(toolDir: string, now: number = Date.now()): Promise<void> {
  const { utimes } = await import("node:fs/promises");
  const at = new Date(now);
  await utimes(lockFile(toolDir), at, at).catch(() => undefined);
}

/** Release the lock. */
export async function releaseLock(toolDir: string): Promise<void> {
  await rm(lockFile(toolDir), { force: true }).catch(() => undefined);
}

export { readState as readLockState };
