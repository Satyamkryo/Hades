import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeRepo, git, type TestRepo } from "../../engine/test/helpers/repo.js";
import { makeBrief } from "../../engine/test/helpers/judgment-brief.js";
import { updateVerdict } from "../../engine/src/review/verdict-store.js";
import type { Omen } from "@hades/engine";
import { createFakeGithubFetch, FAKE_API_BASE } from "../../cerberus/test/helpers/fake-github.js";
import { connect } from "./helpers/client.js";
import { setupCleanEnv } from "./helpers/env.js";

setupCleanEnv();

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

describe("cerberus tools", () => {
  it("preview then post on a pr verdict", async () => {
    const writeToken = ["cerberus", "write", "token", "7f3a"].join("-");
    const r = makeRepo([{ message: "one", files: { "src/app.js": "x\n" } }]);
    repos.push(r);
    git(r.dir, "remote", "add", "origin", "https://github.com/octo/lib.git");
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
      const rewritingFetch = (async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ): Promise<Response> => {
        const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const rewritten = raw.replace("https://api.github.com", FAKE_API_BASE);
        return fake.fetch(rewritten, init);
      }) as typeof fetch;
      const { client, close } = await connect({
        hadesHome,
        env: { ...process.env, HADES_GITHUB_WRITE_TOKEN: writeToken },
        cerberusFetch: rewritingFetch,
      });
      try {
        const preview = await client.callTool({ name: "cerberus_preview", arguments: { judgmentId: brief.judgmentId } });
        expect(preview.isError).toBeFalsy();
        const data = preview.structuredContent as {
          empty: boolean;
          previewId: string;
          review: { event: string; commit_id: string; comments: { path: string }[] };
        };
        expect(data.empty).toBe(false);
        expect(data.previewId).toMatch(/^p-[0-9a-f]{32}$/);
        expect(data.review.event).toBe("COMMENT");
        expect(data.review.comments).toHaveLength(2);
        const text = (preview.content as { text: string }[])[0]!.text;
        expect(text).toContain("Post this review to the pull request?");
        expect(text).not.toContain("confirm: true");

        const posted = await client.callTool({
          name: "cerberus_post",
          arguments: { judgmentId: brief.judgmentId, previewId: data.previewId, confirm: true },
        });
        expect(posted.isError).toBeFalsy();
        const result = posted.structuredContent as { status: string; reviewId: number; inline: number };
        expect(result.status).toBe("posted");
        expect(result.reviewId).toBe(4001);
        expect(result.inline).toBe(2);
        const posts = fake.requests.filter((q) => q.method === "POST");
        expect(posts.length).toBeGreaterThan(0);
        for (const q of fake.requests) {
          expect(q.authorization).toBe(`Bearer ${writeToken}`);
        }
      } finally {
        await close();
      }
    } finally {
      fake.close();
    }
  });
});
