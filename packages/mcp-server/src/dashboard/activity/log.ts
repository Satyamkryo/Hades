import { appendFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { makeSecretRedactor, type SecretRedactor } from "@hades/engine";
import { log } from "../../log.js";
import { redactDeep } from "../../redact.js";
import { activityEventSchema, type ActivityEvent, type ActivityInput } from "./events.js";

const MAX_EVENTS = 500;
const MAX_CALL_STATES = 200;
const MAX_QUEUE = 1000;
const ROTATE_BYTES = 5 * 1024 * 1024;
const KEEP_FILES = 20;

const FILE_PATTERN = /^s-\d{8}T\d{6}-[0-9a-f]{8}(-\d+)?\.jsonl$/;

export interface CallStep {
  step: string;
  state: "done" | "current";
  startedAt: string;
  durationMs?: number;
  fields: Record<string, string | number | boolean>;
}

export interface CallPeek {
  what: string;
  kind: "file" | "commit" | "pr" | "scanner";
  tag?: string;
  at: string;
}

export interface CallState {
  callId: string;
  tool: string;
  repo?: { id: string; name: string };
  inputs: Record<string, string | number | boolean>;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  outcome?: "ok" | "error" | "cancelled";
  error?: string;
  steps: CallStep[];
  peeks: CallPeek[];
  counts: Record<string, number>;
  cerberus?: {
    judgmentId: string;
    pr: number;
    status?: string;
    reviewUrl?: string;
    placements?: (
      | { omenId: string; path: string; line: number; startLine?: number; side: string }
      | { omenId: string; body: true }
    )[];
  };
  warnings: string[];
}

export type ActivityListener = (event: ActivityEvent) => void;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function sessionStamp(now: Date): string {
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
}

export interface ActivityLogOptions {
  hadesHome: string;
  env?: NodeJS.ProcessEnv;
  mode?: "auto" | "manual" | "off";
  now?: () => number;
  sessionId?: string;
  sessionNumber?: number;
}

async function listActivityFiles(dir: string): Promise<{ name: string; mtimeMs: number }[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: { name: string; mtimeMs: number }[] = [];
  for (const name of names) {
    if (!FILE_PATTERN.test(name)) continue;
    try {
      const st = await stat(path.join(dir, name));
      if (st.isFile()) out.push({ name, mtimeMs: st.mtimeMs });
    } catch {
      // A file that went away between listing and stat is ignored.
    }
  }
  return out;
}

/**
 * The Session's Activity log. `emit()` never throws: it assigns the sequence
 * number and time, redacts, validates, keeps the event in the memory ring
 * and the call states, notifies listeners and queues the line for the file.
 */
export class ActivityLog {
  readonly sessionId: string;
  readonly sessionNumber: number;
  readonly startedAt: string;
  private readonly dir: string;
  private readonly redactor: SecretRedactor;
  private seq = 0;
  private readonly ring: ActivityEvent[] = [];
  private readonly calls = new Map<string, CallState>();
  private readonly listeners = new Set<ActivityListener>();
  private queue: string[] = [];
  private writing = false;
  private fileIndex = 0;
  private fileBytes = 0;
  private currentFile: string;
  private droppedWaiting = 0;
  private closed = false;
  private logged = false;

  constructor(opts: ActivityLogOptions) {
    this.dir = path.join(opts.hadesHome, "activity");
    const nowMs = opts.now?.() ?? Date.now();
    const now = new Date(nowMs);
    this.startedAt = now.toISOString();
    this.sessionId =
      opts.sessionId ?? `s-${sessionStamp(now)}-${Math.random().toString(16).slice(2, 10).padEnd(8, "0")}`;
    this.sessionNumber = opts.sessionNumber ?? 1;
    this.redactor = makeSecretRedactor(opts.env ?? process.env);
    this.currentFile = path.join(this.dir, `${this.sessionId}.jsonl`);
    // The mode travels on the session-start event, never as a bare value.
    const mode = opts.mode ?? "auto";
    this.emit({ kind: "session-start", number: this.sessionNumber, mode });
    void this.prune();
  }

  /** Create a log with the Session number derived from earlier Session files. */
  static async create(opts: ActivityLogOptions): Promise<ActivityLog> {
    if (opts.sessionNumber !== undefined || opts.sessionId !== undefined) return new ActivityLog(opts);
    const dir = path.join(opts.hadesHome, "activity");
    const files = await listActivityFiles(dir);
    const sessions = new Set(files.map((f) => f.name.slice(0, 21)));
    return new ActivityLog({ ...opts, sessionNumber: sessions.size + 1 });
  }

  onEvent(listener: ActivityListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  eventsAfter(lastId: number): ActivityEvent[] {
    return this.ring.filter((e) => e.seq > lastId);
  }

  get callsSnapshot(): CallState[] {
    return [...this.calls.values()];
  }

  findCall(callId: string): CallState | undefined {
    return this.calls.get(callId);
  }

  /** The newest preview placements for a Judgment, for `cerberus_post` ends. */
  previewFor(judgmentId: string): CallState["cerberus"] | undefined {
    let best: CallState | undefined;
    for (const call of this.calls.values()) {
      if (call.tool !== "cerberus_preview" || call.cerberus?.judgmentId !== judgmentId) continue;
      if (best === undefined || call.startedAt > best.startedAt) best = call;
    }
    return best?.cerberus;
  }

  emit(input: ActivityInput): void {
    if (this.closed) return;
    try {
      this.seq += 1;
      const candidate = { v: 1 as const, seq: this.seq, at: new Date().toISOString(), session: this.sessionId, ...input };
      const redacted = redactDeep(candidate, this.redactor);
      const parsed = activityEventSchema.safeParse(redacted);
      if (!parsed.success) {
        this.logOnce(`dashboard activity event dropped: invalid event (${input.kind})`);
        return;
      }
      const event = parsed.data as ActivityEvent;
      this.ring.push(event);
      if (this.ring.length > MAX_EVENTS) this.ring.splice(0, this.ring.length - MAX_EVENTS);
      this.track(event);
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          // A listener failure never reaches the tool.
        }
      }
      this.enqueue(JSON.stringify(event));
    } catch {
      this.logOnce("dashboard activity event dropped: emit failed");
    }
  }

  private track(event: ActivityEvent): void {
    switch (event.kind) {
      case "tool-start": {
        const state: CallState = {
          callId: event.callId,
          tool: event.tool,
          ...(event.repo !== undefined ? { repo: event.repo } : {}),
          inputs: event.inputs,
          startedAt: event.at,
          steps: [],
          peeks: [],
          counts: {},
          warnings: [],
        };
        this.calls.set(event.callId, state);
        this.capCalls();
        break;
      }
      case "phase": {
        const call = this.calls.get(event.callId);
        if (call === undefined) break;
        const previous = call.steps[call.steps.length - 1];
        if (previous !== undefined && previous.state === "current") {
          previous.state = "done";
          previous.durationMs = Math.max(0, Date.parse(event.at) - Date.parse(previous.startedAt));
        }
        call.steps.push({ step: event.step, state: "current", startedAt: event.at, fields: event.fields });
        break;
      }
      case "peek": {
        const call = this.calls.get(event.callId);
        if (call === undefined) break;
        call.peeks.push({
          what: event.what,
          kind: event.peekKind,
          ...(event.tag !== undefined ? { tag: event.tag } : {}),
          at: event.at,
        });
        if (call.peeks.length > 50) call.peeks.splice(0, call.peeks.length - 50);
        break;
      }
      case "tool-end": {
        const call = this.calls.get(event.callId);
        if (call === undefined) break;
        call.endedAt = event.at;
        call.durationMs = event.durationMs;
        call.outcome = event.outcome;
        if (event.error !== undefined) call.error = event.error;
        call.counts = event.counts;
        if (event.cerberus !== undefined) call.cerberus = event.cerberus;
        const current = call.steps[call.steps.length - 1];
        if (current !== undefined && current.state === "current") {
          current.state = "done";
          current.durationMs = Math.max(0, Date.parse(event.at) - Date.parse(current.startedAt));
        }
        this.capCalls();
        break;
      }
      case "warning": {
        if (event.callId !== undefined) {
          const call = this.calls.get(event.callId);
          if (call !== undefined) call.warnings.push(event.text);
        }
        break;
      }
      case "session-start":
        break;
    }
  }

  private capCalls(): void {
    if (this.calls.size <= MAX_CALL_STATES) return;
    for (const [id, call] of this.calls) {
      if (this.calls.size <= MAX_CALL_STATES) break;
      if (call.endedAt !== undefined) this.calls.delete(id);
    }
  }

  private enqueue(line: string): void {
    if (this.queue.length >= MAX_QUEUE) {
      const drop = this.queue.length - MAX_QUEUE + 1;
      this.queue.splice(0, drop);
      this.droppedWaiting += drop;
    }
    this.queue.push(line);
    if (this.droppedWaiting > 0) {
      const count = this.droppedWaiting;
      this.droppedWaiting = 0;
      // The overflow warning is a real event: assign the next positive seq
      // (the schema requires seq > 0) and publish it to the memory ring and
      // listeners, not just the file. It is queued directly, never via emit,
      // so this cannot recurse.
      this.seq += 1;
      const warning = {
        v: 1 as const,
        seq: this.seq,
        at: new Date().toISOString(),
        session: this.sessionId,
        kind: "warning" as const,
        text: `dropped ${count} waiting activity events because the write queue was full`,
      };
      const parsed = activityEventSchema.safeParse(redactDeep(warning, this.redactor));
      if (parsed.success) {
        const event = parsed.data as ActivityEvent;
        this.ring.push(event);
        if (this.ring.length > MAX_EVENTS) this.ring.splice(0, this.ring.length - MAX_EVENTS);
        this.track(event);
        for (const listener of this.listeners) {
          try {
            listener(event);
          } catch {
            // A listener failure never reaches the tool.
          }
        }
        this.queue.push(JSON.stringify(event));
      } else {
        this.queue.push(
          JSON.stringify({
            v: 1,
            seq: this.seq,
            at: new Date().toISOString(),
            session: this.sessionId,
            kind: "warning",
            text: `dropped ${count} waiting activity events because the write queue was full`,
          }),
        );
      }
    }
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.writing) return;
    this.writing = true;
    try {
      while (this.queue.length > 0) {
        // Take the next line out of the waiting queue while it is written,
        // so an overflow during appendFile only drops waiting lines. On
        // failure the line is re-queued at the front for a later retry.
        const line = this.queue.shift()!;
        const bytes = Buffer.byteLength(line, "utf8") + 1;
        if (this.fileBytes > 0 && this.fileBytes + bytes > ROTATE_BYTES) {
          this.fileIndex += 1;
          this.currentFile = path.join(this.dir, `${this.sessionId}-${this.fileIndex}.jsonl`);
          this.fileBytes = 0;
          void this.prune();
        }
        try {
          // Owner-only where the OS supports it; the mode is ignored on Windows.
          await mkdir(this.dir, { recursive: true, mode: 0o700 });
          await appendFile(this.currentFile, `${line}\n`, { encoding: "utf8", mode: 0o600 });
          this.fileBytes += bytes;
        } catch (error) {
          this.logOnce(`dashboard activity log write failed: ${this.redactor.text(error instanceof Error ? error.message : String(error))}`);
          // Put the line back and retry on the next event; the tool is
          // unaffected. To avoid an unbounded retry loop in one drain, stop
          // here and try again on the next emit or flush.
          this.queue.unshift(line);
          break;
        }
      }
    } finally {
      this.writing = false;
    }
  }

  private async prune(): Promise<void> {
    try {
      const files = await listActivityFiles(this.dir);
      if (files.length <= KEEP_FILES) return;
      files.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const currentName = path.basename(this.currentFile);
      for (const file of files.slice(KEEP_FILES)) {
        if (file.name === currentName) continue;
        try {
          await rm(path.join(this.dir, file.name), { force: true });
        } catch {
          // Pruning is best-effort; the next rotation tries again.
        }
      }
    } catch {
      // Pruning never fails a tool call.
    }
  }

  private logOnce(message: string): void {
    if (this.logged) return;
    this.logged = true;
    log("error", message);
  }

  /** Wait for the queued lines to reach the file. Resolves true when drained, false on deadline. */
  async flush(timeoutMs = 5000): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
      if (this.queue.length === 0 && !this.writing) return true;
      if (Date.now() >= deadline) return this.queue.length === 0 && !this.writing;
      if (!this.writing) await this.drain();
      else await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** Stop accepting events; SSE streams end through the server's close. */
  close(): void {
    this.closed = true;
  }
}

export type { ActivityEvent, ActivityInput };
