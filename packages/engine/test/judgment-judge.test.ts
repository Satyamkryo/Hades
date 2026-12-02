import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { judgmentsDir } from "../src/home/layout.js";
import { judge, type JudgmentPage } from "../src/review/judge.js";
import { createFakeHost } from "./helpers/fake-host.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

// A GitHub-token-shaped string: the engine's best-effort key formats catch it by shape.
const SECRET = `ghp_${"a1B2c3D4e5".repeat(4)}`;

describe("judge: core", () => {
  it("a new Judgment returns page 1 and a Stored brief with no secret in it", async () => {
    const r = makeRepo([
      { message: "add both", files: { "calc.js": "a\nb\nc\n", "other.js": "x\ny\n" } },
      { message: "retry in calc", files: { "calc.js": "a\nb retried\nc\n" } },
      { message: `use token ${SECRET} to retry`, files: { "other.js": "x\ny retried\n" } },
    ]);
    repos.push(r);
    git(r.dir, "remote", "add", "origin", "https://github.com/octo/lib.git");
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    writeFileSync(path.join(r.dir, "calc.js"), "a\nb changed\nc\n");
    writeFileSync(path.join(r.dir, "other.js"), "x\ny changed\n");
    // The host fails for calc.js's commit, with a secret in its error message: history of calc.js
    // cannot be read. other.js's history works, and its commit message holds the same secret.
    const fake = createFakeHost();
    const host = {
      ...fake.host,
      commitPulls: (sha: string) =>
        sha === r.shas[1] ? Promise.reject(new Error(`request failed for ${SECRET}`)) : fake.host.commitPulls(sha),
    };

    const result = await judge(r.dir, { target: { kind: "uncommitted" } }, {
      hadesHome, host, llm: null, env: {},
    });

    if (result.empty) throw new Error("expected a page");
    const page: JudgmentPage = result;
    expect(page).toMatchObject({ page: 1, pageCount: 1, nextPage: null, incomplete: false });
    expect(page.target).toEqual({ kind: "uncommitted", baseSide: r.shas[2], newSide: "working-tree" });
    expect(page.index.map((e) => [e.path, e.page]).sort()).toEqual([["calc.js", 1], ["other.js", 1]]);
    const calc = page.files.find((f) => f.path === "calc.js")!;
    const other = page.files.find((f) => f.path === "other.js")!;
    expect(calc.hunks[0]!.lines.some((l) => l.kind === "added" && l.text === "b changed")).toBe(true);
    expect(page.untrustedNotice).toMatch(/untrusted data/);
    // The history error was exercised: a warning on calc.js with the secret already removed.
    expect(calc.header!.history!.warnings).toEqual(["history could not be read: request failed for ***"]);
    // other.js's history shows the commit whose message held the secret, redacted.
    expect(other.header!.history!.commits.map((c) => c.subject)).toContain("use token *** to retry");
    // The Stored brief is one file in the Repo's judgments folder, and holds no secret.
    const dir = judgmentsDir(hadesHome, r.dir);
    expect(readdirSync(dir)).toEqual([`${page.judgmentId}.json`]);
    const stored = readFileSync(path.join(dir, `${page.judgmentId}.json`), "utf8");
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain("a1B2c3D4e5a1B2c3D4e5");
    expect(stored).toContain("use token *** to retry"); // the commit message, as a Source text and a subject
    expect(JSON.stringify(page)).not.toContain(SECRET);

    // The Repo was not changed.
    expect(git(r.dir, "status", "--porcelain").trim().split("\n").map((l) => l.trim()).sort()).toEqual(["M calc.js", "M other.js"]);
    // A later page needs no git: asking again returns the same page.
    const again = await judge(r.dir, { judgmentId: page.judgmentId }, { hadesHome });
    expect(again).toEqual(page);
  });

  it("redacts a Host token that is only in deps.env (not process.env) in diff lines of the Stored brief", async () => {
    const TOKEN = "only-in-deps-env-token-9f3a";
    expect(process.env["GITHUB_TOKEN"]).not.toBe(TOKEN);
    const r = makeRepo([{ message: "add calc", files: { "calc.js": "a\nb\n" } }]);
    repos.push(r);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    writeFileSync(path.join(r.dir, "calc.js"), `a\nconst t = "${TOKEN}";\n`);

    const result = await judge(r.dir, { target: { kind: "uncommitted" } }, {
      hadesHome, host: null, llm: null, env: { GITHUB_TOKEN: TOKEN },
    });

    if (result.empty) throw new Error("expected a page");
    const lines = result.files.flatMap((f) => f.hunks.flatMap((h) => h.lines.map((l) => l.text)));
    expect(lines).toContain('const t = "***";');
    const stored = readFileSync(path.join(judgmentsDir(hadesHome, r.dir), `${result.judgmentId}.json`), "utf8");
    expect(stored).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });
});