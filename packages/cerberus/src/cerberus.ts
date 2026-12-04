import {
  HadesAbortError,
  HadesConfigError,
  buildPreview,
  checkPreview,
  defaultHadesHome,
  findVerdictById,
  loadPreview,
  makeSecretRedactor,
  readHostSettings,
  readRemoteTarget,
  savePreview,
  validateRepo,
  type HostPullFile,
  type RemoteTarget,
  type StoredOmen,
  type VerdictV1,
} from "@hades/engine";
import { adapterName, readWriteToken } from "./config.js";
import { createCerberusClient } from "./client.js";
import { dedupePostedOmens } from "./dedupe.js";
import { placeOmens } from "./place.js";
import { renderCerberusReview } from "./render.js";
import { readPull } from "./pull.js";

export interface CerberusPreviewOptions {
  hadesHome?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  /** Injected Remote target for tests; otherwise read from the repo's origin. */
  target?: RemoteTarget;
  signal?: AbortSignal;
}

export interface CerberusPostOptions extends CerberusPreviewOptions {}

export interface CerberusPullRef {
  number: number;
  url: string;
  headSha: string;
}

export interface CerberusReviewComment {
  omenId: string;
  path: string;
  side: "RIGHT" | "LEFT";
  line: number;
  startLine?: number;
  startSide?: "RIGHT" | "LEFT";
  body: string;
}

export interface CerberusRequestBody {
  commit_id: string;
  event: "COMMENT";
  body: string;
  comments: Omit<CerberusReviewComment, "omenId">[];
}

export interface StoredCerberusContent {
  judgmentId: string;
  apiBase: string;
  project: string;
  number: number;
  headSha: string;
  requestBody: CerberusRequestBody;
  builtAt: string;
}

export type CerberusPreviewResult =
  | {
      empty: true;
      reason: string;
      pullRequest: CerberusPullRef;
      tokenVariable: string;
      skipped: { omenId: string; reviewUrl?: string }[];
      warnings: string[];
      earlierUrl?: string;
    }
  | {
      empty: false;
      previewId: string;
      expiresAt: string;
      pullRequest: CerberusPullRef;
      tokenVariable: string;
      review: CerberusRequestBody & { comments: CerberusReviewComment[] };
      bodyOmens: { omenId: string; reason: string }[];
      skipped: { omenId: string; reviewUrl?: string }[];
      warnings: string[];
      followUp?: string;
    };

export type CerberusPostResult =
  | {
      status: "posted";
      reviewId: number;
      reviewUrl: string;
      inline: number;
      inBody: number;
      warnings: string[];
      followUp?: string;
    }
  | { status: "maybe-created"; reason: string; warnings: string[] }
  | { status: "cancelled"; sent: boolean; reason: string; warnings: string[] };

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted ?? false;
}

function splitProject(project: string): [string, string] {
  const parts = project.split("/");
  if (parts.length !== 2 || parts[0] === "" || parts[1] === "") {
    throw new HadesConfigError("the verdict's pull request project is not valid; judge again");
  }
  return [parts[0]!, parts[1]!];
}

