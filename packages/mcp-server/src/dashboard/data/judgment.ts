import {
  findBriefById,
  HadesConfigError,
  readLatestVerdict,
  type StoredBriefV1,
} from "@hades/engine";

export interface DashEcho {
  quote?: string;
  source?: string;
  confidence: "said" | "inferred" | "none";
}

export interface DashOmen {
  id: string;
  severity: "critical" | "warning" | "nitpick";
  title: string;
  path: string;
  lines: [number, number];
  body: string;
  echo: DashEcho;
  escapedSoul: boolean;
  finding?: { id: string; scanner: string };
  agentPrompt: string;
}

export interface HauntedFile {
  path: string;
  score: number;
  fixes: number;
  reverts: number;
}

export type JudgmentData =
  | { found: false }
  | {
      found: true;
      repo: { id: string; name: string };
      judgedAt: string;
      target: { kind: string; sha?: string; pr?: number };
      headMatches: boolean;
      counts: { critical: number; warning: number; nitpick: number };
      summary?: string;
      omens: DashOmen[];
      haunted: HauntedFile[];
      warnings: string[];
    };

function sourceLabel(kind: string, ref: string): string {
  switch (kind) {
    case "commit-message":
      return `commit ${ref.slice(0, 7)}`;
    case "pr-body":
      return `PR ${ref}`;
    case "review-comment":
      return `review comment ${ref}`;
    case "issue-body":
      return `issue ${ref}`;
    default:
      return `${kind} ${ref}`;
  }
}

/** The Echo line from the omen's own echo plus the brief's source labels. */
function echoOf(
  omen: { echo?: { confidence: string; sourceId?: string; text?: string }; evidence?: { kind: string; sourceId?: string }[] },
  brief: StoredBriefV1 | undefined,
): DashEcho {
  const echo = omen.echo;
  if (echo === undefined || echo.confidence === "none") return { confidence: "none" };
  const confidence = echo.confidence === "said" || echo.confidence === "inferred" ? echo.confidence : "none";
  if (confidence === "none") return { confidence };
  const sourceId =
    echo.sourceId ?? omen.evidence?.find((ref) => ref.kind === "echo")?.sourceId;
  let source: string | undefined;
  if (brief !== undefined && sourceId !== undefined) {
    const found = brief.shown.sources.find((s) => s.id === sourceId);
    if (found !== undefined) source = sourceLabel(found.kind, found.ref);
  }
  const out: DashEcho = { confidence };
  if (typeof echo.text === "string" && echo.text !== "") out.quote = echo.text.slice(0, 300);
  if (source !== undefined) out.source = source.slice(0, 200);
  return out;
}

/**
 * The selected repo's newest saved verdict, with Omen cards (critical first)
 * and the most haunted files of its stored brief. No diff text, no commit
 * message bodies, no test output.
 */
export async function readJudgment(
  hadesHome: string,
  id: string,
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<JudgmentData> {
  void env;
  let latest: Awaited<ReturnType<typeof readLatestVerdict>>;
  try {
    latest = await readLatestVerdict(root, { hadesHome });
  } catch (error) {
    // A deleted or moved repo has no verdict to show; other failures are real.
    if (error instanceof HadesConfigError) return { found: false };
    throw error;
  }
  if (!latest.found) return { found: false };
  const { verdict } = latest;
  let brief: StoredBriefV1 | undefined;
  try {
    const lookup = await findBriefById(hadesHome, verdict.judgmentId);
    if (lookup.status === "found") brief = lookup.brief;
  } catch {
    // A missing brief only hides the haunted card.
  }
  const omens: DashOmen[] = latest.omens.map((omen) => {
    const finding = omen.evidence?.find((ref) => ref.kind === "finding");
    const out: DashOmen = {
      id: omen.id,
      severity: omen.severity,
      title: omen.title,
      path: omen.file,
      lines: omen.lines,
      body: omen.explanation,
      echo: echoOf(omen, brief),
      escapedSoul: omen.escapedSoul,
      agentPrompt: omen.agentPrompt,
    };
    if (finding !== undefined && finding.kind === "finding") {
      out.finding = { id: finding.id, scanner: finding.scanner };
    }
    return out;
  });
  const order = { critical: 0, warning: 1, nitpick: 2 } as const;
  omens.sort((a, b) => order[a.severity] - order[b.severity]);
  const haunted: HauntedFile[] = (brief?.files ?? [])
    .filter((f) => f.haunted.score > 0)
    .map((f) => ({ path: f.path, score: f.haunted.score, fixes: f.haunted.fixes, reverts: f.haunted.reverts }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);
  const target = verdict.target;
  return {
    found: true,
    repo: { id, name: root.split(/[\\/]/).pop() ?? root },
    judgedAt: verdict.updatedAt,
    target: {
      kind: target.kind,
      ...(target.pr !== undefined ? { pr: target.pr } : {}),
      ...(target.pr === undefined ? { sha: shortSide(target.newSide) ?? shortSide(target.baseSide) } : {}),
    },
    headMatches: latest.headMatches,
    counts: { ...verdict.counts },
    ...(verdict.summary !== undefined ? { summary: verdict.summary } : {}),
    omens,
    haunted,
    warnings: latest.warnings,
  };
}

function shortSide(side: string): string | undefined {
  if (side === "working-tree" || side === "index") return undefined;
  if (/^[0-9a-f]{40}$/.test(side)) return side.slice(0, 7);
  return undefined;
}
