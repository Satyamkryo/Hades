import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { HadesAbortError, HadesConfigError } from "../errors.js";
import { assertOutsideRepo, canonicalForComparison } from "../home/inside.js";
import { verdictsDir } from "../home/layout.js";
import type { StoredBriefV1 } from "./brief-store.js";
import { assertJudgmentId, isJudgmentId } from "./ids.js";
import { storedOmenSchema, type Omen, type StoredOmen } from "./omen-schema.js";
import type { ResolvedTarget } from "./types.js";
import { duplicateKey, type VerdictState } from "./validate.js";

/** At most this many verdict files are kept per Repo folder (Requirement 13.6). */
export const MAX_VERDICTS = 200;
const LOCK_RETRY_MS = 50;
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const RENAME_TRIES = 5;
const RENAME_WAIT_MS = 50;

export interface VerdictCounts {
  critical: number;
  warning: number;
  nitpick: number;
}

/** The Repo's own pull request, saved when a `pr` Target's verdict is first written (Requirement 14.1). */
export interface VerdictPullRequest {
  host: string;
  project: string;
  number: number;
  link: string;
  baseSha: string;
  headSha: string;
}

export interface VerdictV1 {
  schemaVersion: 1;
  judgmentId: string;
  repo: string;
  target: ResolvedTarget;
  baseSide: string;
  newSide: string;
  headAtJudge: string | null;
  pullRequest?: VerdictPullRequest;
  createdAt: string;
  updatedAt: string;
  summary?: string;
  nextOmenNumber: number;
  omens: StoredOmen[];
  counts: VerdictCounts;
}

const targetKinds = ["uncommitted", "staged", "commit", "range", "branch", "unpushed", "pushed", "pr"] as const;

export const verdictSchema = z
  .object({
    schemaVersion: z.literal(1),
    judgmentId: z.string().regex(/^j-[0-9a-f]{12}-[0-9a-f]{16}$/),
    repo: z.string().min(1),
    target: z
      .object({
        kind: z.enum(targetKinds),
        baseSide: z.string(),
        newSide: z.string(),
        baseRef: z.string().optional(),
        fallback: z.literal("default-branch").optional(),
        mergeCommit: z.literal(true).optional(),
        pr: z.number().int().optional(),
      })
      .strict(),
    baseSide: z.string(),
    newSide: z.string(),
    headAtJudge: z.string().nullable(),
    pullRequest: z
      .object({
        host: z.string().min(1),
        project: z.string().min(1),
        number: z.number().int().positive(),
        link: z.string().min(1),
        baseSha: z.string(),
        headSha: z.string(),
      })
      .strict()
      .optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
    summary: z.string().optional(),
    nextOmenNumber: z.number().int().positive(),
    omens: z.array(storedOmenSchema),
    counts: z
      .object({ critical: z.number().int(), warning: z.number().int(), nitpick: z.number().int() })
      .strict(),
  })
  .strict();

function countOmens(omens: readonly StoredOmen[]): VerdictCounts {
  const counts: VerdictCounts = { critical: 0, warning: 0, nitpick: 0 };
  for (const o of omens) counts[o.severity]++;
  return counts;
}

function verdictFile(hadesHome: string, repo: string, id: string): string {
  assertJudgmentId(id);
  return path.join(verdictsDir(hadesHome, repo), `${id}.json`);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// In-process serialisation: one chain per verdict file, so calls in one Server run one by one.
const chains = new Map<string, Promise<void>>();

async function inChain<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = chains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => mine);
  chains.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (chains.get(key) === tail) chains.delete(key);
  }
}

