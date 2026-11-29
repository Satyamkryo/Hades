import type { ProgressEvent } from "@hades/engine";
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
