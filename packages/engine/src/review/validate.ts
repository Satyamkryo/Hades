import { makeSecretFileMatcher } from "../classify/files.js";
import { normalizeTargetFile } from "../ask/options.js";
import { HadesAbortError } from "../errors.js";
import type { StoredBriefV1 } from "./brief-store.js";
import type { Hunk } from "./diff-parse.js";
import { resolveCommitIds } from "./evidence.js";
import type { BriefFile } from "./layout.js";
import {
  isSeverity,
  omenFieldsSchema,
  type Omen,
  type Rejection,
  type StoredEvidenceRef,
} from "./omen-schema.js";

/** At most this many Omens are kept per verdict (Requirement 13.5). */
export const MAX_OMENS_PER_VERDICT = 500;

/** What is already in the verdict, read inside the write lock. */
export interface VerdictState {
  /** Duplicate key of each stored Omen → its id. */
  keys: Map<string, string>;
  count: number;
}

export interface ValidateDeps {
  /** Redacts Omen text before it is checked or stored (the same redactor as the brief's). */
  redact: (text: string) => string;
  signal?: AbortSignal;
}

export interface ValidateResult {
  accepted: { index: number; omen: Omen }[];
  rejected: Rejection[];
  warnings: string[];
}

export function duplicateKey(omen: Pick<Omen, "file" | "side" | "lines" | "severity" | "title">): string {
  return JSON.stringify([omen.file, omen.side, omen.lines[0], omen.lines[1], omen.severity, omen.title]);
}

const crlf = (text: string): string => text.replace(/\r\n/g, "\n");

function why(file: BriefFile): string | undefined {
  if (file.secretOmitted) return "it is a secret file";
  if (file.lockfile && file.hunks.length === 0) return "lockfile";
  if (file.diffOmitted) return "over the size limit";
  if (file.patchMissing) return "the host sent no patch";
  if (file.status === "binary") return "binary";
  if (file.hunks.length === 0) return "no lines changed";
  return undefined;
}

/** The text of each Shown line of a hunk on one side, by line number. */
function sideLines(hunk: Hunk, side: "new" | "base"): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of hunk.lines) {
    const n = side === "new" ? line.new : line.base;
    if (n === undefined) continue;
    if (side === "new" ? line.kind === "deleted" : line.kind === "added") continue;
    out.set(n, line.text.replace(/\r$/, ""));
  }
  return out;
}

/** The joined text of `[start, end]` when every line is Shown on `side` in ONE hunk, else undefined. */
function rangeText(file: BriefFile, side: "new" | "base", start: number, end: number): string | undefined {
  for (const hunk of file.hunks) {
    const map = sideLines(hunk, side);
    const parts: string[] = [];
    for (let n = start; n <= end; n++) {
      const text = map.get(n);
      if (text === undefined) break;
      parts.push(text);
    }
    if (parts.length === end - start + 1) return parts.join("\n");
  }
  return undefined;
}

interface Alive {
  index: number;
  omen: Omen;
}

function firstIssue(error: { issues: { path: PropertyKey[]; message: string }[] }): string {
  const issue = error.issues[0];
  if (issue === undefined) return "the Omen is not valid";
  const where = issue.path.map(String).join(".");
  return where === "" ? issue.message : `${where}: ${issue.message}`;
}

/**
 * Steps 3 to 8 of Requirement 12 for one Omen. Returns the Omen (side defaulted, path
 * normalised, text redacted, Evidence refs still as given) or the rejection.
 */
