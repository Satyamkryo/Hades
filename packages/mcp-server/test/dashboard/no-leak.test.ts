import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ResolvedScanner, ScannerExec, ScannerName } from "@hades/engine";
import { writeFile } from "node:fs/promises";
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
    if (binary.includes("gitleaks")) {
      const reportIdx = args.indexOf("--report-path");
      const reportPath = reportIdx >= 0 ? args[reportIdx + 1]! : undefined;
      if (reportPath) await writeFile(reportPath, "[]", "utf8");
      return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: "", stderrTail: "", durationMs: 5 };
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

function replayStream(port: number, cookie: string, frames: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    let seen = 0;
    const req = get(
      `http://127.0.0.1:${port}/events`,
      { headers: { Cookie: cookie, "Last-Event-ID": "0" } },
      (res) => {
        res.on("data", (c: Buffer) => {
          text += c.toString("utf8");
          seen = text.split("\n\n").length - 1;
          if (seen >= frames) {
            res.destroy();
            resolve(text);
          }
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    setTimeout(() => reject(new Error(`only ${seen}/${frames} frames arrived`)), 15_000);
  });
}

const PKG = '{"name":"x","scripts":{"test":"node check.mjs"}}\n';
const CHECK_PASS = `process.exit(0);\n`;

describe("dashboard redaction", () => {
  it("planted secrets and Content markers stay out of the Activity log and the served responses", async () => {
    // A fake token built from parts at run time, never written as one literal.
    const fakeToken = ["gh", "p_", "hades", "-test-"].join("") + "0123456789abcdef";
    const fileMarker = "HADES_LEAK_FILE_MARKER_7f3a";
    const diffMarker = "HADES_LEAK_DIFF_MARKER_9b2e";
    const bodyMarker = "HADES_LEAK_BODY_MARKER_4c1d";
    const omenMarker = "HADES_LEAK_OMEN_MARKER_6a8f";
    process.env.GITHUB_TOKEN = fakeToken;
    const env = { GITHUB_TOKEN: fakeToken };
    const r = makeRepo([
      { message: "init", files: { "package.json": PKG, "check.mjs": CHECK_PASS, "src/app.js": `const token = "${fileMarker}";\n` } },
      { message: `fix crash when b is null\n\n${bodyMarker}`, files: { "src/app.js": "const ok = 1;\n" } },
    ]);
    repos.push(r);
    writeFileSync(path.join(r.dir, "src", "app.js"), `const ok = 2; // ${diffMarker}\n`);
    const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const activity = await ActivityLog.create({ hadesHome, env });
    const { client, close } = await connect({ hadesHome, host: null, llm: null, env, activity, ward: { exec: fakeExec(), resolve: fakeResolve() } });
    try {
      const judged = await client.callTool({ name: "judge", arguments: { repo: r.dir, target: { kind: "uncommitted" } } });
      expect(judged.isError).toBeFalsy();
      const { judgmentId } = judged.structuredContent as { judgmentId: string };
      const submitted = await client.callTool({
        name: "submit_omens",
        arguments: {
          judgmentId,
          omens: [{ file: "src/app.js", lines: [1, 1], severity: "warning", title: "Check", explanation: omenMarker, quote: `const ok = 2; // ${diffMarker}` }],
        },
      });
      expect(submitted.isError).toBeFalsy();
      const warded = await client.callTool({ name: "ward", arguments: { repo: r.dir } });
      expect(warded.isError).toBeFalsy();
      const resurrected = await client.callTool({ name: "resurrect", arguments: { repo: r.dir, limit: 1 } });
      expect(resurrected.isError).toBeFalsy();
      await activity.flush();

      const logText = readdirSync(path.join(hadesHome, "activity"))
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => readFileSync(path.join(hadesHome, "activity", f), "utf8"))
        .join("\n");
      expect(logText.length).toBeGreaterThan(0);
      for (const secret of [fakeToken, fileMarker, diffMarker, bodyMarker, omenMarker]) {
        expect(logText).not.toContain(secret);
      }

      const { port, cookie, close: closeServer } = await startTestServer(activity, hadesHome);
      try {
        const base = `http://127.0.0.1:${port}`;
        const headers = { Cookie: cookie };
        const bodies: string[] = [];
        for (const page of ["live.html", "judgment.html", "underworld.html", "archive.html", "cerberus.html", "phantom.html", "home.html", "app.js", "data.js"]) {
          const res = await httpGet(`${base}/${page}`, headers);
          expect(res.status).toBe(200);
          bodies.push(res.body);
        }
        const reposRes = await httpGet(`${base}/api/repos`, headers);
        bodies.push(reposRes.body);
        const id = (JSON.parse(reposRes.body) as { repos: { id: string }[] }).repos[0]!.id;
        for (const endpoint of [`/api/repos/${id}/judgment`, `/api/repos/${id}/underworld`, `/api/repos/${id}/archive`, "/api/cerberus", "/api/session", "/api/live"]) {
          const res = await httpGet(`${base}${endpoint}`, headers);
          expect(res.status).toBe(200);
          bodies.push(res.body);
        }
        const eventCount = activity.eventsAfter(-1).length;
        bodies.push(await replayStream(port, cookie, eventCount));
        const served = bodies.join("\n");
        for (const secret of [fakeToken, fileMarker, diffMarker, bodyMarker]) {
          expect(served).not.toContain(secret);
        }
      } finally {
        await closeServer();
      }
    } finally {
      delete process.env.GITHUB_TOKEN;
      await close();
    }
  });
});
