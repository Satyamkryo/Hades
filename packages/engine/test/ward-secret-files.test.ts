import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildWholeRepoPlan } from "../src/ward/plan.js";
import { checkSecretFiles } from "../src/ward/secret-files.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

describe("secret files in place", () => {
  const repos: TestRepo[] = [];

  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });

  afterEach(() => {
    for (const r of repos.splice(0)) r.cleanup();
    vi.restoreAllMocks();
  });

  it("a tracked .env unchanged since HEAD is eligible, and Hades never reads its content", async () => {
    const secretName = ["SE", "CRET"].join("") + "=abc123";
    const r = makeRepo([{ message: "init", files: { ".env": `${secretName}\n`, "src/app.js": "x\n" } }]);
    repos.push(r);

    const plan = await buildWholeRepoPlan(r.dir, r.shas[0]);
    expect(plan.secretFiles.map((s) => s.path)).toContain(".env");
    expect(plan.entries.some((e) => e.path === ".env")).toBe(false);
    // No content Hades holds contains the secret value.
    expect(JSON.stringify(plan)).not.toContain("abc123");

    const check = await checkSecretFiles(r.dir, plan.secretFiles, { uncommitted: false });
    expect(check.eligible.map((e) => e.path)).toContain(".env");
    expect(check.skipped["secretFileNotInPlace"] ?? 0).toBe(0);

    // The checker implementation never opens a file: only lstat/realpath plus git.
    const source = readFileSync(
      path.resolve(import.meta.dirname, "..", "src", "ward", "secret-files.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/\breadFile\b/);
    expect(source).not.toMatch(/\bopen\s*\(/);
    expect(source).not.toMatch(/readFileSync|createReadStream/);

    // A changed working tree no longer matches the blob and is skipped.
    writeFileSync(path.join(r.dir, ".env"), `${secretName}-changed\n`);
    const changed = await checkSecretFiles(r.dir, plan.secretFiles, { uncommitted: false });
    expect(changed.eligible).toEqual([]);
    expect(changed.skipped["secretFileNotInPlace"]).toBe(1);

    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
