import path from "node:path";
import type { SharedHostBudget } from "../ask/ask-history.js";
import { normalizeTargetFile } from "../ask/options.js";
import { canonicalRoot } from "../cache/repo-id.js";
import { HadesAbortError, HadesConfigError, GitError } from "../errors.js";
import { defaultHadesHome } from "../home/layout.js";
import { readHostSettings } from "../hosts/config.js";
import { createHost } from "../hosts/create.js";
import { remoteHostBudgetLimit } from "../hosts/labels.js";
import { readRemoteTarget } from "../hosts/remote.js";
import type { GitHost, HostPullDetails } from "../hosts/types.js";
import { validateRepo } from "../repo/validate.js";
import { BRIEF_TTL_MS, cleanupBriefs, readBrief, saveBrief, type StoredBrief } from "./brief-store.js";
import { applyLimits, classifyFiles } from "./classify.js";
import { readContext } from "./context.js";
import { JudgmentParseError, type DiffFile } from "./diff-parse.js";
import { readHistory, type BriefSource } from "./history.js";
import { createJudgmentId } from "./ids.js";
import { computeLayout, renderPage, type BriefFile, type JudgmentPage } from "./layout.js";
import { readPullRequest } from "./pull-request.js";
import { redactBrief } from "./redact-brief.js";
import { redactFiles } from "./redact-lines.js";
import { makeSecretRedactor } from "../secrets/redact.js";
import { readTarget } from "./targets.js";
import type {
  CommitEntry,
  JudgeDeps,
  JudgeInput,
  ResolvedTarget,
  TargetInput,
  TargetRead,
} from "./types.js";

export type { JudgmentPage } from "./layout.js";

export type JudgeResult =
  | { empty: true; target: ResolvedTarget; warnings: string[] }
  | JudgmentPage;

const MAX_FILES_INPUT = 300;
const HOST_TIMEOUT_MS = 10_000;
const UNKNOWN = "This Judgment is unknown or expired; call judge again without judgmentId";
const SUMMONING_NOTE = "a Summoning is running; Escaped souls come from the latest saved report";

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new HadesAbortError();
}

/** `files` as the brief stores it: normalised, no duplicates, in sorted order. */
function normalizeFiles(files: readonly string[] | undefined): string[] | undefined {
  if (files === undefined) return undefined;
  if (files.length < 1 || files.length > MAX_FILES_INPUT) {
    throw new HadesConfigError(`files must list from 1 to ${MAX_FILES_INPUT} paths`);
  }
  return [...new Set(files.map((p) => normalizeTargetFile("", p)))].sort();
}

/** The `pr` Target is stored by number, so a link and a number for the same pull request agree. */
function storedTarget(target: TargetInput, resolved: ResolvedTarget): TargetInput {
  return target.kind === "pr" && resolved.pr !== undefined ? { kind: "pr", number: resolved.pr } : target;
}

function stable(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );
}

/** Parse a pull-request URL into host, project and number; null when not a PR link. */
function parsePrUrl(url: string): { host: string; project: string; number: number } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") return null;
  const m = /^\/([^/]+)\/([^/]+)\/pull\/([1-9][0-9]{0,8})\/?$/.exec(parsed.pathname);
  if (m === null) return null;
  return { host: parsed.hostname.toLowerCase(), project: `${m[1]}/${m[2]}`.toLowerCase(), number: Number(m[3]) };
}

/** Does a later call's `target` and `files` equal the Stored brief's? */
function sameInput(stored: StoredBrief, input: JudgeInput): boolean {
  if (input.target !== undefined) {
    const given = input.target;
    const have = stored.input.target;
    if (given.kind === "pr" && have.kind === "pr") {
      if (given.number !== undefined) {
        if (given.number !== have.number) return false;
      } else if (given.url !== undefined) {
        const givenParsed = parsePrUrl(given.url);
        if (givenParsed === null || givenParsed.number !== have.number) return false;
        const storedUrl = stored.pr?.url;
        if (storedUrl !== undefined) {
          const storedParsed = parsePrUrl(storedUrl);
          if (storedParsed === null) return false;
          if (givenParsed.host !== storedParsed.host || givenParsed.project !== storedParsed.project) return false;
          if (givenParsed.number !== storedParsed.number) return false;
        }
      }
    } else if (given.kind === "pushed" && have.kind === "pushed") {
      if ((given.count ?? 5) !== (have.count ?? 5)) return false;
    } else if (stable(given) !== stable(have)) {
      return false;
    }
  }
  if (input.files !== undefined) {
    const given = normalizeFiles(input.files);
    if (stable(given) !== stable(stored.input.files)) return false;
  }
  return true;
}

