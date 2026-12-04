import { createHash } from "node:crypto";
import path from "node:path";
import { canonicalRoot, makeSecretFileMatcher, HadesConfigError } from "@hades/engine";
import { BusyError } from "../../tool-kit.js";
import { log } from "../../log.js";
import type { ActivityLog } from "./log.js";
import { allowlistedInputs, resultCounts } from "./allowlist.js";
import type { ActivityInput } from "./events.js";

const isSecretFile = makeSecretFileMatcher();
const TEXT_MAX = 300;

/** Absolute paths (temp folders, the user's home) never reach the Activity log. */
function scrubPaths(text: string): string {
  return text
    .replace(/[A-Za-z]:[\\/][^\s"'`),;]*/g, "<path>")
    .replace(/(^|[\s"'`(])\/(?:Users|home|tmp|var|private)\/[^\s"'`),;]*/g, "$1<path>");
}

function cut(text: string, max = TEXT_MAX): string {
  return text.length > max ? text.slice(0, max) : text;
}

/** A repo-relative path passes only when it stays inside the repo and is not a Secret file. */
export function cleanPath(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  if (value.length > 512) return undefined;
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) return undefined;
  if (value.split(/[\\/]/).some((segment) => segment === "..")) return undefined;
  if (isSecretFile(value)) return undefined;
  return value;
}

function cleanSha(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (!/^[0-9a-fA-F]{7,40}$/.test(value)) return undefined;
  return value.slice(0, 7).toLowerCase();
}

/** The repo id: SHA-256 of the canonical root, first 16 hex chars (mirrors the engine). */
function repoIdFor(root: string): string {
  return createHash("sha256").update(root).digest("hex").slice(0, 16);
}

function repoRef(repo: unknown): { id: string; name: string } | undefined {
  if (typeof repo !== "string" || repo === "") return undefined;
  try {
    const root = canonicalRoot(repo);
    const name = path.basename(root) || root;
    return { id: repoIdFor(root), name: name.slice(0, 64) };
  } catch {
    // The path does not exist (yet): fall back to a stable id of the string
    // itself so the event still validates. Never throws.
    const id = createHash("sha256").update(repo).digest("hex").slice(0, 16);
    const name = repo.split(/[\\/]/).filter(Boolean).pop() ?? repo;
    return { id, name: name.slice(0, 64) };
  }
}

function cleanUrl(value: unknown, env: NodeJS.ProcessEnv): string | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  const host = parsed.hostname.toLowerCase();
  const allowed = new Set(["github.com", "www.github.com"]);
  const apiBase = env["HADES_GITHUB_API_URL"];
  if (apiBase !== undefined && apiBase !== "") {
    try {
      const api = new URL(apiBase);
      if (api.protocol === "https:") {
        allowed.add(api.hostname.toLowerCase());
        // An api host like ghe.example.com/api/v3 serves the web UI on the same host.
        allowed.add(api.hostname.toLowerCase());
      }
    } catch {
      // An unparsable API base adds nothing.
    }
  }
  // api.github.com is the API for the github.com web host.
  if (host === "api.github.com") return value.slice(0, 512);
  if (!allowed.has(host)) return undefined;
  return value.slice(0, 512);
}

export interface CallRecorder {
  readonly callId: string;
  phase(step: string, fields?: Record<string, string | number | boolean>): void;
  peek(what: string, peekKind: "file" | "commit" | "pr" | "scanner", tag?: string): void;
  end(outcome: "ok" | "error" | "cancelled", data?: unknown, error?: unknown): void;
}

/** Per-tool-call recorder. Every method catches its own failures. */
export class Recorder implements CallRecorder {
  private static counter = 0;
  readonly callId: string;
  private readonly startedAt = Date.now();
  private ended = false;

  constructor(
    private readonly activity: ActivityLog | undefined,
    private readonly tool: string,
    private readonly env: NodeJS.ProcessEnv,
  ) {
    Recorder.counter += 1;
    this.callId = `c-${Date.now().toString(36)}-${Recorder.counter.toString(36)}`;
  }

  start(args: Record<string, unknown>): void {
    if (this.activity === undefined) return;
    try {
      const inputs = allowlistedInputs(this.tool, args);
      const ref = repoRef(args["repo"]);
      const input: ActivityInput = {
        kind: "tool-start",
        callId: this.callId,
        tool: this.tool,
        ...(ref !== undefined ? { repo: ref } : {}),
        inputs,
      };
      this.activity.emit(input);
      // The Judgment target's SHA (or pull request number) becomes a peek:
      // the engine's `target` event carries only the kind.
      if (this.tool === "judge") {
        for (const key of ["rev", "from", "to"]) {
          const sha = inputs[key];
          if (typeof sha === "string" && sha !== "") this.peek(sha, "commit", "target");
        }
        const pr = inputs["pr"];
        if (typeof pr === "number") this.peek(`PR #${pr}`, "pr", "target");
      }
      // `ask_history` has no progress sink, so its file and lines become a peek here.
      if (this.tool === "ask_history") {
        const file = cleanPath(args["file"]);
        if (file !== undefined) {
          const lines = args["lines"];
          const tag =
            Array.isArray(lines) && lines.length === 2 && typeof lines[0] === "number" && typeof lines[1] === "number"
              ? `lines ${lines[0]}-${lines[1]}`
              : undefined;
          this.peek(file, "file", tag);
        }
      }
    } catch {
      log("error", `dashboard recorder failed to start ${this.tool}`);
    }
  }

  phase(step: string, fields: Record<string, string | number | boolean> = {}): void {
    if (this.activity === undefined || this.ended) return;
    try {
      const clean: Record<string, string | number | boolean> = {};
      for (const [key, value] of Object.entries(fields)) {
        if (typeof value === "string") clean[key.slice(0, 64)] = value.slice(0, 512);
        else if (typeof value === "number" || typeof value === "boolean") clean[key.slice(0, 64)] = value;
      }
      this.activity.emit({ kind: "phase", callId: this.callId, step: step.slice(0, 64), fields: clean });
    } catch {
      log("error", `dashboard recorder failed to record a phase of ${this.tool}`);
    }
  }

  peek(what: string, peekKind: "file" | "commit" | "pr" | "scanner", tag?: string): void {
    if (this.activity === undefined || this.ended) return;
    try {
      const cleanWhat = what.slice(0, 512);
      if (cleanWhat === "") return;
      this.activity.emit({
        kind: "peek",
        callId: this.callId,
        what: cleanWhat,
        peekKind,
        ...(tag !== undefined && tag !== "" ? { tag: tag.slice(0, 64) } : {}),
      });
    } catch {
      log("error", `dashboard recorder failed to record a peek of ${this.tool}`);
    }
  }

  end(outcome: "ok" | "error" | "cancelled", data?: unknown, error?: unknown): void {
    if (this.activity === undefined || this.ended) return;
    this.ended = true;
    try {
      const { counts, cerberus } = resultCounts(this.tool, data);
      let errorText: string | undefined;
      if (outcome === "error") {
        if (error instanceof HadesConfigError || error instanceof BusyError) {
          errorText = cut(error.message);
        } else {
          errorText = "Hades failed";
        }
      }
      // Cerberus ends carry the pull request context, never Omen text.
      let cerberusOut: ActivityInput extends never ? never : CallRecorder extends never ? never : {
        judgmentId: string;
        pr: number;
        status?: string;
        reviewUrl?: string;
        placements?: (
          | { omenId: string; path: string; line: number; startLine?: number; side: string }
          | { omenId: string; body: true }
        )[];
      } | undefined;
      cerberusOut = undefined;
      if (this.tool === "cerberus_preview" || this.tool === "cerberus_post") {
        cerberusOut = buildCerberusEnd(this.tool, this.callId, this.activity, data, cerberus, this.env);
      }
      const warnings = readWarnings(data);
      for (const text of warnings) {
        this.activity.emit({ kind: "warning", callId: this.callId, text: cut(scrubPaths(text)) });
      }
      this.activity.emit({
        kind: "tool-end",
        callId: this.callId,
        outcome,
        durationMs: Math.max(0, Date.now() - this.startedAt),
        counts,
        ...(errorText !== undefined ? { error: errorText } : {}),
        ...(cerberusOut !== undefined ? { cerberus: cerberusOut } : {}),
      });
    } catch {
      log("error", `dashboard recorder failed to end ${this.tool}`);
    }
  }
}

function buildCerberusEnd(
  tool: string,
  callId: string,
  activity: ActivityLog,
  data: unknown,
  cerberus: {
    pr?: number;
    status?: string;
    reviewUrl?: string;
    placements?: (
      | { omenId: string; path: string; line: number; startLine?: number; side: string }
      | { omenId: string; body: true }
    )[];
  } | undefined,
  env: NodeJS.ProcessEnv,
):
  | {
      judgmentId: string;
      pr: number;
      status?: string;
      reviewUrl?: string;
      placements?: (
        | { omenId: string; path: string; line: number; startLine?: number; side: string }
        | { omenId: string; body: true }
      )[];
    }
  | undefined {
  // The judgment id comes from the ending call's own inputs, not the
  // newest call of that tool (calls can overlap). Fall back to the newest
  // only when the ending call is already gone from the ring.
  const current = activity.findCall(callId);
  const currentJid = typeof current?.inputs["judgmentId"] === "string" ? (current.inputs["judgmentId"] as string) : undefined;
  const states = activity.callsSnapshot.filter((c) => c.tool === tool);
  const latest = states[states.length - 1];
  const latestJid = typeof latest?.inputs["judgmentId"] === "string" ? (latest.inputs["judgmentId"] as string) : undefined;
  const jid = currentJid ?? latestJid;
  if (tool === "cerberus_preview") {
    if (jid === undefined || cerberus?.pr === undefined) return undefined;
    return {
      judgmentId: jid,
      pr: cerberus.pr,
      ...(cerberus.status !== undefined ? { status: cerberus.status } : {}),
      ...(cerberus.placements !== undefined ? { placements: cerberus.placements } : {}),
    };
  }
  // cerberus_post: pr and placements come from the newest preview of the same Judgment.
  if (jid === undefined) return undefined;
  const preview = activity.previewFor(jid);
  if (preview === undefined || preview.pr === undefined) return undefined;
  const url = cleanUrl(cerberus?.reviewUrl, env);
  return {
    judgmentId: jid,
    pr: preview.pr,
    ...(cerberus?.status !== undefined ? { status: cerberus.status } : {}),
    ...(url !== undefined ? { reviewUrl: url } : {}),
    ...(preview.placements !== undefined ? { placements: preview.placements } : {}),
  };
}

function readWarnings(data: unknown): string[] {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return [];
  const warnings = (data as Record<string, unknown>)["warnings"];
  if (!Array.isArray(warnings)) return [];
  const out: string[] = [];
  for (const w of warnings.slice(0, 10)) {
    if (typeof w === "string" && w !== "") out.push(w);
  }
  return out;
}

export { cleanSha as cleanCommitRef };
