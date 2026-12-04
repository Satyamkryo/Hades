import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GITHUB_WRITE_TOKEN, cerberusPreview } from "../src/index.js";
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

describe("cerberus preview", () => {
  it("a pr verdict against the fake host gives the expected request body and a previewId", async () => {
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
      const updated = await updateVerdict(hadesHome, brief, { now: Date.now() }, async () => ({
        accepted: [omen("src/new.js", [1, 1]), omen("src/app.js", [2, 2])],
        summary: "walkthrough",
        write: true,
        value: null,
      }));
      expect(updated.saved).toBe(true);
      const fake = createFakeGithubFetch({ pull: "open" });
      try {
        const preview = await cerberusPreview(brief.judgmentId, {
          hadesHome,
          env: process.env,
          fetch: fake.fetch,
          target: {
            kind: "github",
            host: "github.com",
            baseUrl: FAKE_API_BASE,
            webUrl: FAKE_WEB_BASE,
            project: "octo/lib",
          },
        });
        expect(preview.empty).toBe(false);
        if (preview.empty) return;
        expect(preview.previewId).toMatch(/^p-[0-9a-f]{32}$/);
        expect(preview.pullRequest).toMatchObject({ number: 7, headSha });
        expect(preview.tokenVariable).toBe(GITHUB_WRITE_TOKEN);
        expect(preview.review.event).toBe("COMMENT");
        expect(preview.review.commit_id).toBe(headSha);
        expect(preview.review.comments).toHaveLength(2);
        expect(preview.review.comments[0]).toMatchObject({ path: "src/new.js", side: "RIGHT", line: 1 });
        expect(preview.bodyOmens).toEqual([]);
        expect(preview.review.body).toContain("walkthrough");
      } finally {
        fake.close();
      }
    } finally {
      if (saved === undefined) delete process.env[GITHUB_WRITE_TOKEN];
      else process.env[GITHUB_WRITE_TOKEN] = saved;
    }
  });

  it("a verdict with a summary and no new Omens is postable when no earlier review exists", async () => {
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
      const updated = await updateVerdict(hadesHome, brief, { now: Date.now() }, async () => ({
        accepted: [],
        summary: "walkthrough",
        write: true,
        value: null,
      }));
      expect(updated.saved).toBe(true);
      const fake = createFakeGithubFetch({ pull: "open" });
      try {
        const preview = await cerberusPreview(brief.judgmentId, {
          hadesHome,
          env: process.env,
          fetch: fake.fetch,
          target: {
            kind: "github",
            host: "github.com",
            baseUrl: FAKE_API_BASE,
            webUrl: FAKE_WEB_BASE,
            project: "octo/lib",
          },
        });
        expect(preview.empty).toBe(false);
        if (preview.empty) return;
        expect(preview.review.comments).toEqual([]);
        expect(preview.review.body).toContain("walkthrough");
        expect(preview.bodyOmens).toEqual([]);
      } finally {
        fake.close();
      }
    } finally {
      if (saved === undefined) delete process.env[GITHUB_WRITE_TOKEN];
      else process.env[GITHUB_WRITE_TOKEN] = saved;
    }
  });
});