async function laterPage(repo: string, input: JudgeInput, hadesHome: string, now: number): Promise<JudgmentPage> {
  let root: string;
  try {
    if (!path.isAbsolute(repo)) throw new Error("relative");
    root = canonicalRoot(repo);
  } catch {
    throw new HadesConfigError(`Repo path does not exist or is not absolute: ${repo}`);
  }
  const found = await readBrief(hadesHome, root, input.judgmentId as string, now);
  if (found.status !== "found") throw new HadesConfigError(UNKNOWN);
  const brief = found.brief;
  if (!sameInput(brief, input)) throw new HadesConfigError("target and files must match the Judgment");
  const page = input.page ?? 1;
  const count = brief.layout.length;
  if (!Number.isInteger(page) || page < 1 || page > count) {
    throw new HadesConfigError(`page must be between 1 and ${count}`);
  }
  return renderPage(brief, page);
}

/** Turn a git failure on the diff into the tool errors of the design. */
function diffError(error: unknown): unknown {
  if (error instanceof JudgmentParseError) return new HadesConfigError("could not read the git diff");
  if (error instanceof GitError && /maxBuffer/i.test(`${error.message} ${error.stderr}`)) {
    return new HadesConfigError("the diff is too large; narrow the target or commit range");
  }
  return error;
}

interface Read {
  target: ResolvedTarget;
  files: DiffFile[];
  commits: CommitEntry[];
  moreCommits: boolean;
  treeFiles: string[];
  historyAt: string | undefined;
  warnings: string[];
  incomplete: boolean;
  pr?: HostPullDetails;
  diffSource?: "local" | "host";
  headLocal?: boolean;
}

/**
 * Judge a Target, or return a later page of a Judgment already made (Requirement 5).
 *
 * New Judgment: read the Target and its diff, drop Secret files and redact diff lines, reduce
 * Lockfiles, apply the `files` filter, read haunted scores, Escaped souls and related tests,
 * order the files, apply the file and size limits, read history for the first 20 files with one
 * shared host budget, redact every other text, lay out the pages, save the Stored brief
 * atomically, and return page 1. An empty diff is a normal result with no Stored brief. An abort
 * before the save leaves nothing behind.
 *
 * Later page (`judgmentId`): read the Stored brief of this Repo and render the page: no git
 * call, no host request, no LLM call.
 */
