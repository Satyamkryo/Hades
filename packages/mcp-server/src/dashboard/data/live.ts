import type { ActivityLog, CallState } from "../activity/log.js";

/** Where a warning points: the Screen that holds the related result, if any. */
function linkFor(tool: string): string | undefined {
  switch (tool) {
    case "judge":
    case "submit_omens":
      return "judgment.html";
    case "ward":
    case "ward_report":
    case "resurrect":
    case "resurrection_report":
      return "underworld.html";
    case "archive_preview":
    case "archive_write":
    case "archive_remove":
      return "archive.html";
    case "cerberus_preview":
    case "cerberus_post":
      return "cerberus.html";
    default:
      return undefined;
  }
}

export interface Whisper {
  text: string;
  tool: string;
  at: string;
  link?: string;
}

function toolOf(activity: ActivityLog, callId: string | undefined): string {
  if (callId === undefined) return "hades";
  return activity.findCall(callId)?.tool ?? "hades";
}

/** This Session's warning events, newest first. */
export function buildWhispers(activity: ActivityLog): Whisper[] {
  const warnings = activity.eventsAfter(-1).filter((e) => e.kind === "warning");
  const out: Whisper[] = [];
  for (let i = warnings.length - 1; i >= 0; i--) {
    const event = warnings[i]!;
    if (event.kind !== "warning") continue;
    const tool = toolOf(activity, event.callId);
    const link = linkFor(tool);
    out.push({
      text: event.text,
      tool,
      at: event.at,
      ...(link !== undefined ? { link } : {}),
    });
  }
  return out;
}

export interface SessionInfo {
  id: string;
  number: number;
  startedAt: string;
  mode: "auto" | "manual" | "off";
  toolRunning: boolean;
}

export interface LiveSnapshot {
  session: SessionInfo;
  running: CallState | null;
  calls: CallState[];
  whispers: Whisper[];
}

/** The `/api/session` body: who this Session is and whether a tool runs. */
export function buildSession(activity: ActivityLog, mode: "auto" | "manual" | "off"): SessionInfo {
  const running = activity.callsSnapshot.some((c) => c.endedAt === undefined);
  return { id: activity.sessionId, number: activity.sessionNumber, startedAt: activity.startedAt, mode, toolRunning: running };
}

/** The `/api/live` body, built from the in-memory call states. */
export function buildLive(activity: ActivityLog, mode: "auto" | "manual" | "off"): LiveSnapshot {
  const calls = [...activity.callsSnapshot];
  const open = calls.filter((c) => c.endedAt === undefined);
  // The running call is the newest open one; a Session holds at most one.
  const running = open.length > 0 ? open[open.length - 1]! : null;
  const finished = calls
    .filter((c) => c.endedAt !== undefined)
    .sort((a, b) => (a.endedAt ?? "") < (b.endedAt ?? "") ? 1 : -1);
  return {
    session: {
      id: activity.sessionId,
      number: activity.sessionNumber,
      startedAt: activity.startedAt,
      mode,
      toolRunning: running !== null,
    },
    running,
    calls: finished,
    whispers: buildWhispers(activity),
  };
}
