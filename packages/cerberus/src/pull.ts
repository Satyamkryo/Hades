import { z } from "zod";
import type { HostPullDetails, HostPullFile } from "@hades/engine";
import { createCerberusClient } from "./client.js";
import type { CerberusFailure, CerberusResult } from "./client.js";

type Client = ReturnType<typeof createCerberusClient>;

/** Request caps of Requirement 19.3 per call. */
const FILE_PAGES = 30;
const COMMENT_PAGES = 10;
const REVIEW_PAGES = 10;
const PER_PAGE = 100;

const HEX40 = /^[0-9a-f]{40}$/;

const pullSchema = z
  .object({
    number: z.number().int().positive(),
    html_url: z.string(),
    state: z.enum(["open", "closed"]),
    draft: z.boolean().optional(),
    merged_at: z.string().nullable(),
    title: z.string(),
    body: z.string().nullable(),
    base: z.object({ ref: z.string(), sha: z.string().regex(HEX40) }),
    head: z.object({ ref: z.string(), sha: z.string().regex(HEX40) }),
  })
  .transform(
    (p): HostPullDetails => ({
      number: p.number,
      url: p.html_url,
      state: p.merged_at !== null ? "merged" : p.state,
      draft: p.draft ?? false,
      title: p.title,
      body: p.body ?? "",
      base: { ref: p.base.ref, sha: p.base.sha },
      head: { ref: p.head.ref, sha: p.head.sha },
    }),
  );

const fileSchema = z
  .object({
    filename: z.string(),
    status: z.enum(["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"]),
    previous_filename: z.string().optional(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    patch: z.string().optional(),
  })
  .transform((f): HostPullFile => {
    const file: HostPullFile = {
      path: f.filename,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
    };
    if (f.previous_filename !== undefined) file.previousPath = f.previous_filename;
    if (f.patch !== undefined) file.patch = f.patch;
    return file;
  });

export interface PullComment {
  id: number;
  url: string;
  path: string;
  line: number | null;
  side: string | null;
  body: string;
  login: string;
}

/**
 * A comment or review whose author is gone (`user: null`, e.g. a deleted
 * account) maps to a login that can never match the token's own user, so its
 * Markers are skipped instead of failing the read. Only when the token's own
 * user is unknown does every author count.
 */
export const UNKNOWN_AUTHOR_LOGIN = "hades:unknown-author";

const commentSchema = z
  .object({
    id: z.number(),
    html_url: z.string(),
    path: z.string(),
    line: z.number().nullable().optional(),
    side: z.string().nullable().optional(),
    body: z.string().nullable(),
    user: z.object({ login: z.string() }).nullable(),
  })
  .transform(
    (c): PullComment => ({
      id: c.id,
      url: c.html_url,
      path: c.path,
      line: c.line ?? null,
      side: c.side ?? null,
      body: c.body ?? "",
      login: c.user?.login ?? UNKNOWN_AUTHOR_LOGIN,
    }),
  );

export interface PullReview {
  id: number;
  url: string;
  body: string;
  login: string;
  state: string;
  commitId: string | null;
}

const reviewSchema = z
  .object({
    id: z.number(),
    html_url: z.string(),
    body: z.string().nullable(),
    user: z.object({ login: z.string() }).nullable(),
    state: z.string(),
    commit_id: z.string().nullable().optional(),
  })
  .transform(
    (r): PullReview => ({
      id: r.id,
      url: r.html_url,
      body: r.body ?? "",
      login: r.user?.login ?? UNKNOWN_AUTHOR_LOGIN,
      state: r.state,
      commitId: r.commit_id ?? null,
    }),
  );

const userSchema = z.object({ login: z.string() });

export interface PullReads {
  pull: HostPullDetails;
  files: HostPullFile[];
  comments: PullComment[];
  reviews: PullReview[];
  /**
   * The Write token's own user. `null` when `GET /user` failed: Markers from
   * any author count, with one warning (Requirement 17.2).
   */
  login: string | null;
  warnings: string[];
}

/** Read every page until a short one; a full last page at the cap is an error (Requirement 17.6). */
async function readPages<T>(
  client: Client,
  path: (page: number) => string,
  schema: z.ZodType<T[]>,
  cap: number,
  what: string,
  opts: { signal?: AbortSignal },
): Promise<CerberusResult<T[]>> {
  const out: T[] = [];
  for (let page = 1; page <= cap; page += 1) {
    const result = await client.get(path(page), schema, opts);
    if (!result.ok) return result;
    out.push(...result.data);
    if (result.data.length < PER_PAGE) return { ok: true, data: out };
  }
  const failure: CerberusFailure = {
    kind: "error",
    message: `${client.name} could not read every page of the pull request ${what} (limit of ${cap} pages); refusing because a duplicate cannot be ruled out.`,
  };
  return { ok: false, failure };
}

/**
 * Read the pull request, its files, review comments and reviews (all paged),
 * and the token's user (Requirements 15.1, 17.2, 19.3). Any failure reading
 * the pull request or its files is an error, because placement needs every
 * page; a cap or rate limit before the last comment or review page is an
 * error (Requirement 17.6).
 */
export async function readPull(
  client: Client,
  number: number,
  opts: { signal?: AbortSignal } = {},
): Promise<CerberusResult<PullReads>> {
  if (!Number.isInteger(number) || number < 1) {
    return {
      ok: false,
      failure: { kind: "error", message: `${client.name} pull request number is invalid` },
    };
  }
  const [owner = "", repo = ""] = client.project.split("/");
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`;
  const pull = await client.get(base, pullSchema, opts);
  if (!pull.ok) return pull;
  const files = await readPages(
    client,
    (page) => `${base}/files?per_page=${PER_PAGE}&page=${page}`,
    z.array(fileSchema),
    FILE_PAGES,
    "files",
    opts,
  );
  if (!files.ok) return files;
  const comments = await readPages(
    client,
    (page) => `${base}/comments?per_page=${PER_PAGE}&page=${page}`,
    z.array(commentSchema),
    COMMENT_PAGES,
    "review comments",
    opts,
  );
  if (!comments.ok) return comments;
  const reviews = await readPages(
    client,
    (page) => `${base}/reviews?per_page=${PER_PAGE}&page=${page}`,
    z.array(reviewSchema),
    REVIEW_PAGES,
    "reviews",
    opts,
  );
  if (!reviews.ok) return reviews;

  const warnings: string[] = [];
  let login: string | null = null;
  const user = await client.get("/user", userSchema, opts);
  if (user.ok) {
    login = user.data.login;
  } else if (user.failure.kind === "cancelled") {
    return { ok: false, failure: user.failure };
  } else {
    warnings.push(
      "the token's own user could not be read, so posted Markers from any author count as already posted",
    );
  }
  return {
    ok: true,
    data: { pull: pull.data, files: files.data, comments: comments.data, reviews: reviews.data, login, warnings },
  };
}