/** Every GitHub request path is built from the verdict's project, each part URL-encoded, never raw. */
export function reviewsPath(project: string, number: number): string {
  const [owner, repo] = splitProject(project);
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}/reviews`;
}

interface Resolved {
  verdict: VerdictV1;
  repo: string;
  hadesHome: string;
  env: NodeJS.ProcessEnv;
  target: RemoteTarget;
  token: string;
  tokenVariable: string;
  adapter: string;
}

async function resolveVerdict(
  judgmentId: string,
  opts: CerberusPreviewOptions,
): Promise<Resolved> {
  const hadesHome = opts.hadesHome ?? defaultHadesHome();
  const env = opts.env ?? process.env;
  const found = await findVerdictById(hadesHome, judgmentId);
  if (found.status !== "found") {
    throw new HadesConfigError("This Judgment is unknown or expired; call judge again without judgmentId");
  }
  const verdict = found.verdict;
  if (verdict.target.kind !== "pr") {
    throw new HadesConfigError("Cerberus posts only pull request verdicts; judge a pull request first");
  }
  const pullRequest = verdict.pullRequest;
  if (pullRequest === undefined) {
    throw new HadesConfigError("this verdict has no pull request section; judge again");
  }
  if (verdict.omens.length === 0 && (verdict.summary === undefined || verdict.summary === "")) {
    throw new HadesConfigError("this verdict has no accepted Omens and no walkthrough summary; nothing to post");
  }
  const validated = await validateRepo(verdict.repo);
  const repo = validated.repo;
  let target = opts.target;
  if (target === undefined) {
    const settings = readHostSettings(env);
    const remote = await readRemoteTarget(repo, settings.known);
    if (remote.kind === "local") {
      throw new HadesConfigError("pull requests need a remote on a supported git host");
    }
    target = remote;
  }
  if (target.host.toLowerCase() !== pullRequest.host.toLowerCase()) {
    throw new HadesConfigError("the Repo's remote host differs from the verdict's pull request host; judge again");
  }
  if (target.project.toLowerCase() !== pullRequest.project.toLowerCase()) {
    throw new HadesConfigError("the Repo's remote project differs from the verdict's pull request project; judge again");
  }
  const picked = readWriteToken(target, env);
  return {
    verdict,
    repo,
    hadesHome,
    env,
    target,
    token: picked.token,
    tokenVariable: picked.variable,
    adapter: adapterName(target),
  };
}

function isStoredCerberusContent(value: unknown): value is StoredCerberusContent {
  if (typeof value !== "object" || value === null) return false;
  const c = value as Record<string, unknown>;
  const body = c["requestBody"] as Record<string, unknown> | undefined;
  return (
    typeof c["judgmentId"] === "string" &&
    typeof c["apiBase"] === "string" &&
    typeof c["project"] === "string" &&
    typeof c["number"] === "number" &&
    typeof c["headSha"] === "string" &&
    typeof c["builtAt"] === "string" &&
    typeof body === "object" &&
    body !== null &&
    (body["event"] as unknown) === "COMMENT" &&
    typeof (body["commit_id"] as unknown) === "string" &&
    typeof (body["body"] as unknown) === "string" &&
    Array.isArray(body["comments"])
  );
}

/**
 * Preview a Cerberus review (Requirement 13.1, 14, 15, 17): find the verdict,
 * check it names this repo's pull request, read the pull request, place and
 * render the new Omens, and store the preview. Returns `empty: true` when
 * every Omen is already posted.
 */
export async function cerberusPreview(
  judgmentId: string,
  opts: CerberusPreviewOptions = {},
): Promise<CerberusPreviewResult> {
  const resolved = await resolveVerdict(judgmentId, opts);
  const { verdict, repo, hadesHome, target, token, tokenVariable, adapter } = resolved;
  const pullRequest = verdict.pullRequest!;
  const client = createCerberusClient({
    target,
    name: adapter,
    project: pullRequest.project,
    token,
    tokenVariable,
    ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
  });
  const read = await readPull(client, pullRequest.number, {
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  });
  if (!read.ok) {
    if (read.failure.kind === "cancelled") throw new HadesAbortError();
    if (read.failure.kind === "rate-limited") {
      throw new HadesConfigError(read.failure.message);
    }
    throw new HadesConfigError(read.failure.message);
  }
  const { pull, files, comments, reviews, login, warnings } = read.data;
  if (pull.state !== "open") {
    throw new HadesConfigError("the pull request is not open; nothing was posted");
  }
  if (pull.head.sha !== pullRequest.headSha) {
    throw new HadesConfigError("the pull request has new commits since the Judgment; judge it again");
  }
  const omensById = new Map<string, StoredOmen>(verdict.omens.map((o) => [o.id, o]));
  const placedAll = placeOmens(
    verdict.omens.map((o) => ({ id: o.id, file: o.file, side: o.side, lines: o.lines, severity: o.severity })),
    files as HostPullFile[],
  );
  const deduped = dedupePostedOmens(judgmentId, comments, reviews, login);
  const posted = deduped.posted;
  const placed = placedAll.placed.filter((p) => !posted.has(p.omenId));
  const body = placedAll.body.filter((b) => !posted.has(b.omenId));
  const skipped = [...posted].map((omenId) => ({
    omenId,
    ...(deduped.earlierUrl !== undefined ? { reviewUrl: deduped.earlierUrl } : {}),
  }));
  const allWarnings = [...warnings, ...deduped.warnings];
  const pullRef: CerberusPullRef = { number: pullRequest.number, url: pull.url, headSha: pullRequest.headSha };
  if (placed.length === 0 && body.length === 0) {
    // A verdict with a walkthrough summary and no new Omens is still
    // postable when no earlier Cerberus review exists: the summary alone is
    // worth posting. With an earlier review (or no summary either) there is
    // nothing new to post.
    const hasSummary = verdict.summary !== undefined && verdict.summary !== "";
    if (!hasSummary || deduped.earlierUrl !== undefined) {
      return {
        empty: true,
        reason: "the verdict is already on the pull request; nothing new to post",
        pullRequest: pullRef,
        tokenVariable,
        skipped,
        warnings: allWarnings,
        ...(deduped.earlierUrl !== undefined ? { earlierUrl: deduped.earlierUrl } : {}),
      };
    }
  }
  const newById = new Map<string, StoredOmen>(
    [...placed.map((p) => p.omenId), ...body.map((b) => b.omenId)].flatMap((id) => {
      const omen = omensById.get(id);
      return omen === undefined ? [] : [[id, omen] as const];
    }),
  );
  const previewRedactor = makeSecretRedactor(resolved.env);
  const followUp =
    deduped.earlierUrl !== undefined ? `This review follows an earlier one: ${deduped.earlierUrl}` : undefined;
  const rendered = renderCerberusReview(judgmentId, newById, placed, body, verdict.summary, followUp, previewRedactor);
  // The request body GitHub receives: inline comments carry path/side/lines/body, never the Omen id.
  const requestBody: CerberusRequestBody = {
    commit_id: pullRequest.headSha,
    event: "COMMENT",
    body: rendered.body,
    comments: rendered.comments.map((c) => ({
      path: c.path,
      side: c.side,
      line: c.line,
      ...(c.startLine !== undefined ? { start_line: c.startLine } : {}),
      ...(c.startSide !== undefined ? { start_side: c.startSide } : {}),
      body: c.body,
    })),
  };
  const builtAt = new Date().toISOString();
  const content: StoredCerberusContent = {
    judgmentId,
    apiBase: target.baseUrl,
    project: pullRequest.project,
    number: pullRequest.number,
    headSha: pullRequest.headSha,
    requestBody,
    builtAt,
  };
  const stored = buildPreview(content, builtAt);
  await savePreview(hadesHome, repo, stored);
  const reviewWithIds: CerberusRequestBody & { comments: CerberusReviewComment[] } = {
    ...requestBody,
    comments: rendered.comments.map((c) => ({
      omenId: c.omenId,
      path: c.path,
      side: c.side,
      line: c.line,
      ...(c.startLine !== undefined ? { startLine: c.startLine } : {}),
      ...(c.startSide !== undefined ? { startSide: c.startSide } : {}),
      body: c.body,
    })),
  };
  return {
    empty: false,
    previewId: stored.previewId,
    expiresAt: stored.expiresAt,
    pullRequest: pullRef,
    tokenVariable,
    review: reviewWithIds,
    bodyOmens: body.map((b) => ({ omenId: b.omenId, reason: b.reason })),
    skipped,
    warnings: allWarnings,
    ...(followUp !== undefined ? { followUp } : {}),
  };
}

/**
 * Post a Cerberus review (Requirement 13.2, 17.4, 17.5, 19.2): `confirm`
 * must be true; the checks and reads repeat, the preview rebuilds with the
 * Stored preview's build time, and exactly one POST sends the Stored preview's
 * body. A timeout or network error returns a may-have-been-created result so
 * the next preview can find the Markers and skip them.
 */
export async function cerberusPost(
  judgmentId: string,
  previewId: string,
  confirm: boolean,
  opts: CerberusPostOptions = {},
): Promise<CerberusPostResult> {
  if (confirm !== true) {
    throw new HadesConfigError("cerberus_post posts nothing without confirm: true and the previewId from cerberus_preview.");
  }
  if (isAborted(opts.signal)) {
    return { status: "cancelled", sent: false, reason: "cancelled before the POST was sent", warnings: [] };
  }
  const resolved = await resolveVerdict(judgmentId, opts);
  const { verdict, repo, hadesHome, target, token, tokenVariable, adapter } = resolved;
  const pullRequest = verdict.pullRequest!;
  const loaded = await loadPreview(hadesHome, repo, previewId);
  const rawContent = loaded.status === "found" ? loaded.preview.content : undefined;
  if (loaded.status !== "found" || rawContent === undefined || !isStoredCerberusContent(rawContent)) {
    throw new HadesConfigError("the preview is unknown or expired; call cerberus_preview again");
  }
  const stored = loaded.preview;
  const storedContent = rawContent;
  if (storedContent.judgmentId !== judgmentId) {
    throw new HadesConfigError("the preview belongs to another Judgment; call cerberus_preview again");
  }
  const client = createCerberusClient({
    target,
    name: adapter,
    project: pullRequest.project,
    token,
    tokenVariable,
    ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
  });
  const read = await readPull(client, pullRequest.number, {
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  });
  if (!read.ok) {
    if (read.failure.kind === "cancelled") {
      return { status: "cancelled", sent: false, reason: "cancelled before the POST was sent", warnings: [] };
    }
    if (read.failure.kind === "rate-limited") throw new HadesConfigError(read.failure.message);
    throw new HadesConfigError(read.failure.message);
  }
  const { pull, files, comments, reviews, login, warnings } = read.data;
  if (pull.state !== "open") {
    throw new HadesConfigError("the pull request is not open; nothing was posted");
  }
  if (pull.head.sha !== pullRequest.headSha) {
    throw new HadesConfigError("the pull request has new commits since the Judgment; judge it again");
  }
  const omensById = new Map<string, StoredOmen>(verdict.omens.map((o) => [o.id, o]));
  const placedAll = placeOmens(
    verdict.omens.map((o) => ({ id: o.id, file: o.file, side: o.side, lines: o.lines, severity: o.severity })),
    files as HostPullFile[],
  );
  const deduped = dedupePostedOmens(judgmentId, comments, reviews, login);
  const posted = deduped.posted;
  const placed = placedAll.placed.filter((p) => !posted.has(p.omenId));
  const body = placedAll.body.filter((b) => !posted.has(b.omenId));
  const newById = new Map<string, StoredOmen>(
    [...placed.map((p) => p.omenId), ...body.map((b) => b.omenId)].flatMap((id) => {
      const omen = omensById.get(id);
      return omen === undefined ? [] : [[id, omen] as const];
    }),
  );
  const previewRedactor = makeSecretRedactor(resolved.env);
  const followUp =
    deduped.earlierUrl !== undefined ? `This review follows an earlier one: ${deduped.earlierUrl}` : undefined;
  const rendered = renderCerberusReview(judgmentId, newById, placed, body, verdict.summary, followUp, previewRedactor);
  const rebuiltBody: CerberusRequestBody = {
    commit_id: pullRequest.headSha,
    event: "COMMENT",
    body: rendered.body,
    comments: rendered.comments.map((c) => ({
      path: c.path,
      side: c.side,
      line: c.line,
      ...(c.startLine !== undefined ? { start_line: c.startLine } : {}),
      ...(c.startSide !== undefined ? { start_side: c.startSide } : {}),
      body: c.body,
    })),
  };
  const rebuilt: StoredCerberusContent = {
    judgmentId,
    apiBase: target.baseUrl,
    project: pullRequest.project,
    number: pullRequest.number,
    headSha: pullRequest.headSha,
    requestBody: rebuiltBody,
    builtAt: stored.builtAt,
  };
  if (!checkPreview(stored, rebuilt).ok) {
    const reason =
      pull.head.sha !== storedContent.headSha
        ? "the pull request has new commits since the preview; preview again with cerberus_preview"
        : "the pull request has new comments from Hades since the preview; preview again with cerberus_preview";
    throw new HadesConfigError(reason);
  }
  // Exactly one POST of the Stored preview's body, byte for byte.
  const [owner, repoName] = splitProject(pullRequest.project);
  const postPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/pulls/${pullRequest.number}/reviews`;
  if (isAborted(opts.signal)) {
    return { status: "cancelled", sent: false, reason: "cancelled before the POST was sent", warnings };
  }
  // Minimal shape for the created-review response.
  const { z } = await import("zod");
  const createdSchema = z.object({ id: z.number(), html_url: z.string() });
  let postedResponse;
  try {
    postedResponse = await client.post(postPath, storedContent.requestBody, createdSchema, {
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
  } catch (error) {
    if (isAborted(opts.signal)) {
      return { status: "cancelled", sent: true, reason: "cancelled after the POST was sent; preview again to see if it was created", warnings };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { status: "maybe-created", reason: `the review may have been created (${message}); preview again`, warnings: warnings };
  }
  if (!postedResponse.ok) {
    const failure = postedResponse.failure;
    if (failure.kind === "cancelled") {
      return { status: "cancelled", sent: true, reason: "cancelled after the POST was sent; preview again to see if it was created", warnings };
    }
    // A timeout or network error after sending: the review may exist; preview again to find its Markers.
    if (failure.kind === "error" && failure.status === undefined) {
      return { status: "maybe-created", reason: `${failure.message}; preview again`, warnings: warnings };
    }
    if (failure.kind === "rate-limited") {
      throw new HadesConfigError(failure.message);
    }
    throw new HadesConfigError(failure.kind === "error" ? failure.message : "the review POST failed");
  }
  const inline = storedContent.requestBody.comments.length;
  const inBody = (() => {
    try {
      const last = storedContent.requestBody.body.split("\n").at(-1) ?? "";
      if (last.includes("body-omens=")) {
        const after = (last.split("body-omens=")[1] ?? "").split("-->")[0] ?? "";
        const ids = after.trim();
        if (ids === "") return 0;
        return ids.split(",").filter((s: string) => s !== "").length;
      }
    } catch {
      // fall through
    }
    return 0;
  })();
  return {
    status: "posted",
    reviewId: postedResponse.data.id,
    reviewUrl: postedResponse.data.html_url,
    inline,
    inBody,
    warnings,
    ...(followUp !== undefined ? { followUp } : {}),
  };
}
