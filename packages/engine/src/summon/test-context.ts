import path from "node:path";
import { makeSecretFileMatcher, makeTestFileMatcher } from "../classify/files.js";
import { omitSecretHunks } from "../classify/secret-hunks.js";
import { unquotePath } from "../git/unquote-path.js";
import { runGit } from "../git/exec.js";
import { makeSecretRedactor } from "../secrets/redact.js";
import type { SummonEntry, TestContext } from "../report/types.js";

export interface TestContextOptions {
  /** Already redacted (from the report options). */
  testCommand: string;
  excerptChars: number;
  extraTestPatterns: readonly string[];
  /** The configured LLM key, removed exactly from the message and the diff. */
  apiKey?: string;
  signal?: AbortSignal;
}

const MAX_RELATED = 5;

/** Cut to `max` UTF-16 units without leaving half of a surrogate pair at the end. */
export function cutText(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), truncated: true };
}

/** Read one C-quoted token starting at `start` (a `"`); returns the raw token and its end. */
function quotedToken(line: string, start: number): { raw: string; end: number } {
  let i = start + 1;
  while (i < line.length && line[i] !== '"') i += line[i] === "\\" ? 2 : 1;
  return { raw: line.slice(start, i + 1), end: i + 1 };
}

/**
 * Path of a `diff --git a/<p> b/<p>` header. With `--no-renames` both sides name the same
 * file, so the unquoted form is split by length.
 */
export function headerPath(header: string): string | undefined {
  const rest = header.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    const token = quotedToken(rest, 0);
    const p = unquotePath(token.raw);
    return p.startsWith("a/") ? p.slice(2) : undefined;
  }
  const length = (rest.length - 5) / 2;
  if (!Number.isInteger(length) || length < 1) return undefined;
  const a = rest.slice(0, 2 + length);
  return a.startsWith("a/") ? a.slice(2) : undefined;
}

/** Split `git show --format=%x1e%H -p` output into the diff text of each commit. */
export function splitShowRecords(stdout: string): Map<string, string> {
  const records = new Map<string, string>();
  const marks = [...stdout.matchAll(/(?:^|\n)\x1e([0-9a-f]{40})\r?\n/g)];
  marks.forEach((m, i) => {
    const start = m.index! + m[0].length;
    const end = i + 1 < marks.length ? marks[i + 1]!.index! : stdout.length;
    records.set(m[1]!, stdout.slice(start, end));
  });
  return records;
}

/** Keep only the `diff --git` sections of the wanted files. */
export function keepFiles(record: string, files: readonly string[]): string {
  const wanted = new Set(files);
  const lines = record.split("\n");
  const kept: string[] = [];
  let keep = false;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const p = headerPath(line.replace(/\r$/, ""));
      keep = p !== undefined && wanted.has(p);
    }
    if (keep) kept.push(line);
  }
  return kept.join("\n");
}

/**
 * Name used to find related tests. A file called `index` says nothing, so the name of its
 * parent folder is used instead (`src/plugin/duration/index.js` gives `duration`). A file at
 * the top level keeps `index`.
 */
export function stemOf(file: string): string {
  const normal = file.replace(/\\/g, "/");
  const base = path.posix.basename(normal);
  const dot = base.lastIndexOf(".");
  const noExt = dot > 0 ? base.slice(0, dot) : base;
  const stem = noExt.replace(/\.(test|spec)$/i, "");
  if (stem.toLowerCase() === "index" || stem.toLowerCase() === "index.d") {
    const parent = path.posix.basename(path.posix.dirname(normal));
    if (parent !== "" && parent !== "." && parent !== "/") return parent;
  }
  return stem;
}

/** Folders whose files help tests but are not tests of a source file. */
const NOT_RELATED_DIRS = new Set(["__mocks__", "__fixtures__", "fixtures", "helpers"]);

/** True when a test path sits in a mocks, fixtures or helpers folder. */
export function inSupportFolder(test: string): boolean {
  return test
    .replace(/\\/g, "/")
    .split("/")
    .slice(0, -1)
    .some((segment) => NOT_RELATED_DIRS.has(segment.toLowerCase()));
}

