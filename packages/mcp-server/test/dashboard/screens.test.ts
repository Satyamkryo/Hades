import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ResolvedScanner, ScannerExec, ScannerName } from "@hades/engine";
import { makeRepo, type TestRepo } from "../../../engine/test/helpers/repo.js";
import { ActivityLog } from "../../src/dashboard/activity/log.js";
import { connect } from "../helpers/client.js";
import { setupCleanEnv } from "../helpers/env.js";
import { httpGet, startTestServer } from "./helpers.js";

setupCleanEnv();

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function fakeExec(): ScannerExec {
  return async (binary, args) => {
    const src = args[args.length - 1]!;
    if (binary.includes("gitleaks")) {
      const reportIdx = args.indexOf("--report-path");
      const reportPath = reportIdx >= 0 ? args[reportIdx + 1]! : undefined;
      const json = JSON.stringify([
        { RuleID: "generic-api-key", Description: "test leak", File: path.join(src, "src", "app.js"), StartLine: 1, EndLine: 1 },
      ]);
      if (reportPath) await writeFile(reportPath, json, "utf8");
      return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: "", stderrTail: "", durationMs: 5 };
    }
    if (binary.includes("opengrep")) {
      const json = JSON.stringify({
        results: [
          {
            check_id: "hades.js.eval-non-literal",
            path: path.join(src, "src", "app.js"),
            start: { line: 1 },
            end: { line: 1 },
            extra: { severity: "ERROR", message: "eval", lines: "eval(x)", metadata: { cwe: ["CWE-95"] } },
          },
        ],
        errors: [],
      });
      return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: json, stderrTail: "", durationMs: 5 };
    }
    const json = JSON.stringify({ results: [], errors: [] });
    return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: json, stderrTail: "", durationMs: 5 };
  };
}

function fakeResolve(): never {
  return (async (name: ScannerName): Promise<ResolvedScanner> => ({
    scanner: name,
    status: "found",
    version: "9.9.9",
    program: name,
    source: "path",
  })) as never;
}

const PKG = '{"name":"x","scripts":{"test":"node check.mjs"}}\n';
const CHECK_PASS = `process.exit(0);\n`;

describe("dashboard screens", () => {
  it("the repo endpoints return saved results and every page loads data.js with its templates and state cards", async () => {
    const r = makeRepo([
      { message: "init", files: { "package.json": PKG, "check.mjs": CHECK_PASS, "src/app.js": "a\nb\nc\n", "package-lock.json": "{}\n" } },
      { message: "fix crash when b is null", files: { "src/app.js": "a\nb fixed\nc\n" } },
    ]);
    repos.push(r);
    writeFileSync(path.join(r.dir, "src", "app.js"), "a\nb changed\nc\n");
    const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const activity = await ActivityLog.create({ hadesHome, env: {} });
    const { client, close } = await connect({
      hadesHome,
      host: null,
      llm: null,
      env: {},
      activity,
      ward: { exec: fakeExec(), resolve: fakeResolve() },
    });
    try {
      const judged = await client.callTool({ name: "judge", arguments: { repo: r.dir, target: { kind: "uncommitted" } } });
      expect(judged.isError).toBeFalsy();
      const { judgmentId } = judged.structuredContent as { judgmentId: string };
      const submitted = await client.callTool({
        name: "submit_omens",
        arguments: {
          judgmentId,
          omens: [{ file: "src/app.js", lines: [2, 2], severity: "critical", title: "Check b", explanation: "Why the change is risky.", quote: "b changed" }],
          summary: "Walkthrough.",
        },
      });
      expect(submitted.isError).toBeFalsy();
      const warded = await client.callTool({ name: "ward", arguments: { repo: r.dir } });
      expect(warded.isError).toBeFalsy();
      const preview = await client.callTool({ name: "archive_preview", arguments: { repo: r.dir } });
      expect(preview.isError).toBeFalsy();
      const previewId = (preview.structuredContent as { previewId: string }).previewId;
      const written = await client.callTool({ name: "archive_write", arguments: { repo: r.dir, previewId, confirm: true } });
      expect(written.isError).toBeFalsy();
      const resurrected = await client.callTool({ name: "resurrect", arguments: { repo: r.dir, limit: 1 } });
      expect(resurrected.isError).toBeFalsy();
      await activity.flush();

      const { port, cookie, close: closeServer } = await startTestServer(activity, hadesHome);
      try {
        const base = `http://127.0.0.1:${port}`;
        const headers = { Cookie: cookie };
        const reposRes = await httpGet(`${base}/api/repos`, headers);
        expect(reposRes.status).toBe(200);
        const home = JSON.parse(reposRes.body) as {
          repos: { id: string; name: string; root: string; criticalOmens: number | null }[];
          totals: { repos: number };
        };
        expect(home.totals.repos).toBe(1);
        expect(home.repos).toHaveLength(1);
        expect(home.repos[0]!.root).toBe(r.dir);
        expect(home.repos[0]!.criticalOmens).toBe(1);
        const id = home.repos[0]!.id;

        const judgmentRes = await httpGet(`${base}/api/repos/${id}/judgment`, headers);
        expect(judgmentRes.status).toBe(200);
        const judgment = JSON.parse(judgmentRes.body) as { found: boolean; omens: { title: string; severity: string }[] };
        expect(judgment.found).toBe(true);
        expect(judgment.omens).toHaveLength(1);
        expect(judgment.omens[0]).toMatchObject({ title: "Check b", severity: "critical" });

        const underworldRes = await httpGet(`${base}/api/repos/${id}/underworld`, headers);
        expect(underworldRes.status).toBe(200);
        const underworld = JSON.parse(underworldRes.body) as {
          summoning: { found: boolean; escaped: number };
          warding: { found: boolean };
        };
        expect(underworld.summoning.found).toBe(true);
        expect(underworld.summoning.escaped).toBe(1);
        expect(underworld.warding.found).toBe(true);

        const archiveRes = await httpGet(`${base}/api/repos/${id}/archive`, headers);
        expect(archiveRes.status).toBe(200);
        const archive = JSON.parse(archiveRes.body) as { found: boolean; text: string };
        expect(archive.found).toBe(true);
        expect(archive.text).toContain("hades-archive:v1 steering");

        const cerberusRes = await httpGet(`${base}/api/cerberus`, headers);
        expect(cerberusRes.status).toBe(200);
        expect(JSON.parse(cerberusRes.body)).toEqual({ posted: null, refusal: null });

        const pages: [string, string[]][] = [
          ["live.html", ['<script src="data.js"', 'data-t="step"', 'data-state="napping"']],
          ["home.html", ['<script src="data.js"', 'data-t="repo-card"', 'data-state="empty-repos"']],
          ["judgment.html", ['<script src="data.js"', 'data-t="omen"', 'data-state="empty-judgment"']],
          ["underworld.html", ['<script src="data.js"', 'data-t="soul"', 'data-state="empty-underworld"']],
          ["archive.html", ['<script src="data.js"', 'data-h="archive-text"', 'data-state="empty-archive"']],
          ["cerberus.html", ['<script src="data.js"', 'data-t="landed"', 'data-state="empty-cerberus"']],
          ["phantom.html", ['<script src="data.js"', 'data-state="empty-phantom"']],
        ];
        for (const [page, markers] of pages) {
          const res = await httpGet(`${base}/${page}`, headers);
          expect(res.status).toBe(200);
          expect(res.body).toContain('nav.side{view-transition-name:side}');
          for (const marker of markers) expect(res.body).toContain(marker);
        }
      } finally {
        await closeServer();
      }
    } finally {
      await close();
    }
  });
});