/** Whether `pid` names a live process (`ESRCH` means dead; anything else means alive). */
function ownerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** The owning pid of a lock token `<pid>:<random>`, or `undefined` when unparsable. */
function lockOwner(token: string): number | undefined {
  const pid = Number(token.split(":", 1)[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/** Remove only our own lock: a stale remover or a later owner may have replaced the file. */
async function releaseLock(lockPath: string, token: string): Promise<void> {
  try {
    if ((await readFile(lockPath, "utf8")) === token) await rm(lockPath, { force: true });
  } catch {
    // The lock is already gone; nothing to release.
  }
}

/**
 * Take the lock file `<id>.lock` (created exclusively) and return the owner's token, held
 * through validation and verdict writing by the caller. A lock older than 30 s whose owner
 * process is dead may be removed once; a lock owned by a live process (even a paused one) is
 * never removed, so a paused writer cannot lose the lock and later overwrite another caller.
 * Just before removing, the mtime and token are re-read and must be unchanged, so a waiter
 * never removes a replacement lock created after its first look. After creating, the token is
 * read back and must match, so two waiters racing a removal cannot both enter the write
 * section. A permission failure (`EACCES`) is permanent and throws at once instead of
 * retrying until the timeout.
 */
async function acquireLock(lockPath: string): Promise<string> {
  const token = `${process.pid}:${randomBytes(8).toString("hex")}`;
  const started = Date.now();
  let removedStale = false;
  for (;;) {
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(token, "utf8");
      } finally {
        await handle.close();
      }
      try {
        if ((await readFile(lockPath, "utf8")) === token) return token;
      } catch {
        // The file went away between creation and verification: try again.
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES") throw new HadesConfigError(`the verdict lock cannot be written: ${lockPath}`);
      if (code !== "EEXIST" && code !== "EPERM") throw error;
    }
    if (!removedStale) {
      let remove = false;
      try {
        const st = await stat(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          const content = await readFile(lockPath, "utf8");
          const owner = lockOwner(content);
          if (owner !== undefined && !ownerAlive(owner)) {
            // Re-validate just before removing: never delete a replacement lock.
            const again = await stat(lockPath);
            const contentAgain = await readFile(lockPath, "utf8");
            remove = again.mtimeMs === st.mtimeMs && contentAgain === content;
          }
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EACCES" || code === "EPERM") throw new HadesConfigError(`the verdict lock cannot be read: ${lockPath}`);
        // ENOENT or a torn read: the lock changed under us; retry through the bounded path.
      }
      if (remove) {
        removedStale = true;
        await rm(lockPath, { force: true });
        continue;
      }
    }
    if (Date.now() - started > LOCK_TIMEOUT_MS) throw new HadesConfigError("the verdict is busy; try again");
    await sleep(LOCK_RETRY_MS);
  }
}

/**
 * Take the lock file without waiting: the token when acquired, `null` when another update
 * holds it. A stale lock whose owner is dead is reclaimed once (re-validated before removal);
 * anything else is left alone.
 */
async function tryAcquireLock(lockPath: string): Promise<string | null> {
  const token = `${process.pid}:${randomBytes(8).toString("hex")}`;
  try {
    const handle = await open(lockPath, "wx");
    try {
      await handle.writeFile(token, "utf8");
    } finally {
      await handle.close();
    }
    try {
      if ((await readFile(lockPath, "utf8")) === token) return token;
    } catch {
      // Lost to a concurrent remover; fall through to null.
    }
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  try {
    const st = await stat(lockPath);
    if (Date.now() - st.mtimeMs <= LOCK_STALE_MS) return null;
    const content = await readFile(lockPath, "utf8");
    const owner = lockOwner(content);
    if (owner === undefined || ownerAlive(owner)) return null;
    const again = await stat(lockPath);
    if (again.mtimeMs !== st.mtimeMs || (await readFile(lockPath, "utf8")) !== content) return null;
  } catch {
    return null;
  }
  await rm(lockPath, { force: true });
  try {
    const handle = await open(lockPath, "wx");
    try {
      await handle.writeFile(token, "utf8");
    } finally {
      await handle.close();
    }
    if ((await readFile(lockPath, "utf8")) === token) return token;
    return null;
  } catch {
    return null;
  }
}

async function readCurrent(file: string, expectedId: string): Promise<VerdictV1 | null> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new HadesConfigError("the saved verdict could not be read");
  }
  try {
    const parsed = verdictSchema.safeParse(JSON.parse(text));
    if (parsed.success && parsed.data.judgmentId === expectedId) return parsed.data as VerdictV1;
  } catch {
    // fall through
  }
  throw new HadesConfigError("the saved verdict for this Judgment is not valid, so new Omens were not added; call judge again to start a new Judgment");
}

/** Write `file` atomically: a temporary file in the same folder, then `rename`, retried on Windows locks. */
export async function writeAtomic(file: string, text: string): Promise<boolean> {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await writeFile(tmp, text, { encoding: "utf8", flag: "wx" });
    for (let attempt = 1; ; attempt++) {
      try {
        await rename(tmp, file);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const retry = code === "EPERM" || code === "EBUSY" || code === "EACCES";
        if (!retry || attempt >= RENAME_TRIES) throw error;
        await sleep(RENAME_WAIT_MS);
      }
    }
  } catch {
    await rm(tmp, { force: true }).catch(() => undefined);
    return false;
  }
}

/**
 * Keep at most 200 verdict files: remove the oldest by name (ids sort by creation time). A
 * candidate is removed only while holding its per-verdict lock, so a concurrent update cannot
 * lose its verdict; candidates whose lock is held by an update are skipped.
 */
async function capVerdicts(dir: string, keepId: string): Promise<string[]> {
  const warnings: string[] = [];
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return warnings;
  }
  const ids = names
    .filter((n) => n.endsWith(".json") && isJudgmentId(n.slice(0, -5)))
    .map((n) => n.slice(0, -5))
    .sort();
  const locked = new Set(names.filter((n) => n.endsWith(".lock")).map((n) => n.slice(0, -5)));
  let excess = ids.length - MAX_VERDICTS;
  for (const id of ids) {
    if (excess <= 0) break;
    if (id === keepId || locked.has(id)) continue;
    const candidateLock = path.join(dir, `${id}.lock`);
    let token: string | null = null;
    try {
      token = await tryAcquireLock(candidateLock);
    } catch {
      warnings.push(`the old verdict ${id} could not be removed`);
      continue;
    }
    if (token === null) continue; // locked by an update; deletion is unsafe while it writes.
    try {
      await rm(path.join(dir, `${id}.json`), { force: true });
      excess--;
    } catch {
      warnings.push(`the old verdict ${id} could not be removed`);
    } finally {
      await releaseLock(candidateLock, token);
    }
  }
  return warnings;
}

