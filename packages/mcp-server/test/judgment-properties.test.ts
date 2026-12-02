import fc from "fast-check";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parsePropertyRuns, parsePropertyTimeoutMs } from "../../engine/test/helpers/property-runs.js";
import { git, makeRepo, type TestRepo } from "../../engine/test/helpers/repo.js";
import { connect } from "./helpers/client.js";
import { setupCleanEnv } from "./helpers/env.js";

setupCleanEnv();

// Judgment tools through the in-memory client (requirement 17.2). 5 runs by default, 20 with
// HADES_PROPERTY_RUNS=20.
const RUNS = { numRuns: parsePropertyRuns(process.env["HADES_PROPERTY_RUNS"]) };
const TIMEOUT = parsePropertyTimeoutMs(process.env["HADES_PROPERTY_TIMEOUT_MS"]);

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

interface Plan {
  marker: string;
  tracked: boolean;
  staged: boolean;
  untracked: boolean;
  renamed: boolean;
}

const secret = (marker: string): string => `API_KEY=${marker}\nOTHER=value-${marker}\n`;
const commitAll = (dir: string, message: string): void => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
};

function buildRepo(plan: Plan): TestRepo {
  const r = makeRepo([{ message: "init", files: { "app.txt": "a\nb\nc\n" } }]);
  repos.push(r);
  writeFileSync(path.join(r.dir, "app.txt"), "a\nb\nc\nd\n");
  if (plan.tracked) writeFileSync(path.join(r.dir, ".env"), secret(plan.marker));
  if (plan.renamed) writeFileSync(path.join(r.dir, ".env.old"), secret(`${plan.marker}-renamed`));
  commitAll(r.dir, "add config and fix crash");
  // Working changes: an edited tracked Secret file, a staged new one, a staged rename, an untracked one.
  if (plan.tracked) writeFileSync(path.join(r.dir, ".env"), `${secret(plan.marker)}WORKING=${plan.marker}\n`);
  if (plan.staged) {
    writeFileSync(path.join(r.dir, "prod.pem"), `-----BEGIN KEY-----\n${plan.marker}\n-----END KEY-----\n`);
    git(r.dir, "add", "prod.pem");
  }
  if (plan.renamed) git(r.dir, "mv", ".env.old", ".env.new");
  if (plan.untracked) writeFileSync(path.join(r.dir, "credentials.json"), `{"token":"${plan.marker}"}\n`);
  writeFileSync(path.join(r.dir, "app.txt"), "a\nb\nc\nd\nworking edit\n");
  return r;
}

describe("Judgment tools and Secret files", () => {
  it("never show a Secret-file marker in a judge, submit_omens or judgment_report result or progress message", async () => {
    const plan = fc.record({
      marker: fc.integer({ min: 100_000, max: 999_999_999 }).map((n) => `SECRETMARKER${n}XQ`),
      tracked: fc.boolean(),
      staged: fc.boolean(),
      untracked: fc.boolean(),
      renamed: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(plan, async (p) => {
        const r = buildRepo(p);
        const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
        homes.push(hadesHome);
        const { client, close } = await connect({ hadesHome, host: null, llm: null, env: {} });
        const seen: unknown[] = [];
        const progress: string[] = [];
        const call = async (name: string, args: Record<string, unknown>) => {
          const result = await client.callTool({ name, arguments: args }, undefined, {
            onprogress: (x: { message?: unknown }) => {
              if (typeof x.message === "string") progress.push(x.message);
            },
          });
          seen.push(result);
          return result;
        };
        try {
          const ids: string[] = [];
          for (const target of [{ kind: "uncommitted" }, { kind: "staged" }, { kind: "commit", rev: "HEAD" }]) {
            const result = await call("judge", { repo: r.dir, target });
            const data = result.structuredContent as { empty?: boolean; judgmentId?: string };
            if (data.judgmentId !== undefined) ids.push(data.judgmentId);
          }
          // A files filter that names every Secret file.
          await call("judge", {
            repo: r.dir,
            target: { kind: "uncommitted" },
            files: [".env", "prod.pem", "credentials.json", ".env.new"],
          });
          for (const judgmentId of ids) {
            await call("judge", { repo: r.dir, judgmentId });
            // An Omen on a Secret file is rejected; one on a regular file is accepted or rejected on its merits.
            const submitted = await call("submit_omens", {
              judgmentId,
              omens: [
                { file: ".env", lines: [1, 1], severity: "warning", title: "Secret", explanation: "Why." },
                { file: "app.txt", lines: [4, 4], severity: "nitpick", title: "Check d", explanation: "Why." },
              ],
              summary: "Walkthrough.",
            });
            const data = submitted.structuredContent as { rejected: { index: number; code: string }[] };
            expect(data.rejected).toContainEqual(expect.objectContaining({ index: 0, code: "secret-file" }));
          }
          await call("judgment_report", { repo: r.dir });
        } finally {
          await close();
        }
        expect(progress.length).toBeGreaterThan(0);
        expect(JSON.stringify(seen)).not.toContain(p.marker);
        for (const message of progress) expect(message).not.toContain(p.marker);
      }),
      RUNS,
    );
  }, TIMEOUT);
});
