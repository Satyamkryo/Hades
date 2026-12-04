import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

function git(repo: string, args: string[]): string {
  return execFileSync("git", ["--no-optional-locks", "-C", repo, ...args], { encoding: "utf8" }).trim();
}

function treeHash(repo: string): string {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name === ".git") continue;
      const full = path.join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) out.push(`${path.relative(repo, full)}:${st.size}:${st.mtimeMs}`);
    }
  };
  walk(repo);
  return out.join("\n");
}

function repoFingerprint(repo: string): string {
  const head = git(repo, ["rev-parse", "HEAD"]);
  const status = execFileSync("git", ["--no-optional-locks", "-C", repo, "status", "--porcelain=v2", "-z"], { encoding: "utf8" });
  const index = path.join(repo, ".git", "index");
  const indexStat = statSync(index);
  const indexBytes = readFileSync(index).toString("base64");
  return [head, status, `${indexStat.size}:${indexStat.mtimeMs}`, indexBytes, treeHash(repo)].join("\n---\n");
}

function homeFingerprint(hadesHome: string): string {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const rel = path.relative(hadesHome, path.join(dir, name));
      if (rel === "activity" || rel.startsWith(`activity${path.sep}`) || rel === "dashboard-profile" || rel.startsWith(`dashboard-profile${path.sep}`)) continue;
      const full = path.join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) out.push(`${rel}:${st.size}:${st.mtimeMs}:${readFileSync(full).toString("base64")}`);
    }
  };
  walk(hadesHome);
  return out.join("\n");
}

describe("dashboard read-only", () => {
  it("serving every screen, endpoint and the stream changes neither the repo nor the Hades home outside activity/", async () => {
    const r = makeRepo([
      { message: "add calc", files: { "calc.js": "a\nb\nc\n" } },
      { message: "fix crash when b is null", files: { "calc.js": "a\nb fixed\nc\n" } },
    ]);
    repos.push(r);
    writeFileSync(path.join(r.dir, "calc.js"), "a\nb changed\nc\n");
    const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const activity = await ActivityLog.create({ hadesHome, env: {} });
    const { client, close } = await connect({ hadesHome, host: null, llm: null, env: {}, activity });
    let legacyPath = "";
    try {
      const judged = await client.callTool({ name: "judge", arguments: { repo: r.dir, target: { kind: "commit", rev: "HEAD" } } });
      expect(judged.isError).toBeFalsy();
      const { judgmentId } = judged.structuredContent as { judgmentId: string };
      const submitted = await client.callTool({
        name: "submit_omens",
        arguments: {
          judgmentId,
          omens: [{ file: "calc.js", lines: [2, 2], severity: "warning", title: "Check b", explanation: "Why.", quote: "b fixed" }],
        },
      });
      expect(submitted.isError).toBeFalsy();
      const preview = await client.callTool({ name: "archive_preview", arguments: { repo: r.dir } });
      expect(preview.isError).toBeFalsy();
      const previewId = (preview.structuredContent as { previewId: string }).previewId;
      const written = await client.callTool({ name: "archive_write", arguments: { repo: r.dir, previewId, confirm: true } });
      expect(written.isError).toBeFalsy();
      // A legacy report the dashboard must leave exactly alone.
      legacyPath = path.join(hadesHome, "reports", "legacy-report.json");
      rmSync(path.join(hadesHome, "reports"), { recursive: true, force: true });
      mkdirSync(path.join(hadesHome, "reports"), { recursive: true });
      writeFileSync(legacyPath, JSON.stringify({ repo: r.dir, baseSha: "0".repeat(40), status: "ok" }));
      await activity.flush();

      const beforeRepo = repoFingerprint(r.dir);
      const beforeHome = homeFingerprint(hadesHome);

      const { port, cookie, close: closeServer } = await startTestServer(activity, hadesHome);
      try {
        const base = `http://127.0.0.1:${port}`;
        const headers = { Cookie: cookie };
        for (const page of ["live.html", "judgment.html", "underworld.html", "archive.html", "cerberus.html", "phantom.html", "home.html", "app.js", "data.js"]) {
          const res = await httpGet(`${base}/${page}`, headers);
          expect(res.status).toBe(200);
        }
        const reposRes = await httpGet(`${base}/api/repos`, headers);
        expect(reposRes.status).toBe(200);
        const id = (JSON.parse(reposRes.body) as { repos: { id: string }[] }).repos[0]!.id;
        for (const endpoint of [`/api/repos/${id}/judgment`, `/api/repos/${id}/underworld`, `/api/repos/${id}/archive`, "/api/cerberus", "/api/session", "/api/live"]) {
          const res = await httpGet(`${base}${endpoint}`, headers);
          expect(res.status).toBe(200);
        }
      } finally {
        await closeServer();
      }
      await activity.flush();

      expect(repoFingerprint(r.dir)).toBe(beforeRepo);
      expect(homeFingerprint(hadesHome)).toBe(beforeHome);
      expect((JSON.parse(readFileSync(legacyPath, "utf8")) as { repo: string }).repo).toBe(r.dir);
    } finally {
      await close();
    }
  });
});