/** What the caller decides inside the lock, from the verdict as it is right now. */
export interface Computed<T> {
  accepted: Omen[];
  /** Replaces the stored summary when set. */
  summary?: string;
  /** Write the verdict even when nothing was accepted (an empty verdict or a new summary). */
  write: boolean;
  value: T;
}

export interface UpdateResult<T> {
  /** The verdict after this call (not written when `saved` is false). `null` when nothing exists. */
  verdict: VerdictV1 | null;
  /** The Omens this call added, with their ids. */
  added: StoredOmen[];
  path: string | null;
  saved: boolean;
  value: T;
  warnings: string[];
}

function newVerdict(brief: StoredBriefV1, nowIso: string): VerdictV1 {
  const verdict: VerdictV1 = {
    schemaVersion: 1,
    judgmentId: brief.judgmentId,
    repo: brief.repo,
    target: brief.target,
    baseSide: brief.target.baseSide,
    newSide: brief.target.newSide,
    headAtJudge: brief.headAtCreation,
    createdAt: nowIso,
    updatedAt: nowIso,
    nextOmenNumber: 1,
    omens: [],
    counts: { critical: 0, warning: 0, nitpick: 0 },
  };
  const pullRequest = pullRequestFor(brief);
  if (pullRequest !== undefined) verdict.pullRequest = pullRequest;
  return verdict;
}

/**
 * The `pullRequest` section for a `pr` Target's verdict, taken from the Stored
 * brief when the verdict is first written (Requirement 14.1): the number from
 * the resolved target, host/project/link from the brief's pull request URL,
 * base and head SHAs from the verdict's own sides. Absent when the brief has
 * no pull request details or its link does not parse, so older verdicts read
 * unchanged.
 */
function pullRequestFor(brief: StoredBriefV1): VerdictPullRequest | undefined {
  if (brief.target.kind !== "pr" || brief.pr === undefined) return undefined;
  const link = brief.pr.url;
  let host: string;
  let project: string;
  let number: number;
  try {
    const parsed = new URL(link);
    host = parsed.hostname.toLowerCase();
    const match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9][0-9]{0,8})\/?$/.exec(parsed.pathname);
    if (match === null) return undefined;
    project = `${match[1]}/${match[2]}`.toLowerCase();
    number = Number(match[3]);
  } catch {
    return undefined;
  }
  if (brief.target.pr !== number) return undefined;
  return { host, project, number, link, baseSha: brief.target.baseSide, headSha: brief.target.newSide };
}

