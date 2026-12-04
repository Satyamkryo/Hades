import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GITHUB_WRITE_TOKEN, cerberusPost, cerberusPreview } from "../src/index.js";
import type { RemoteTarget } from "@hades/engine";
import { parseMarker, repoFolder } from "@hades/engine";
import { createFakeGithubFetch, FAKE_API_BASE, FAKE_WEB_BASE } from "./helpers/fake-github.js";
import { makeBrief } from "../../engine/test/helpers/judgment-brief.js";
import { makeRepo, type TestRepo } from "../../engine/test/helpers/repo.js";
import { updateVerdict } from "../../engine/src/review/verdict-store.js";
import type { Omen } from "@hades/engine";

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

function target(): RemoteTarget {
  return { kind: "github", host: "github.com", baseUrl: FAKE_API_BASE, webUrl: FAKE_WEB_BASE, project: "octo/lib" };
}

async function makeVerdict(hadesHome: string, dir: string, summary = "walkthrough") {
  const brief = makeBrief(dir, [], {
    target: { kind: "pr", baseSide: BASE, newSide: HEAD, pr: 7 },
    input: { target: { kind: "pr", number: 7 } },
    pr: {
      number: 7,
      url: "https://github.com/octo/lib/pull/7",
      state: "open",
      draft: false,
      title: "t",
      body: "",
      base: { ref: "main", sha: BASE },
      head: { ref: "feature", sha: HEAD },
    },
  });
  const omen = (file: string, lines: [number, number]): Omen => ({
    file,
    side: "new",
    lines,
    severity: "warning",
    title: `omen in ${file}`,
    explanation: "explanation",
  });
  await updateVerdict(hadesHome, brief, { now: Date.now() }, async () => ({
    accepted: [omen("src/new.js", [1, 1]), omen("src/app.js", [2, 2])],
    summary,
    write: true,
    value: null,
  }));
  return brief;
}

interface Seen {
  method: string;
  url: string;
  authorization: string | null;
  body: string | null;
}