function checkOne(
  raw: unknown,
  index: number,
  brief: StoredBriefV1,
  state: VerdictState,
  deps: ValidateDeps,
  isSecret: (path: string) => boolean,
): Alive | Rejection {
  const reject = (code: Rejection["code"], reason: string): Rejection => ({ index, code, reason });
  // 3. fields
  const parsed = omenFieldsSchema.safeParse(raw);
  if (!parsed.success) return reject("invalid-field", firstIssue(parsed.error));
  const f = parsed.data;
  let file: string;
  try {
    file = normalizeTargetFile("", f.file);
  } catch (error) {
    return reject("invalid-field", `file: ${(error as Error).message}`);
  }
  const evidence: StoredEvidenceRef[] = [];
  for (const ref of f.evidence ?? []) {
    if (ref.kind === "haunted") {
      try {
        evidence.push({ kind: "haunted", file: normalizeTargetFile("", ref.file) });
      } catch (error) {
        return reject("invalid-field", `evidence: ${(error as Error).message}`);
      }
    } else if (ref.kind === "finding") {
      evidence.push({ kind: "finding", id: ref.id } as StoredEvidenceRef);
    } else {
      evidence.push(ref as StoredEvidenceRef);
    }
  }
  if (state.count >= MAX_OMENS_PER_VERDICT) {
    return reject("invalid-field", `the verdict already holds ${MAX_OMENS_PER_VERDICT} Omens, the limit`);
  }
  // 4. severity
  if (!isSeverity(f.severity)) return reject("invalid-severity", "severity must be critical, warning or nitpick");
  // 5. secret file
  if (isSecret(file)) return reject("secret-file", "Hades does not review secret files");
  // 6. file in the diff, with hunks
  const briefFile = brief.files.find((b) => b.path === file);
  if (briefFile === undefined) return reject("file-not-in-diff", `${file} is not in this Judgment's diff`);
  const missing = why(briefFile);
  if (missing !== undefined) return reject("file-not-in-diff", `the diff of ${file} was not shown (${missing})`);
  // 7. lines
  const [start, end] = f.lines;
  if (f.side === "new" && briefFile.status === "deleted") {
    return reject("lines-not-in-diff", `${file} is deleted; use side "base"`);
  }
  const text = rangeText(briefFile, f.side, start, end);
  if (text === undefined) {
    return reject(
      "lines-not-in-diff",
      `lines ${start}-${end} are not all shown on the ${f.side} side in one hunk of ${file}`,
    );
  }
  const omen: Omen = {
    file,
    side: f.side,
    lines: [start, end],
    severity: f.severity,
    title: deps.redact(f.title),
    explanation: deps.redact(f.explanation),
  };
  if (f.quote !== undefined) omen.quote = deps.redact(f.quote);
  if (f.evidence !== undefined) omen.evidence = evidence;
  if (f.echo !== undefined) {
    omen.echo = { confidence: f.echo.confidence };
    if (f.echo.sourceId !== undefined) omen.echo.sourceId = f.echo.sourceId;
    if (f.echo.text !== undefined) omen.echo.text = deps.redact(f.echo.text);
  }
  if (f.suggestedFix !== undefined) omen.suggestedFix = deps.redact(f.suggestedFix);
  // 8. quote
  if (omen.quote !== undefined && !text.includes(crlf(omen.quote))) {
    return reject("quote-mismatch", `quote does not match lines ${start}-${end} exactly`);
  }
  return { index, omen };
}

/** Step 10: the echo rules of Requirement 10.3. Returns a reason when broken. */
function echoProblem(omen: Omen, brief: StoredBriefV1): string | undefined {
  const echo = omen.echo;
  if (echo === undefined) return undefined;
  if (echo.confidence === "said") {
    if (echo.sourceId === undefined || echo.text === undefined) return "a said echo needs sourceId and text";
    if (echo.text.length > 300) return "a said echo text must be at most 300 characters";
    const source = brief.shown.sources.find((s) => s.id === echo.sourceId);
    if (source === undefined) return `echo source ${echo.sourceId} was not shown`;
    if (!crlf(source.text).includes(crlf(echo.text))) return "a said echo must quote its Source exactly";
    return undefined;
  }
  if (echo.confidence === "inferred") {
    if (echo.sourceId !== undefined) return "an inferred echo has no sourceId";
    if (echo.text === undefined || !/\bprobably\b/i.test(echo.text)) return 'an inferred echo text must contain the word "probably"';
    return undefined;
  }
  if (echo.sourceId !== undefined || echo.text !== undefined) return "a none echo has no sourceId and no text";
  return undefined;
}

/**
 * Validate Omens against a Stored brief (Requirement 12), in rule order from step 3. Steps 1
 * and 2 (the brief exists and has not expired) belong to the caller. Steps 3 to 8 run for every
 * Omen first; the commit ids of the Omens still alive are resolved together with one git call;
 * then steps 9 to 11 run in input order. Results keep input order. Pure apart from that one
 * git read; nothing is written.
 */
