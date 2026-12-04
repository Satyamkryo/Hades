import type { JudgmentProgressEvent, ProgressEvent, WardProgressEvent } from "@hades/engine";
import { log } from "./log.js";
import type { RunSlot } from "./run-slot.js";
import type { ToolContext } from "./tool-kit.js";

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function describe(event: ProgressEvent): string {
  switch (event.phase) {
    case "scan":
      return `Scanned ${event.commitsScanned} commits, ${event.candidates} candidates`;
    case "baseline":
      return "Running baseline tests";
    case "choose":
      if (event.confirmation === "host") return "Fixes chosen by the host";
      if (event.confirmation === "rules") return "Fixes chosen by rules (no LLM configured)";
      return "Fixes chosen by the LLM";
    case "summon":
      if (event.state === "start") {
        return `Summoning ${event.index + 1} of ${event.total}: ${shortSha(event.sha)}`;
      }
      return `${shortSha(event.sha)}: ${event.label === "escaped" ? "Escaped soul" : event.label === "buried" ? "Buried" : "Lost"}`;
    case "done":
      return "Summoning complete";
  }
}

/**
 * Build the engine `onProgress` for a run. Every event bumps `progress` by 1
 * and records the message on the slot; with a `progressToken` it also sends
 * `notifications/progress` (`total` is `4 + 2 * fixes`: scan, baseline, choose,
 * a start and a done event per fix, and the final done event; set once a summon
 * event carries the fix count). Send failures never fail the run.
 */
export function createProgressSink(
  ctx: ToolContext,
  slot: RunSlot,
): (event: ProgressEvent) => void {
  let progress = 0;
  let total: number | undefined;
  return (event) => {
    progress += 1;
    if (event.phase === "summon") {
      total = 4 + 2 * event.total;
    }
    const message = describe(event);
    if (slot.current !== undefined) {
      slot.current.lastProgress = message;
    }
    if (ctx.progressToken === undefined) return;
    void ctx
      .sendProgress(message, progress, total)
      .catch((error: unknown) =>
        log("error", `progress send failed: ${error instanceof Error ? error.message : String(error)}`),
      );
  };
}

function describeJudgment(event: JudgmentProgressEvent): string {
  switch (event.phase) {
    case "target":
      return "Reading the diff";
    case "diff":
      return `${event.files} files changed`;
    case "context":
      return "Reading haunted scores and Escaped souls";
    case "history":
      return `History ${event.index} of ${event.total}: ${event.file}`;
    case "pages":
      return `${event.pageCount} pages`;
    case "done":
      return "Judgment brief ready";
  }
}

/**
 * The `onProgress` of a new Judgment. Every event bumps `progress` by 1. Messages hold file
 * names, never diff text. `total` is `5 + history files` (target, diff, context, pages, done and
 * one event per history file), known once the history events start or the diff is counted, so
 * `progress` never exceeds it. A send failure never fails the call.
 */
export function createJudgmentProgressSink(ctx: ToolContext): (event: JudgmentProgressEvent) => void {
  let progress = 0;
  let total: number | undefined;
  return (event) => {
    progress += 1;
    if (event.phase === "diff") total = 5 + Math.min(event.files, 20);
    if (event.phase === "history") total = 5 + event.total;
    if (ctx.progressToken === undefined) return;
    void ctx
      .sendProgress(describeJudgment(event), progress, total !== undefined ? Math.max(total, progress) : undefined)
      .catch((error: unknown) =>
        log("error", `progress send failed: ${error instanceof Error ? error.message : String(error)}`),
      );
  };
}

function describeWard(event: WardProgressEvent): string {
  switch (event.kind) {
    case "snapshot":
      return `Scan snapshot: ${event.files} files`;
    case "scanner-start":
      return `Starting ${event.scanner}`;
    case "scanner-done":
      return `${event.scanner}: ${event.status}, ${event.findings} findings`;
    case "download":
      return `Downloading ${event.scanner} ${event.version}: ${event.bytes} of ${event.total} bytes`;
    case "store":
      return "Warding findings ready";
  }
}

/**
 * The `onProgress` of a Warding. Every event bumps `progress` by 1.
 * Download messages name the Scanner, its version and the bytes so far and
 * total; they never carry a URL or a path. A send failure never fails the
 * call.
 */
export function createWardProgressSink(ctx: ToolContext): (event: WardProgressEvent) => void {
  let progress = 0;
  return (event) => {
    progress += 1;
    const message = describeWard(event);
    if (ctx.progressToken === undefined) return;
    void ctx
      .sendProgress(message, progress)
      .catch((error: unknown) =>
        log("error", `progress send failed: ${error instanceof Error ? error.message : String(error)}`),
      );
  };
}