/** Stateful wrapper around the fake host: records requests, tracks posted Markers, can override head or add comments. */
function statefulFetch(
  fake: { fetch: typeof fetch },
  opts: { headOverride?: string; extraComments?: unknown[] } = {},
): { fetch: typeof fetch; requests: Seen[]; posted: Map<string, Set<string>> } {
  const requests: Seen[] = [];
  const posted = new Map<string, Set<string>>();
  const collect = (bodyText: string): void => {
    let parsed: { body?: string; comments?: { body?: string }[] };
    try {
      parsed = JSON.parse(bodyText) as typeof parsed;
    } catch {
      return;
    }
    const texts = [parsed.body ?? "", ...(parsed.comments ?? []).map((c) => c.body ?? "")];
    for (const text of texts) {
      for (const line of text.split("\n")) {
        const marker = parseMarker(line.trim());
        if (marker?.kind === "cerberus-comment") {
          let set = posted.get(marker.judgmentId);
          if (set === undefined) {
            set = new Set();
            posted.set(marker.judgmentId, set);
          }
          set.add(marker.omenId);
        } else if (marker?.kind === "cerberus-review") {
          let set = posted.get(marker.judgmentId);
          if (set === undefined) {
            set = new Set();
            posted.set(marker.judgmentId, set);
          }
          for (const id of marker.bodyOmens) set.add(id);
        }
      }
    }
  };
  const fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const body = req.method === "GET" || req.method === "HEAD" ? null : await req.clone().text();
    requests.push({ method: req.method, url: req.url, authorization: req.headers.get("authorization"), body });
    if (req.method === "POST") {
      if (body !== null) collect(body);
      return fake.fetch(req);
    }
    const response = await fake.fetch(req);
    if (opts.headOverride !== undefined && req.method === "GET" && url.pathname === "/repos/octo/lib/pulls/7") {
      const pull = (await response.json()) as { head: { sha: string } };
      pull.head.sha = opts.headOverride;
      return new Response(JSON.stringify(pull), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (req.method === "GET" && url.pathname === "/repos/octo/lib/pulls/7/comments") {
      const page = url.searchParams.get("page") ?? "1";
      if (page !== "1") return response;
      const original = (await response.json()) as unknown[];
      const synthetic: unknown[] = [];
      let id = 9000;
      for (const [jid, ids] of posted) {
        for (const oid of ids) {
          id += 1;
          synthetic.push({
            id,
            html_url: `https://fake.invalid/octo/lib/pull/7#discussion_r${id}`,
            path: "src/new.js",
            line: 1,
            side: "RIGHT",
            body: `posted\n<!-- hades-cerberus:v1 judgment=${jid} omen=${oid} -->`,
            user: { login: "hades-bot" },
          });
        }
      }
      return new Response(JSON.stringify([...original, ...(opts.extraComments ?? []), ...synthetic]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return response;
  }) as typeof fetch;
  return { fetch, requests, posted };
}

describe("cerberus safety", () => {
  it("no POST without confirm, with an unknown previewId, or after the head SHA or comments changed", async () => {
    const savedWrite = process.env[GITHUB_WRITE_TOKEN];
    process.env[GITHUB_WRITE_TOKEN] = ["cerberus", "write", "token", "7f3a"].join("-");
    try {
      const r = makeRepo([{ message: "one", files: { "src/app.js": "x\n" } }]);
      repos.push(r);
      const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
      homes.push(hadesHome);
      const brief = await makeVerdict(hadesHome, r.dir);
      const fake = createFakeGithubFetch({ pull: "open" });
      try {
        const base = { hadesHome, env: process.env, target: target() };
        const plain = statefulFetch(fake);
        const preview = await cerberusPreview(brief.judgmentId, { ...base, fetch: plain.fetch });
        expect(preview.empty).toBe(false);
        if (preview.empty) return;
        await expect(cerberusPost(brief.judgmentId, preview.previewId, false, { ...base, fetch: plain.fetch })).rejects.toThrow();
        await expect(
          cerberusPost(brief.judgmentId, "p-00000000000000000000000000000000", true, { ...base, fetch: plain.fetch }),
        ).rejects.toThrow();
        const staleHead = statefulFetch(fake, { headOverride: "d".repeat(40) });
        await expect(cerberusPost(brief.judgmentId, preview.previewId, true, { ...base, fetch: staleHead.fetch })).rejects.toThrow(/new commits/);
        const staleComments = statefulFetch(fake, {
          extraComments: [
            {
              id: 9991,
              html_url: "https://fake.invalid/x",
              path: "src/new.js",
              line: 1,
              side: "RIGHT",
              body: `old\n<!-- hades-cerberus:v1 judgment=${brief.judgmentId} omen=o1 -->`,
              user: { login: "hades-bot" },
            },
          ],
        });
        await expect(cerberusPost(brief.judgmentId, preview.previewId, true, { ...base, fetch: staleComments.fetch })).rejects.toThrow(/preview again/);
        expect(plain.requests.filter((q) => q.method === "POST")).toHaveLength(0);
        expect(staleHead.requests.filter((q) => q.method === "POST")).toHaveLength(0);
        expect(staleComments.requests.filter((q) => q.method === "POST")).toHaveLength(0);
      } finally {
        fake.close();
      }
    } finally {
      if (savedWrite === undefined) delete process.env[GITHUB_WRITE_TOKEN];
      else process.env[GITHUB_WRITE_TOKEN] = savedWrite;
    }
  });

  it("the POST body equals the Stored preview byte for byte", async () => {
    const savedWrite = process.env[GITHUB_WRITE_TOKEN];
    process.env[GITHUB_WRITE_TOKEN] = ["cerberus", "write", "token", "7f3a"].join("-");
    try {
      const r = makeRepo([{ message: "one", files: { "src/app.js": "x\n" } }]);
      repos.push(r);
      const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
      homes.push(hadesHome);
      const brief = await makeVerdict(hadesHome, r.dir);
      const fake = createFakeGithubFetch({ pull: "open" });
      try {
        const base = { hadesHome, env: process.env, target: target() };
        const wrapped = statefulFetch(fake);
        const preview = await cerberusPreview(brief.judgmentId, { ...base, fetch: wrapped.fetch });
        expect(preview.empty).toBe(false);
        if (preview.empty) return;
        const posted = await cerberusPost(brief.judgmentId, preview.previewId, true, { ...base, fetch: wrapped.fetch });
        expect(posted.status).toBe("posted");
        const posts = wrapped.requests.filter((q) => q.method === "POST");
        expect(posts).toHaveLength(1);
        const storedText = await readFile(path.join(repoFolder(hadesHome, r.dir), "previews", `${preview.previewId}.json`), "utf8");
        const stored = JSON.parse(storedText) as { content: { requestBody: unknown } };
        expect(posts[0]!.body).toBe(JSON.stringify(stored.content.requestBody));
      } finally {
        fake.close();
      }
    } finally {
      if (savedWrite === undefined) delete process.env[GITHUB_WRITE_TOKEN];
      else process.env[GITHUB_WRITE_TOKEN] = savedWrite;
    }
  });

  it("a second post sends no POST, and after one more Omen it posts only that Omen", async () => {
    const savedWrite = process.env[GITHUB_WRITE_TOKEN];
    process.env[GITHUB_WRITE_TOKEN] = ["cerberus", "write", "token", "7f3a"].join("-");
    try {
      const r = makeRepo([{ message: "one", files: { "src/app.js": "x\n" } }]);
      repos.push(r);
      const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
      homes.push(hadesHome);
      const brief = await makeVerdict(hadesHome, r.dir);
      const fake = createFakeGithubFetch({ pull: "open" });
      try {
        const base = { hadesHome, env: process.env, target: target() };
        const wrapped = statefulFetch(fake);
        const first = await cerberusPreview(brief.judgmentId, { ...base, fetch: wrapped.fetch });
        expect(first.empty).toBe(false);
        if (first.empty) return;
        const postedFirst = await cerberusPost(brief.judgmentId, first.previewId, true, { ...base, fetch: wrapped.fetch });
        expect(postedFirst.status).toBe("posted");
        const again = await cerberusPreview(brief.judgmentId, { ...base, fetch: wrapped.fetch });
        expect(again.empty).toBe(true);
        await expect(cerberusPost(brief.judgmentId, first.previewId, true, { ...base, fetch: wrapped.fetch })).rejects.toThrow();
        expect(wrapped.requests.filter((q) => q.method === "POST")).toHaveLength(1);
        await updateVerdict(hadesHome, brief, { now: Date.now() }, async () => ({
          accepted: [
            {
              file: "src/app.js",
              side: "new",
              lines: [3, 3],
              severity: "warning",
              title: "third omen",
              explanation: "explanation",
            },
          ],
          write: true,
          value: null,
        }));
        const third = await cerberusPreview(brief.judgmentId, { ...base, fetch: wrapped.fetch });
        expect(third.empty).toBe(false);
        if (third.empty) return;
        expect(third.review.comments).toHaveLength(1);
        const postedThird = await cerberusPost(brief.judgmentId, third.previewId, true, { ...base, fetch: wrapped.fetch });
        expect(postedThird.status).toBe("posted");
        const posts = wrapped.requests.filter((q) => q.method === "POST");
        expect(posts).toHaveLength(2);
        const secondBody = JSON.parse(posts[1]!.body ?? "{}") as { comments: unknown[] };
        expect(secondBody.comments).toHaveLength(1);
      } finally {
        fake.close();
      }
    } finally {
      if (savedWrite === undefined) delete process.env[GITHUB_WRITE_TOKEN];
      else process.env[GITHUB_WRITE_TOKEN] = savedWrite;
    }
  });

  it("a planted secret appears in no posted body, Stored preview or result", async () => {
    const savedWrite = process.env[GITHUB_WRITE_TOKEN];
    process.env[GITHUB_WRITE_TOKEN] = ["cerberus", "write", "token", "7f3a"].join("-");
    try {
      const secret = ["ghp", "_", "a".repeat(36)].join("");
      const r = makeRepo([{ message: "one", files: { "src/app.js": "x\n" } }]);
      repos.push(r);
      const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
      homes.push(hadesHome);
      const brief = makeBrief(r.dir, [], {
        target: { kind: "pr", baseSide: BASE, newSide: HEAD, pr: 7 },
        input: { target: { kind: "pr", number: 7 } },
        pr: {
          number: 7,
          url: "https://github.com/octo/lib/pull/7",
          state: "open",
          draft: false,
          title: "t",
          body: "",
          base: { ref: "main", sha: BASE },
          head: { ref: "feature", sha: HEAD },
        },
      });
      await updateVerdict(hadesHome, brief, { now: Date.now() }, async () => ({
        accepted: [
          {
            file: "src/new.js",
            side: "new",
            lines: [1, 1],
            severity: "warning",
            title: `omen holding ${secret}`,
            explanation: `explanation holding ${secret}`,
          },
        ],
        summary: `walkthrough holding ${secret}`,
        write: true,
        value: null,
      }));
      const fake = createFakeGithubFetch({ pull: "open" });
      try {
        const base = { hadesHome, env: process.env, target: target() };
        const wrapped = statefulFetch(fake);
        const preview = await cerberusPreview(brief.judgmentId, { ...base, fetch: wrapped.fetch });
        expect(preview.empty).toBe(false);
        if (preview.empty) return;
        const posted = await cerberusPost(brief.judgmentId, preview.previewId, true, { ...base, fetch: wrapped.fetch });
        const posts = wrapped.requests.filter((q) => q.method === "POST").map((q) => q.body ?? "");
        const storedText = await readFile(path.join(repoFolder(hadesHome, r.dir), "previews", `${preview.previewId}.json`), "utf8");
        for (const text of [...posts, storedText, JSON.stringify(preview), JSON.stringify(posted)]) {
          expect(text).not.toContain(secret);
        }
      } finally {
        fake.close();
      }
    } finally {
      if (savedWrite === undefined) delete process.env[GITHUB_WRITE_TOKEN];
      else process.env[GITHUB_WRITE_TOKEN] = savedWrite;
    }
  });

  it("every request uses the Write token and none uses a Read token", async () => {
    const savedWrite = process.env[GITHUB_WRITE_TOKEN];
    const savedRead = process.env["GITHUB_TOKEN"];
    const writeToken = ["cerberus", "write", "token", "9e1b"].join("-");
    process.env[GITHUB_WRITE_TOKEN] = writeToken;
    process.env["GITHUB_TOKEN"] = ["read", "token", "0000"].join("-");
    try {
      const r = makeRepo([{ message: "one", files: { "src/app.js": "x\n" } }]);
      repos.push(r);
      const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
      homes.push(hadesHome);
      const brief = await makeVerdict(hadesHome, r.dir);
      const fake = createFakeGithubFetch({ pull: "open" });
      try {
        const base = { hadesHome, env: process.env, target: target() };
        const wrapped = statefulFetch(fake);
        const preview = await cerberusPreview(brief.judgmentId, { ...base, fetch: wrapped.fetch });
        expect(preview.empty).toBe(false);
        if (preview.empty) return;
        await cerberusPost(brief.judgmentId, preview.previewId, true, { ...base, fetch: wrapped.fetch });
        expect(wrapped.requests.length).toBeGreaterThan(0);
        for (const req of wrapped.requests) {
          expect(req.authorization).toBe(`Bearer ${writeToken}`);
          expect(req.authorization).not.toContain("read-token");
          expect(req.url.startsWith(FAKE_API_BASE)).toBe(true);
        }
      } finally {
        fake.close();
      }
    } finally {
      if (savedWrite === undefined) delete process.env[GITHUB_WRITE_TOKEN];
      else process.env[GITHUB_WRITE_TOKEN] = savedWrite;
      if (savedRead === undefined) delete process.env["GITHUB_TOKEN"];
      else process.env["GITHUB_TOKEN"] = savedRead;
    }
  });
});