export async function validateOmens(
  raw: readonly unknown[],
  brief: StoredBriefV1,
  state: VerdictState,
  deps: ValidateDeps,
): Promise<ValidateResult> {
  const isSecret = makeSecretFileMatcher();
  const rejected: Rejection[] = [];
  const warnings: string[] = [];
  // Index loop (not `map`) so sparse-array holes visit `checkOne` as `undefined`
  // and become `invalid-field` instead of reaching the final loop as `undefined`.
  const results: (Alive | Rejection)[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    results.push(checkOne((raw as readonly unknown[])[index], index, brief, state, deps, isSecret));
  }
  const alive = results.filter((r): r is Alive => "omen" in r);

  const ids = new Set<string>();
  for (const { omen } of alive) {
    for (const ref of omen.evidence ?? []) if (ref.kind === "commit" || ref.kind === "escaped") ids.add(ref.sha);
  }
  let resolved = new Map<string, string>();
  try {
    resolved = await resolveCommitIds(brief.repo, ids, deps.signal);
  } catch (error) {
    if (error instanceof HadesAbortError) throw error;
    if (ids.size > 0) warnings.push("commit ids could not be checked, so commit and escaped evidence was rejected");
  }

  const seen = new Map(state.keys);
  const accepted: { index: number; omen: Omen }[] = [];
  const escaped = new Set(brief.shown.escapedShas.map((s) => s.toLowerCase()));
  const sourceIds = new Set(brief.shown.sources.map((s) => s.id));
  const haunted = new Set(brief.shown.hauntedFiles);

  for (const result of results) {
    if (!("omen" in result)) {
      rejected.push(result);
      continue;
    }
    const { index, omen } = result;
    const reject = (code: Rejection["code"], reason: string): void => {
      rejected.push({ index, code, reason });
    };
    // 9. Evidence refs
    let bad: string | undefined;
    const stored: StoredEvidenceRef[] = [];
    const wardFindings = new Map(
      ((brief as { ward?: { findings?: { id: string; scanner: string; ruleId: string; file: string }[] } }).ward
        ?.findings ?? []
      ).map((f) => [f.id, f]),
    );
    for (const ref of omen.evidence ?? []) {
      if (ref.kind === "commit" || ref.kind === "escaped") {
        const full = resolved.get(ref.sha.toLowerCase());
        if (full === undefined) {
          bad = `commit ${ref.sha} does not exist`;
        } else if (ref.kind === "escaped" && !escaped.has(full)) {
          bad = `escaped soul ${ref.sha} was not shown`;
        } else {
          stored.push({ kind: ref.kind, sha: full });
        }
      } else if (ref.kind === "echo") {
        if (sourceIds.has(ref.sourceId)) stored.push(ref);
        else bad = `echo source ${ref.sourceId} was not shown`;
      } else if (ref.kind === "finding") {
        const found = wardFindings.get(ref.id);
        if (found === undefined) {
          bad = `finding ${ref.id} is not in this Judgment's Warding; call ward first or use an id from its result`;
        } else if (found.scanner !== "osv" && omen.file !== found.file) {
          bad = `finding ${ref.id} is in ${found.file}, not ${omen.file}; cite it from its own file (OSV findings may be cited from any file)`;
        } else if (found.scanner !== "gitleaks" && found.scanner !== "opengrep" && found.scanner !== "osv") {
          bad = `finding ${ref.id} is not in this Judgment's Warding; call ward first or use an id from its result`;
        } else {
          stored.push({ kind: "finding", id: found.id, scanner: found.scanner as "gitleaks" | "opengrep" | "osv", ruleId: found.ruleId });
        }
      } else if (ref.kind === "haunted" && haunted.has(ref.file)) {
        stored.push(ref);
      } else {
        bad = `${(ref as { file: string }).file} was not shown as haunted`;
      }
      if (bad !== undefined) break;
    }
    if (bad !== undefined) {
      reject("unknown-evidence", bad);
      continue;
    }
    if (omen.evidence !== undefined) omen.evidence = stored;
    // 10. echo
    const echoReason = echoProblem(omen, brief);
    if (echoReason !== undefined) {
      reject("invalid-echo", echoReason);
      continue;
    }
    // 11. duplicates, against the verdict and the Omens accepted earlier in this call
    const key = duplicateKey(omen);
    const earlier = seen.get(key);
    if (earlier !== undefined) {
      reject("duplicate", earlier === "" ? "an identical Omen was already accepted in this call" : `an identical Omen was already accepted (${earlier})`);
      continue;
    }
    // The verdict can hold only so many Omens (checked per Omen above, and again as they are accepted).
    if (state.count + accepted.length >= MAX_OMENS_PER_VERDICT) {
      reject("invalid-field", `the verdict already holds ${MAX_OMENS_PER_VERDICT} Omens, the limit`);
      continue;
    }
    seen.set(key, "");
    accepted.push({ index, omen });
  }
  rejected.sort((a, b) => a.index - b.index);
  return { accepted, rejected, warnings };
}
