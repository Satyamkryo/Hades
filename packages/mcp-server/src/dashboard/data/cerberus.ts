import { findVerdictById } from "@hades/engine";
import type { ActivityLog, CallState } from "../activity/log.js";

export interface LandedOmen {
  title: string;
  severity: string;
  path?: string;
  lines?: string;
  side: string;
}

export type CerberusData = {
  posted: null | {
    pr: number;
    at: string;
    inline: number;
    inBody: number;
    skipped: number;
    reviewUrl?: string;
    landed: LandedOmen[];
    tokenVariable: string;
    tokenSet: boolean;
  };
  refusal: null | { code: "stale" | "closed" | "preview" | "token" | "other"; text: string; pr?: number };
};

function cerberusCalls(activity: ActivityLog): CallState[] {
  return activity.callsSnapshot.filter((c) => c.tool === "cerberus_preview" || c.tool === "cerberus_post");
}

function tokenVariableFor(host: string | undefined, env: NodeJS.ProcessEnv): { variable: string; set: boolean } {
  const variable = host !== undefined && host !== "github.com"
    ? "HADES_GITHUB_ENTERPRISE_WRITE_TOKEN"
    : "HADES_GITHUB_WRITE_TOKEN";
  return { variable, set: (env[variable] ?? "") !== "" };
}

function matchRefusal(text: string): { code: "stale" | "closed" | "preview" | "token" | "other"; text: string } {
  const oneLine = text.split("\n")[0] ?? text;
  if (oneLine.includes("has new commits since the Judgment")) return { code: "stale", text: oneLine.slice(0, 300) };
  if (oneLine.includes("is not open")) return { code: "closed", text: oneLine.slice(0, 300) };
  if (oneLine.includes("preview is unknown or expired") || oneLine.includes("belongs to another Judgment")) {
    return { code: "preview", text: oneLine.slice(0, 300) };
  }
  if (/Set HADES_GITHUB.*WRITE_TOKEN.*to post/.test(oneLine)) return { code: "token", text: oneLine.slice(0, 300) };
  return { code: "other", text: oneLine.slice(0, 300) };
}

/**
 * This session's newest posted Cerberus review (from the Activity events),
 * with each posted Omen's title from its saved verdict, plus the newest
 * refusal matched to its copy.
 */
export async function readCerberus(
  hadesHome: string,
  activity: ActivityLog,
  env: NodeJS.ProcessEnv,
): Promise<CerberusData> {
  const calls = cerberusCalls(activity).sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
  const posts = calls.filter((c) => c.tool === "cerberus_post" && c.endedAt !== undefined);
  const postedCall = [...posts].reverse().find((c) => c.outcome === "ok" && c.cerberus?.status === "posted");
  let posted: CerberusData["posted"] = null;
  if (postedCall?.cerberus !== undefined && postedCall.cerberus.pr !== undefined) {
    const judgmentId = postedCall.cerberus.judgmentId;
    const lookup = await findVerdictById(hadesHome, judgmentId);
    const verdict = lookup.status === "found" ? lookup.verdict : undefined;
    const byId = new Map((verdict?.omens ?? []).map((o) => [o.id, o]));
    const preview = [...calls]
      .reverse()
      .find((c) => c.tool === "cerberus_preview" && c.inputs["judgmentId"] === judgmentId && c.startedAt <= postedCall.startedAt);
    // Prefer placements stored on the post's own end event when present
    // (tap.ts records the preview placements there); fall back to the
    // preview that ran at or before the post.
    const placements = postedCall.cerberus.placements ?? preview?.cerberus?.placements ?? [];
    const landed: LandedOmen[] = [];
    for (const placement of placements) {
      const omen = byId.get(placement.omenId);
      if (omen === undefined) continue;
      if ("body" in placement) {
        landed.push({ title: omen.title, severity: omen.severity, side: "body" });
      } else {
        landed.push({
          title: omen.title,
          severity: omen.severity,
          path: placement.path,
          lines: placement.startLine !== undefined ? `${placement.startLine}–${placement.line}` : `${placement.line}`,
          side: placement.side,
        });
      }
    }
    const { variable, set } = tokenVariableFor(verdict?.pullRequest?.host, env);
    posted = {
      pr: postedCall.cerberus.pr,
      at: postedCall.endedAt ?? postedCall.startedAt,
      inline: postedCall.counts["inline"] ?? 0,
      inBody: postedCall.counts["inBody"] ?? 0,
      skipped: preview?.counts["skipped"] ?? 0,
      ...(postedCall.cerberus.reviewUrl !== undefined ? { reviewUrl: postedCall.cerberus.reviewUrl } : {}),
      landed,
      tokenVariable: variable,
      tokenSet: set,
    };
  }
  const newest = [...calls].reverse().find((c) => c.endedAt !== undefined);
  let refusal: CerberusData["refusal"] = null;
  if (newest !== undefined && newest.outcome === "error" && newest.error !== undefined) {
    const matched = matchRefusal(newest.error);
    const judgmentId = typeof newest.inputs["judgmentId"] === "string" ? (newest.inputs["judgmentId"] as string) : undefined;
    const preview = judgmentId === undefined ? undefined : activity.previewFor(judgmentId);
    refusal = preview?.pr !== undefined ? { ...matched, pr: preview.pr } : matched;
  }
  return { posted, refusal };
}