/**
 * Run `fn` inside the Judgment lock: in-process serialisation plus the
 * `verdicts/<id>.lock` file (retry every 50 ms up to 10 s; a lock older than
 * 30 s whose owner is dead may be removed once). Moved out of `updateVerdict`
 * unchanged so Warding can reuse the same lock for its `ward` section.
 */
export async function withJudgmentLock<T>(
  hadesHome: string,
  repo: string,
  judgmentId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const dir = verdictsDir(hadesHome, repo);
  const file = verdictFile(hadesHome, repo, judgmentId);
  assertOutsideRepo(repo, file);
  return inChain(file, async () => {
    await mkdir(dir, { recursive: true });
    const lock = path.join(dir, `${judgmentId}.lock`);
    const token = await acquireLock(lock);
    try {
      return await fn();
    } finally {
      await releaseLock(lock, token);
    }
  });
}

/**
 * Add Omens to the verdict of a Judgment (Requirement 13). Calls for one `judgmentId` run one at
 * a time: in this process through a promise chain, across processes through a lock file
 * `verdicts/<id>.lock` (retry every 50 ms up to 10 s; a lock older than 30 s is stale and
 * removed once; the lock holds an owner token and the releaser only removes its own token).
 * The work inside the lock is local only (one `cat-file` git call, filesystem reads/writes;
 * no host or LLM call), so a live hold stays well below the 30 s stale threshold.
 * Inside the lock: read the current verdict, let `compute` validate against it,
 * merge, write atomically. A cancelled call (`signal`) is checked once before the write; after
 * that the write completes, so all of a call's Omens are saved or none. If the write fails the
 * result has `saved: false`, `path: null` and a warning. Never writes inside the Repo.
 */
export async function updateVerdict<T>(
  hadesHome: string,
  brief: StoredBriefV1,
  opts: { now: number; signal?: AbortSignal },
  compute: (state: VerdictState) => Promise<Computed<T>>,
): Promise<UpdateResult<T>> {
  const dir = verdictsDir(hadesHome, brief.repo);
  const file = verdictFile(hadesHome, brief.repo, brief.judgmentId);
  assertOutsideRepo(brief.repo, file);
  const warnings: string[] = [];
  const nowIso = new Date(opts.now).toISOString();
  const run = async (current: VerdictV1 | null, allowWrite: boolean): Promise<UpdateResult<T>> => {
    const state: VerdictState = {
      keys: new Map((current?.omens ?? []).map((o) => [duplicateKey(o), o.id])),
      count: current?.omens.length ?? 0,
    };
    const computed = await compute(state);
    const base = current ?? newVerdict(brief, nowIso);
    let next = base.nextOmenNumber;
    const added: StoredOmen[] = computed.accepted.map((omen) => ({ ...omen, id: `o${next++}`, acceptedAt: nowIso }));
    const omens = [...base.omens, ...added];
    const verdict: VerdictV1 = {
      ...base,
      updatedAt: nowIso,
      nextOmenNumber: next,
      omens,
      counts: countOmens(omens),
      ...(computed.summary !== undefined ? { summary: computed.summary } : {}),
    };
    if (!computed.write) {
      return { verdict: current, added: [], path: current === null ? null : file, saved: true, value: computed.value, warnings };
    }
    if (opts.signal?.aborted) throw new HadesAbortError();
    if (!allowWrite) {
      // No lock could be taken (the verdict folder is unavailable): validation only. Never
      // rename or otherwise persist a verdict without holding the lock.
      return { verdict, added, path: null, saved: false, value: computed.value, warnings };
    }
    const saved = await writeAtomic(file, JSON.stringify(verdict));
    if (!saved) warnings.push("the verdict could not be saved; the accepted Omens are not stored");
    else if (current === null) warnings.push(...(await capVerdicts(dir, brief.judgmentId)));
    return { verdict, added, path: saved ? file : null, saved, value: computed.value, warnings };
  };

  try {
    await mkdir(dir, { recursive: true });
  } catch {
    // No folder, no lock and no save: validate anyway and report the Omens as not saved.
    const result = await run(null, false);
    return { ...result, path: null, saved: false, warnings: [...result.warnings, "the verdict could not be saved; the accepted Omens are not stored"] };
  }
  return withJudgmentLock(hadesHome, brief.repo, brief.judgmentId, async () => {
    return run(await readCurrent(file, brief.judgmentId), true);
  });
}