export async function judge(repo: string, input: JudgeInput, deps: JudgeDeps = {}): Promise<JudgeResult> {
  const hadesHome = deps.hadesHome ?? defaultHadesHome();
  const nowMs = (deps.now ?? Date.now)();
  const env = deps.env ?? process.env;
  const { signal } = deps;

  if (input.judgmentId !== undefined) return laterPage(repo, input, hadesHome, nowMs);
  if (input.target === undefined) throw new HadesConfigError("target is required without judgmentId");
  if (input.page !== undefined && input.page !== 1) {
    throw new HadesConfigError("later pages need the judgmentId from the first page");
  }
  const files = normalizeFiles(input.files);

  throwIfAborted(signal);
  const validated = await validateRepo(repo);
  const root = validated.repo;
  const warnings: string[] = [];
  warnings.push(...(await cleanupBriefs(hadesHome, root, nowMs)));

  const settings = readHostSettings(env);
  const remote = await readRemoteTarget(root, settings.known);
  const adapter = deps.host !== undefined ? deps.host : (createHost(remote, settings, { timeoutMs: HOST_TIMEOUT_MS }) ?? null);

  deps.onProgress?.({ phase: "target", kind: input.target.kind });
  let read: Read;
  try {
    if (input.target.kind === "pr") {
      const pull = await readPullRequest(
        validated,
        adapter as GitHost | null,
        { ...(input.target.number !== undefined ? { number: input.target.number } : {}), ...(input.target.url !== undefined ? { url: input.target.url } : {}) },
        { remote, ...(signal ? { signal } : {}) },
      );
      read = {
        target: pull.target, files: pull.files, commits: pull.commits, moreCommits: pull.moreCommits,
        treeFiles: pull.treeFiles, historyAt: pull.historyAt, warnings: pull.warnings,
        incomplete: pull.incomplete, pr: pull.details, diffSource: pull.diffSource, headLocal: pull.headLocal,
      };
    } else {
      const target: TargetRead = await readTarget(validated, input.target, {
        ...(signal ? { signal } : {}),
        ...(files ? { files } : {}),
      });
      read = {
        target: target.target, files: target.files, commits: target.commits, moreCommits: target.moreCommits,
        treeFiles: target.treeFiles, historyAt: target.historyAt, warnings: target.warnings, incomplete: false,
      };
    }
  } catch (error) {
    throw diffError(error);
  }
  warnings.push(...read.warnings);
  throwIfAborted(signal);
  // Diff lines (and hunk function contexts) are redacted line by line; then Lockfiles are
  // reduced and the `files` filter applied. Limits come after ordering.
  const redactor = makeSecretRedactor(env);
  const classified = classifyFiles(redactFiles(read.files, redactor), {
    ...(files ? { only: files } : {}),
    maxFiles: Number.MAX_SAFE_INTEGER,
    maxBytes: Number.MAX_SAFE_INTEGER,
  });
  warnings.push(...classified.warnings);
  if (classified.files.length === 0) {
    // Requirement 19.3: a host failure that leaves no diff is a tool error, not an empty
    // success. `read.incomplete` here means the PR host path kept no usable file (a first-page
    // failure already throws in `readPullRequest`; this covers the rest).
    if (read.incomplete) {
      const hostNote = read.warnings.find((w) => w.includes("were not read"));
      throw new HadesConfigError(hostNote ?? "the pull request files could not be read");
    }
    return { empty: true, target: read.target, warnings: warnings.map((w) => redactor.text(w)) };
  }
  deps.onProgress?.({ phase: "diff", files: classified.files.length });

  deps.onProgress?.({ phase: "context" });
  const context = await readContext(root, classified.files, {
    treeFiles: read.treeFiles,
    hadesHome,
    ...(signal ? { signal } : {}),
  });
  warnings.push(...context.warnings);
  const limited = applyLimits(context.ordered);
  warnings.push(...limited.warnings);

  const hostBudget: SharedHostBudget = {
    limit: remoteHostBudgetLimit(settings, remote),
    used: 0,
    rateLimited: false,
  };
  const history = await readHistory(root, limited.files, {
    at: read.historyAt,
    hostBudget,
    deps: {
      ...(deps.host !== undefined ? { host: deps.host } : {}),
      ...(deps.llm !== undefined ? { llm: deps.llm } : {}),
      ...(deps.llmModel !== undefined ? { llmModel: deps.llmModel } : {}),
      env,
      hadesHome,
      ...(deps.now ? { now: deps.now } : {}),
    },
    ...(signal ? { signal } : {}),
    ...(deps.onProgress ? { onProgress: deps.onProgress } : {}),
  });
  warnings.push(...history.warnings);
  if (deps.summoningRunning === true) warnings.push(SUMMONING_NOTE);
  throwIfAborted(signal);

  const briefFiles: BriefFile[] = limited.files.map((file) => {
    const ctx = context.byPath.get(file.path)!;
    const out: BriefFile = {
      ...file,
      haunted: { score: ctx.score, fixes: ctx.fixes, reverts: ctx.reverts, escapedCount: ctx.escapedSouls.length },
      escapedSouls: ctx.escapedSouls,
      relatedTests: ctx.relatedTests,
    };
    const h = history.byPath.get(file.path);
    if (h !== undefined) out.history = h;
    if (history.omitted.has(file.path)) out.historyOmitted = true;
    return out;
  });

  const sources: BriefSource[] = [...history.sources.values()];
  const shas = new Set<string>(read.commits.map((c) => c.sha));
  const escapedShas = new Set<string>();
  for (const f of briefFiles) {
    for (const s of f.escapedSouls) escapedShas.add(s.sha);
    for (const c of f.history?.commits ?? []) shas.add(c.sha);
    for (const e of f.history?.echoes ?? []) shas.add(e.sha);
  }
  for (const sha of escapedShas) shas.add(sha);

  const judgmentId = createJudgmentId(nowMs);
  const unredacted: StoredBrief = {
    schemaVersion: 2,
    judgmentId,
    repo: root,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + BRIEF_TTL_MS).toISOString(),
    headAtCreation: validated.baseSha ?? null,
    target: read.target,
    input: { target: storedTarget(input.target, read.target), ...(files ? { files } : {}) },
    ...(read.pr !== undefined ? { pr: read.pr } : {}),
    ...(read.diffSource !== undefined ? { diffSource: read.diffSource } : {}),
    ...(read.headLocal !== undefined ? { headLocal: read.headLocal } : {}),
    commits: read.commits,
    commitsMore: read.moreCommits,
    files: briefFiles,
    layout: [],
    shown: {
      shas: [...shas],
      sources,
      hauntedFiles: briefFiles.filter((f) => f.haunted.score > 0 || f.haunted.fixes > 0 || f.haunted.reverts > 0).map((f) => f.path),
      escapedShas: [...escapedShas],
    },
    warnings: [...new Set(warnings)],
    incomplete: read.incomplete || limited.incomplete,
  };
  // Every text that is not a diff line is redacted before the layout is measured and saved.
  const brief = redactBrief(unredacted, (t) => redactor.text(t));
  brief.layout = computeLayout(brief, { ...(deps.maxPageBytes !== undefined ? { pageMax: deps.maxPageBytes } : {}) });
  deps.onProgress?.({ phase: "pages", pageCount: brief.layout.length });

  throwIfAborted(signal);
  const saveWarnings = await saveBrief(hadesHome, brief);
  deps.onProgress?.({ phase: "done" });
  const first = renderPage(brief, 1);
  // Cleanup warnings of the save are not part of the Stored brief; they are shown on this page only.
  if (saveWarnings.length > 0) first.warnings = [...first.warnings, ...saveWarnings.map((w) => redactor.text(w))];
  return first;
}
