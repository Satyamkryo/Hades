import type { ProgressEvent } from "../src/index.js";

const shortSha = (sha: string): string => sha.slice(0, 7);

/** One plain line per progress event, for the summon script. */
export function formatProgress(event: ProgressEvent): string {
  switch (event.phase) {
    case "scan":
      return `scan: ${event.commitsScanned} commits scanned, ${event.candidates} candidate fixes`;
    case "baseline":
      return "baseline: running the tests on the unchanged code";
    case "choose":
      return `choose: fixes chosen by ${event.confirmation}`;
    case "summon":
      return event.state === "start"
        ? `summon ${event.index + 1}/${event.total}: ${shortSha(event.sha)} started`
        : `summon ${event.index + 1}/${event.total}: ${shortSha(event.sha)} ${event.label}`;
    case "done":
      return "done: building the report";
  }
}