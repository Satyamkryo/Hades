import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  canonicalRoot,
  findNewestWarding,
  findNewestVerdict,
  readLatestReport,
  type LatestReport,
} from "@hades/engine";
import type { ActivityLog } from "../activity/log.js";

const REPO_DIR_PATTERN = /^[0-9a-f]{16}$/;
const MAX_SCAN_FILE = 1024 * 1024;

export interface HomeRepo {
  id: string;
  name: string;
  root: string;
  live: boolean;
  lastSeen: string | null;
  criticalOmens: number | null;
  escaped: number | null;
  buried: number | null;
  findings: number | null;
}

function repoIdOf(canonical: string): string {
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

interface SavedHit {
  repo: string;
  root: string;
  lastSeen: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every small JSON file among a repo folder's saved-result dirs, newest first. */
async function savedFilesByMtime(hadesHome: string, id: string): Promise<{ path: string; mtimeMs: number }[]> {
  const dirs = ["verdicts", "reports", "wardings", "judgments"];
  const out: { path: string; mtimeMs: number }[] = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = await readdir(path.join(hadesHome, id, dir));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(hadesHome, id, dir, name);
      try {
        const st = await stat(file);
        if (!st.isFile() || st.size > MAX_SCAN_FILE) continue;
        out.push({ path: file, mtimeMs: st.mtimeMs });
      } catch {
        // A file that went away is ignored.
      }
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

/** The newest small JSON file among a repo folder's saved-result dirs, by mtime. */
async function newestSavedFile(hadesHome: string, id: string): Promise<{ path: string; mtimeMs: number } | undefined> {
  const all = await savedFilesByMtime(hadesHome, id);
  return all[0];
}

/** The root of one repo folder, learned only from its saved results. */
export async function resolveRepoRoot(hadesHome: string, id: string): Promise<string | undefined> {
  if (!REPO_DIR_PATTERN.test(id)) return undefined;
  let st;
  try {
    st = await stat(path.join(hadesHome, id));
  } catch {
    return undefined;
  }
  if (!st.isDirectory()) return undefined;
  const hit = await rootOf(hadesHome, id);
  return hit?.root;
}

/** Learn one repo folder's root from the `repo` field of its newest saved result. */
async function rootOf(hadesHome: string, id: string): Promise<SavedHit | undefined> {
  // If the newest file is invalid or has no repo field, try older
  // candidates by mtime; every candidate keeps the canonical-root hash check.
  const candidates = await savedFilesByMtime(hadesHome, id);
  for (const best of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(best.path, "utf8"));
    } catch {
      continue;
    }
    if (!isRecord(parsed) || typeof parsed["repo"] !== "string") continue;
    const root = parsed["repo"] as string;
    // Only a root whose id equals the folder name is trusted.
    try {
      if (repoIdOf(canonicalRoot(root)) !== id) continue;
    } catch {
      continue;
    }
    let exists = false;
    try {
      exists = (await stat(root)).isDirectory();
    } catch {
      continue;
    }
    if (!exists) continue;
    return { repo: root, root, lastSeen: best.mtimeMs };
  }
  return undefined;
}

function newestMtime(hadesHome: string, id: string): Promise<number | undefined> {
  return newestSavedFile(hadesHome, id).then((b) => b?.mtimeMs);
}

export interface HomeData {
  repos: HomeRepo[];
  totals: { repos: number; lastJudgedAt: string | null; criticalOmens: number };
}

let cached: { at: number; data: HomeData } | undefined;

/**
 * Every repo Hades has saved results for: the root comes only from the
 * `repo` field of a saved result, and only when its id matches the folder.
 * Cached for 5 s.
 */
export async function readHome(hadesHome: string, activity: ActivityLog, env: NodeJS.ProcessEnv): Promise<HomeData> {
  const now = Date.now();
  if (cached !== undefined && now - cached.at < 5000) return cached.data;
  const data = await buildHome(hadesHome, activity, env);
  cached = { at: now, data };
  return data;
}

/** Drop the Home cache (tests only). */
export function clearHomeCache(): void {
  cached = undefined;
}

async function buildHome(hadesHome: string, activity: ActivityLog, env: NodeJS.ProcessEnv): Promise<HomeData> {
  void env;
  let entries: string[];
  try {
    entries = await readdir(hadesHome);
  } catch {
    return { repos: [], totals: { repos: 0, lastJudgedAt: null, criticalOmens: 0 } };
  }
  const liveIds = new Set<string>();
  for (const call of activity.callsSnapshot) {
    if (call.repo !== undefined) liveIds.add(call.repo.id);
  }
  const hits: { id: string; root: string; lastSeen: number }[] = [];
  for (const entry of entries) {
    if (!REPO_DIR_PATTERN.test(entry)) continue;
    let st;
    try {
      st = await stat(path.join(hadesHome, entry));
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    const hit = await rootOf(hadesHome, entry);
    if (hit === undefined) continue;
    const seen = (await newestMtime(hadesHome, entry)) ?? hit.lastSeen;
    hits.push({ id: entry, root: hit.root, lastSeen: seen });
  }
  hits.sort((a, b) => b.lastSeen - a.lastSeen);
  const repos: HomeRepo[] = [];
  let lastJudgedAt: string | null = null;
  let criticalOmens = 0;
  for (const hit of hits.slice(0, 50)) {
    const name = path.basename(hit.root);
    let critical: number | null = null;
    let judgedAt: string | null = null;
    try {
      const { found } = await findNewestVerdict(hadesHome, hit.root);
      if (found !== undefined) {
        critical = found.verdict.counts.critical;
        judgedAt = found.verdict.updatedAt;
        criticalOmens += found.verdict.counts.critical;
        if (lastJudgedAt === null || judgedAt > lastJudgedAt) lastJudgedAt = judgedAt;
      }
    } catch {
      // A repo whose verdict cannot be read is still listed.
    }
    let escaped: number | null = null;
    let buried: number | null = null;
    let findings: number | null = null;
    try {
      const latest: LatestReport = await readLatestReport(hit.root, { hadesHome, migrate: false });
      if (latest.found) {
        escaped = latest.report.totals.escaped;
        buried = latest.report.totals.buried;
      }
    } catch {
      // No Underworld report yet.
    }
    try {
      const { found } = await findNewestWarding(hadesHome, hit.root);
      if (found !== undefined) findings = found.report.findings.length;
    } catch {
      // No Warding report yet.
    }
    repos.push({
      id: hit.id,
      name,
      root: hit.root,
      live: liveIds.has(hit.id),
      lastSeen: new Date(hit.lastSeen).toISOString(),
      criticalOmens: critical,
      escaped,
      buried,
      findings,
    });
  }
  return { repos, totals: { repos: repos.length, lastJudgedAt, criticalOmens } };
}