/** Result of looking a verdict up. `unknown` means "call judge again". */
export type VerdictLookup = { status: "found"; verdict: VerdictV1 } | { status: "unknown" };

/**
 * Find a Stored verdict by id without knowing its Repo, built like
 * `findBriefById`: look in every Repo folder under Hades home. Only the
 * pattern-checked id becomes part of a path.
 */
export async function findVerdictById(hadesHome: string, id: string): Promise<VerdictLookup> {
  if (!isJudgmentId(id)) return { status: "unknown" };
  let entries: string[];
  try {
    entries = await readdir(hadesHome);
  } catch {
    return { status: "unknown" };
  }
  for (const entry of entries) {
    const file = path.join(hadesHome, entry, "verdicts", `${id}.json`);
    try {
      if (!(await stat(file)).isFile()) continue;
    } catch {
      continue; // not in this folder
    }
    let parsed: ReturnType<typeof verdictSchema.safeParse>;
    try {
      parsed = verdictSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    } catch {
      continue;
    }
    if (parsed.success && parsed.data.judgmentId === id) {
      return { status: "found", verdict: parsed.data as VerdictV1 };
    }
  }
  return { status: "unknown" };
}

export interface NewestVerdict {
  verdict: VerdictV1;
  path: string;
  mtimeMs: number;
}

function sameRepo(a: string, b: string): boolean {
  try {
    return canonicalForComparison(a) === canonicalForComparison(b);
  } catch {
    return a === b;
  }
}

/**
 * The newest verdict of a Repo, with the rules of `resurrection_report`: the 50 newest files
 * by modification time (the time of the last submit), invalid files skipped with one warning
 * each, and the first whose `repo` is this Repo. Writes nothing.
 */
export async function findNewestVerdict(
  hadesHome: string,
  repoRoot: string,
): Promise<{ found?: NewestVerdict; warnings: string[] }> {
  const warnings: string[] = [];
  const dir = verdictsDir(hadesHome, repoRoot);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { warnings };
  }
  const withTime: { name: string; mtimeMs: number }[] = [];
  for (const name of names.filter((n) => n.endsWith(".json") && isJudgmentId(n.slice(0, -5)))) {
    try {
      withTime.push({ name, mtimeMs: (await stat(path.join(dir, name))).mtimeMs });
    } catch {
      warnings.push(`skipped verdict ${name}: it could not be read`);
    }
  }
  withTime.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : -1));
  // Read and stat each verdict through one open file handle, so the mtime matches the
  // contents. A file that changed between the ranking stat and its read makes the ranking
  // stale: reconsider the order by the authoritative handle mtimes before returning.
  const read: { name: string; text: string | null; observed: number }[] = [];
  for (const { name, mtimeMs } of withTime.slice(0, 50)) {
    const file = path.join(dir, name);
    try {
      const handle = await open(file, "r");
      try {
        read.push({ name, text: await handle.readFile("utf8"), observed: (await handle.stat()).mtimeMs });
      } finally {
        await handle.close();
      }
    } catch {
      warnings.push(`skipped verdict ${name}: it could not be read`);
      read.push({ name, text: null, observed: mtimeMs });
    }
  }
  if (read.some((r, i) => r.observed !== withTime[i]!.mtimeMs)) {
    read.sort((a, b) => b.observed - a.observed || (a.name < b.name ? 1 : -1));
  }
  for (const { name, text, observed } of read) {
    if (text === null) continue;
    const file = path.join(dir, name);
    let parsed: ReturnType<typeof verdictSchema.safeParse>;
    try {
      parsed = verdictSchema.safeParse(JSON.parse(text));
    } catch {
      warnings.push(`skipped verdict ${name}: it could not be read`);
      continue;
    }
    if (!parsed.success || parsed.data.judgmentId !== name.slice(0, -5)) {
      warnings.push(`skipped verdict ${name}: it is not valid`);
      continue;
    }
    if (sameRepo(parsed.data.repo, repoRoot)) {
      return { found: { verdict: parsed.data as VerdictV1, path: file, mtimeMs: observed }, warnings };
    }
  }
  return { warnings };
}
