import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GITHUB_WRITE_TOKEN, cerberusPost, cerberusPreview } from "../src/index.js";
import { createFakeGithubFetch, FAKE_API_BASE, FAKE_WEB_BASE } from "./helpers/fake-github.js";import { makeBrief } from "../../engine/test/helpers/judgment-brief.js";
import { makeRepo, type TestRepo } from "../../engine/test/helpers/repo.js";
import { updateVerdict } from "../../engine/src/review/verdict-store.js";
import { parseMarker, type Omen } from "@hades/engine";

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

describe("cerberus post", () => {
  it("preview then post sends one POST to the fake host with the previewed body", async () => {
    const saved = process.env[GITHUB_WRITE_TOKEN];
    process.env[GITHUB_WRITE_TOKEN] = ["cerberus", "write", "token", "7f3a"].join("-");
    try {
      const r = makeRepo([{ message: "one", files: { "src/app.js": "x\n" } }]);
      repos.push(r);
      const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
      homes.push(hadesHome);
      const headSha = "a".repeat(40);
      const baseSha = "b".repeat(40);
      const brief = makeBrief(r.dir, [], {
        target: { kind: "pr", baseSide: baseSha, newSide: headSha, pr: 7 },
        input: { target: { kind: "pr", number: 7 } },
        pr: {
          number: 7,
          url: "https://github.com/octo/lib/pull/7",
          state: "open",
          draft: false,
          title: "t",
          body: "",
          base: { ref: "main", sha: baseSha },
          head: { ref: "feature", sha: headSha },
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
        summary: "walkthrough",
        write: true,
        value: null,
      }));
      const fake = createFakeGithubFetch({ pull: "open" });
      try {
        const target = {
          kind: "github" as const,
          host: "github.com",
          baseUrl: FAKE_API_BASE,
          webUrl: FAKE_WEB_BASE,
          project: "octo/lib",
        };
        const preview = await cerberusPreview(brief.judgmentId, {
          hadesHome,
          env: process.env,
          fetch: fake.fetch,
          target,
        });
        expect(preview.empty).toBe(false);
        if (preview.empty) return;
        const posted = await cerberusPost(brief.judgmentId, preview.previewId, true, {
          hadesHome,
          env: process.env,
          fetch: fake.fetch,
          target,
        });
        expect(posted.status).toBe("posted");
        if (posted.status !== "posted") return;
        expect(posted.reviewId).toBe(4001);
        expect(posted.inline).toBe(2);
        const posts = fake.requests.filter((req) => req.method === "POST");
        expect(posts).toHaveLength(1);
        const sent = JSON.parse(posts[0]!.body ?? "{}") as {
          commit_id: string;
          event: string;
          body: string;
          comments: { path: string; body: string }[];
        };
        expect(sent.commit_id).toBe(headSha);
        expect(sent.event).toBe("COMMENT");
        expect(sent.body).toBe(preview.review.body);
        expect(sent.comments).toHaveLength(2);
        expect(sent.comments.map((c) => c.path).sort()).toEqual(["src/app.js", "src/new.js"]);
      } finally {
        fake.close();
      }
    } finally {
      if (saved === undefined) delete process.env[GITHUB_WRITE_TOKEN];
      else process.env[GITHUB_WRITE_TOKEN] = saved;
    }
  });

  it("with an earlier review, the follow-up line sits above the review Marker last line", async () => {
    const saved = process.env[GITHUB_WRITE_TOKEN];
    process.env[GITHUB_WRITE_TOKEN] = ["cerberus", "write", "token", "7f3a"].join("-");
    // The recorded fixtures hold Markers for this judgment: o1 and o2 are
    // already posted (comments page 1) and o3 too (comments page 2), so only
    // o4 is new and the review follows the earlier one.
    const judgmentId = "j-abcdef012345-0123456789abcdef";
    try {
      const r = makeRepo([{ message: "one", files: { "src/app.js": "x\n" } }]);
      repos.push(r);
      const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
      homes.push(hadesHome);
      const headSha = "a".repeat(40);
      const baseSha = "b".repeat(40);
      const brief = {
        ...makeBrief(r.dir, [], {
          target: { kind: "pr", baseSide: baseSha, newSide: headSha, pr: 7 },
          input: { target: { kind: "pr", number: 7 } },
          pr: {
            number: 7,
            url: "https://github.com/octo/lib/pull/7",
            state: "open",
            draft: false,
            title: "t",
            body: "",
            base: { ref: "main", sha: baseSha },
            head: { ref: "feature", sha: headSha },
          },
        }),
        judgmentId,
      };
      const omen = (file: string, lines: [number, number]): Omen => ({
        file,
        side: "new",
        lines,
        severity: "warning",
        title: `omen in ${file}`,
        explanation: "explanation",
      });
      await updateVerdict(hadesHome, brief, { now: Date.now() }, async () => ({
        accepted: [
          omen("src/new.js", [1, 1]),
          omen("src/app.js", [2, 2]),
          omen("src/app.js", [3, 3]),
          omen("src/app.js", [100, 100]),
        ],
        summary: "walkthrough",
        write: true,
        value: null,
      }));
      const fake = createFakeGithubFetch({ pull: "open" });
      try {
        const target = {
          kind: "github" as const,
          host: "github.com",
          baseUrl: FAKE_API_BASE,
          webUrl: FAKE_WEB_BASE,
          project: "octo/lib",
        };
        const preview = await cerberusPreview(judgmentId, {
          hadesHome,
          env: process.env,
          fetch: fake.fetch,
          target,
        });
        expect(preview.empty).toBe(false);
        if (preview.empty) return;
        expect(preview.followUp).toContain("follows an earlier one");
        expect(preview.bodyOmens.map((b) => b.omenId)).toEqual(["o4"]);
        const posted = await cerberusPost(judgmentId, preview.previewId, true, {
          hadesHome,
          env: process.env,
          fetch: fake.fetch,
          target,
        });
        expect(posted.status).toBe("posted");
        if (posted.status !== "posted") return;
        expect(posted.inline).toBe(0);
        expect(posted.inBody).toBe(1);
        const posts = fake.requests.filter((req) => req.method === "POST");
        expect(posts).toHaveLength(1);
        const sent = JSON.parse(posts[0]!.body ?? "{}") as { body: string };
        const lastLine = sent.body.split("\n").at(-1) ?? "";
        expect(parseMarker(lastLine)).toEqual({
          kind: "cerberus-review",
          judgmentId,
          bodyOmens: ["o4"],
        });
      } finally {
        fake.close();
      }
    } finally {
      if (saved === undefined) delete process.env[GITHUB_WRITE_TOKEN];
      else process.env[GITHUB_WRITE_TOKEN] = saved;
    }
  });
});
