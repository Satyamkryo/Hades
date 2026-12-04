import { isKnownGuide } from "../../guides.js";

/**
 * The per-tool input and result tables from the design. Only the listed
 * fields are ever recorded; everything else (branch names, symbols, URLs,
 * Omen fields, Content) is dropped here.
 */

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function str(value: unknown, max = 512): string | undefined {
  return typeof value === "string" && value !== "" ? value.slice(0, max) : undefined;
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function countList(value: unknown): number | undefined {
  return Array.isArray(value) ? value.length : undefined;
}

/** Non-repo allowlisted inputs of a tool call. `repo` is resolved by the recorder. */
export function allowlistedInputs(tool: string, args: Record<string, unknown>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  const takeNum = (key: string, from: string): void => {
    const value = num((args as Record<string, unknown>)[from]);
    if (value !== undefined) out[key] = value;
  };
  const takeStr = (key: string, from: string, max = 64): void => {
    const value = str((args as Record<string, unknown>)[from], max);
    if (value !== undefined) out[key] = value;
  };
  const takeBool = (key: string, from: string): void => {
    const value = bool((args as Record<string, unknown>)[from]);
    if (value !== undefined) out[key] = value;
  };
  switch (tool) {
    case "resurrect": {
      takeNum("limit", "limit");
      const shas = countList(args["shas"]);
      if (shas !== undefined) out["shas"] = shas;
      takeBool("suggestTests", "suggestTests");
      break;
    }
    case "ask_history": {
      takeStr("file", "file", 512);
      const lines = args["lines"];
      if (Array.isArray(lines) && lines.length === 2 && typeof lines[0] === "number" && typeof lines[1] === "number") {
        out["lines"] = `${lines[0]}-${lines[1]}`;
      }
      break;
    }
    case "hades_guide": {
      const name = str(args["name"], 64);
      if (name !== undefined && isKnownGuide(name)) out["name"] = name;
      break;
    }
    case "judge": {
      const target = args["target"];
      if (target !== null && typeof target === "object" && !Array.isArray(target)) {
        const t = target as Record<string, unknown>;
        const kind = str(t["kind"], 64);
        if (kind !== undefined) out["target"] = kind;
        takeTargetSha(out, t, "rev");
        takeTargetSha(out, t, "from");
        takeTargetSha(out, t, "to");
        const prNumber = num(t["number"]);
        if (prNumber !== undefined) out["pr"] = prNumber;
      }
      const files = countList(args["files"]);
      if (files !== undefined) out["files"] = files;
      takeNum("page", "page");
      takeStr("judgmentId", "judgmentId");
      break;
    }
    case "submit_omens": {
      takeStr("judgmentId", "judgmentId");
      const omens = countList(args["omens"]);
      if (omens !== undefined) out["omens"] = omens;
      if (typeof args["summary"] === "string" && args["summary"] !== "") out["summary"] = true;
      break;
    }
    case "ward": {
      takeStr("judgmentId", "judgmentId");
      if (Array.isArray(args["scanners"])) {
        const names = (args["scanners"] as unknown[]).filter((s): s is string => typeof s === "string");
        if (names.length > 0) out["scanners"] = names.slice(0, 3).join(",");
      }
      takeNum("page", "page");
      takeStr("wardId", "wardId");
      break;
    }
    case "ward_report": {
      takeNum("page", "page");
      takeStr("wardId", "wardId");
      break;
    }
    case "archive_preview":
    case "archive_write":
    case "archive_remove": {
      takeBool("confirm", "confirm");
      break;
    }
    case "cerberus_preview":
    case "cerberus_post": {
      takeStr("judgmentId", "judgmentId");
      takeBool("confirm", "confirm");
      break;
    }
    case "hades_dashboard":
    case "summon":
    case "resurrection_report":
    case "rank_haunted":
    case "judgment_report":
      break;
    default:
      break;
  }
  return out;
}

function takeTargetSha(out: Record<string, string | number | boolean>, t: Record<string, unknown>, key: string): void {
  const value = t[key];
  if (typeof value === "string" && /^[0-9a-fA-F]{7,40}$/.test(value)) out[key] = value.slice(0, 7);
}

export interface CerberusSummary {
  pr?: number;
  status?: string;
  reviewUrl?: string;
  placements?: (
    | { omenId: string; path: string; line: number; startLine?: number; side: string }
    | { omenId: string; body: true }
  )[];
  inline?: number;
  inBody?: number;
  comments?: number;
  bodyOmens?: number;
  skipped?: number;
}

/** Numeric counts read from a tool's structured result. Never Content. */
export function resultCounts(tool: string, data: unknown): { counts: Record<string, number>; cerberus?: CerberusSummary } {
  const counts: Record<string, number> = {};
  if (data === null || typeof data !== "object" || Array.isArray(data)) return { counts };
  const d = data as Record<string, unknown>;
  const takeCount = (key: string, value: unknown): void => {
    if (typeof value === "number" && Number.isFinite(value)) counts[key] = Math.trunc(value);
  };
  const takeList = (key: string, value: unknown): void => {
    const n = countList(value);
    if (n !== undefined) counts[key] = n;
  };
  switch (tool) {
    case "judge": {
      takeList("files", d["files"] ?? d["index"]);
      takeCount("page", d["page"]);
      takeCount("pageCount", d["pageCount"]);
      if (typeof d["empty"] === "boolean") counts["empty"] = d["empty"] ? 1 : 0;
      break;
    }
    case "submit_omens": {
      takeList("accepted", d["accepted"]);
      takeList("rejected", d["rejected"]);
      if (d["counts"] !== null && typeof d["counts"] === "object" && !Array.isArray(d["counts"])) {
        const c = d["counts"] as Record<string, unknown>;
        for (const key of ["critical", "warning", "nitpick"]) takeCount(key, c[key]);
      }
      break;
    }
    case "ward":
    case "ward_report": {
      const findings = countList(d["findings"]);
      if (findings !== undefined) counts["findings"] = findings;
      if (Array.isArray(d["scanners"])) {
        counts["scanners"] = (d["scanners"] as unknown[]).filter(
          (s) => s !== null && typeof s === "object" && (s as Record<string, unknown>)["status"] === "ran",
        ).length;
      }
      takeCount("page", d["page"]);
      takeCount("pageCount", d["pageCount"]);
      break;
    }
    case "resurrect":
    case "resurrection_report": {
      if (d["totals"] !== null && typeof d["totals"] === "object" && !Array.isArray(d["totals"])) {
        const t = d["totals"] as Record<string, unknown>;
        for (const key of ["escaped", "buried", "lost"]) takeCount(key, t[key]);
        const processed = num(t["processed"]);
        if (processed !== undefined) counts["summoned"] = processed;
        else {
          const entries = countList(d["entries"]);
          if (entries !== undefined) counts["summoned"] = entries;
        }
      } else {
        takeList("summoned", d["entries"]);
      }
      break;
    }
    case "summon": {
      takeList("candidates", d["candidates"]);
      break;
    }
    case "rank_haunted": {
      takeList("files", d["files"]);
      takeCount("commitsScanned", d["commitsScanned"]);
      break;
    }
    case "ask_history": {
      takeList("commits", d["commits"]);
      takeList("echoes", d["echoes"]);
      break;
    }
    case "archive_preview":
    case "archive_write":
    case "archive_remove": {
      takeList("files", d["files"]);
      break;
    }
    case "cerberus_preview": {
      const cerberus = cerberusFromPreview(d);
      if (cerberus.pr !== undefined) counts["pr"] = cerberus.pr;
      if (cerberus.comments !== undefined) counts["comments"] = cerberus.comments;
      if (cerberus.bodyOmens !== undefined) counts["bodyOmens"] = cerberus.bodyOmens;
      if (cerberus.skipped !== undefined) counts["skipped"] = cerberus.skipped;
      return { counts, cerberus };
    }
    case "cerberus_post": {
      const cerberus = cerberusFromPost(d);
      if (cerberus.pr !== undefined) counts["pr"] = cerberus.pr;
      if (cerberus.inline !== undefined) counts["inline"] = cerberus.inline;
      if (cerberus.inBody !== undefined) counts["inBody"] = cerberus.inBody;
      return { counts, cerberus };
    }
    default:
      break;
  }
  return { counts };
}

function cerberusFromPreview(d: Record<string, unknown>): CerberusSummary {
  const out: CerberusSummary = {};
  const pr = d["pullRequest"];
  if (pr !== null && typeof pr === "object" && !Array.isArray(pr)) {
    const number = num((pr as Record<string, unknown>)["number"]);
    if (number !== undefined) out.pr = Math.trunc(number);
  }
  const review = d["review"];
  if (review !== null && typeof review === "object" && !Array.isArray(review)) {
    const comments = (review as Record<string, unknown>)["comments"];
    if (Array.isArray(comments)) {
      out.comments = comments.length;
      out.placements = [];
      for (const c of comments.slice(0, 100)) {
        if (c === null || typeof c !== "object" || Array.isArray(c)) continue;
        const entry = c as Record<string, unknown>;
        if (typeof entry["omenId"] !== "string" || typeof entry["path"] !== "string") continue;
        if (typeof entry["line"] !== "number" || !Number.isFinite(entry["line"])) continue;
        const placement: { omenId: string; path: string; line: number; startLine?: number; side: string } = {
          omenId: String(entry["omenId"]).slice(0, 64),
          path: String(entry["path"]).slice(0, 512),
          line: Math.trunc(entry["line"] as number),
          side: typeof entry["side"] === "string" ? String(entry["side"]).slice(0, 16) : "RIGHT",
        };
        if (typeof entry["startLine"] === "number" && Number.isFinite(entry["startLine"])) {
          placement.startLine = Math.trunc(entry["startLine"]);
        }
        out.placements.push(placement);
      }
    }
  }
  const bodyOmens = countList(d["bodyOmens"]);
  if (bodyOmens !== undefined) {
    out.bodyOmens = bodyOmens;
    if (Array.isArray(d["bodyOmens"])) {
      out.placements = out.placements ?? [];
      for (const b of (d["bodyOmens"] as unknown[]).slice(0, 100)) {
        if (b === null || typeof b !== "object" || Array.isArray(b)) continue;
        const omenId = (b as Record<string, unknown>)["omenId"];
        if (typeof omenId === "string") out.placements.push({ omenId: omenId.slice(0, 64), body: true });
      }
    }
  }
  const skipped = countList(d["skipped"]);
  if (skipped !== undefined) out.skipped = skipped;
  // comments (up to 100) plus bodyOmens (up to 100) can exceed the Activity
  // event schema limit, which would drop the whole tool-end. Cap the
  // combined list at the schema limit.
  if (out.placements !== undefined && out.placements.length > 100) out.placements.length = 100;
  return out;
}

function cerberusFromPost(d: Record<string, unknown>): CerberusSummary {
  const out: CerberusSummary = {};
  const status = str(d["status"], 64);
  if (status !== undefined) out.status = status;
  // The pull request number is not in the post result; it arrives through
  // the preview placements path in tap.ts. Counts only here.
  const inline = num(d["inline"]);
  if (inline !== undefined) out.inline = Math.trunc(inline);
  const inBody = num(d["inBody"]);
  if (inBody !== undefined) out.inBody = Math.trunc(inBody);
  const reviewUrl = str(d["reviewUrl"], 512);
  if (reviewUrl !== undefined) out.reviewUrl = reviewUrl;
  return out;
}