const TEST_DIRS = ["test", "tests", "__tests__"];

/** 1 = name has the stem, 2 = same folder, 3 = nearby test folder; undefined = unrelated. */
function rankOne(test: string, file: string): number | undefined {
  const t = test.replace(/\\/g, "/");
  const f = file.replace(/\\/g, "/");
  const stem = stemOf(f).toLowerCase();
  const testBase = path.posix.basename(t);
  const testName = testBase.slice(0, testBase.lastIndexOf(".") > 0 ? testBase.lastIndexOf(".") : undefined);
  const testStem = testName.replace(/\.(test|spec)$/i, "").toLowerCase();
  const nameMatches = stem.length >= 3 ? testBase.toLowerCase().includes(stem) : testStem === stem;
  if (nameMatches) return 1;
  const dir = path.posix.dirname(f);
  if (path.posix.dirname(t) === dir) return 2;
  const parent = path.posix.dirname(dir);
  for (const base of dir === parent ? [dir] : [dir, parent]) {
    const prefix = base === "." ? "" : `${base}/`;
    for (const name of TEST_DIRS) if (t.startsWith(`${prefix}${name}/`)) return 3;
  }
  return undefined;
}

/** Up to 5 related Test files: best rank over the reverted files, ties by path. */
export function rankRelatedTests(tests: readonly string[], files: readonly string[]): string[] {
  const ranked: { path: string; rank: number }[] = [];
  for (const test of tests) {
    if (inSupportFolder(test)) continue;
    let best: number | undefined;
    for (const file of files) {
      const r = rankOne(test, file);
      if (r !== undefined && (best === undefined || r < best)) best = r;
    }
    if (best !== undefined) ranked.push({ path: test, rank: best });
  }
  ranked.sort((a, b) => a.rank - b.rank || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return ranked.slice(0, MAX_RELATED).map((r) => r.path);
}

/**
 * Build the Test context of every Escaped entry with exactly two git calls: one `git show`
 * for all fix diffs and one `git ls-tree` at the base commit. No git call when nothing
 * escaped. No test output is included. Returns contexts keyed by SHA.
 */
export async function buildTestContexts(
  repo: string,
  baseSha: string,
  entries: readonly SummonEntry[],
  opts: TestContextOptions,
): Promise<Map<string, TestContext>> {
  const escaped = entries.filter((e) => e.label === "escaped");
  const out = new Map<string, TestContext>();
  if (escaped.length === 0) return out;
  const gitOpts = opts.signal !== undefined ? { signal: opts.signal } : {};

  const shown = await runGit(
    repo,
    [
      "show",
      "--no-color",
      "--no-ext-diff",
      "--no-renames",
      "--format=%x1e%H",
      "-p",
      ...escaped.map((e) => e.sha),
    ],
    gitOpts,
  );
  const records = splitShowRecords(shown.stdout);

  const tree = await runGit(
    repo,
    ["-c", "core.quotePath=false", "ls-tree", "-r", "-z", "--name-only", baseSha],
    gitOpts,
  );
  const isTest = makeTestFileMatcher(opts.extraTestPatterns);
  const isSecret = makeSecretFileMatcher();
  const tests = tree.stdout.split("\0").filter((p) => p !== "" && isTest(p) && !isSecret(p));

  for (const entry of escaped) {
    const section = keepFiles(records.get(entry.sha) ?? "", entry.filesReverted);
    const filtered = omitSecretHunks(section).text;
    const redactor = makeSecretRedactor(
      process.env,
      opts.apiKey !== undefined ? [opts.apiKey] : [],
    );
    // Redact before cutting, so a secret cut in half cannot slip past the format match.
    const cut = cutText(redactor.text(filtered), opts.excerptChars);
    out.set(entry.sha, {
      sha: entry.sha,
      message: redactor.text(entry.message),
      filesReverted: [...entry.filesReverted],
      fixDiff: cut.text,
      fixDiffTruncated: cut.truncated,
      testCommand: opts.testCommand,
      relatedTests: rankRelatedTests(tests, entry.filesReverted),
    });
  }
  return out;
}
