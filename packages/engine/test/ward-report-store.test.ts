import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findNewestWarding, readWarding, saveWarding } from "../src/ward/report-store.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

describe("warding report store", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("saves a report, finds it as newest and reads it back by wardId", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "1\n" } }]);
    repos.push(repo);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const saved = await saveWarding(hadesHome, repo.dir, {
      head: repo.shas[0] ?? null,
      createdAt: new Date().toISOString(),
      osvMode: "online",
      scanners: [],
      counts: { filesScanned: 1, bytesScanned: 2, secretFilesInPlace: 0, skipped: {} },
      configFilesIgnored: { paths: [], more: 0 },
      findings: [],
      layout: [],
      warnings: [],
      incomplete: false,
      pending: [],
      layoutVersion: 1,
    });
    expect(saved.wardId).toMatch(/^w-[0-9a-f]{12}-[0-9a-f]{16}$/);

    const newest = await findNewestWarding(hadesHome, repo.dir);
    expect(newest.found?.report.wardId).toBe(saved.wardId);

    const reread = await readWarding(hadesHome, repo.dir, saved.wardId);
    expect(reread.status).toBe("found");
    if (reread.status !== "found") return;
    expect(reread.report.wardId).toBe(saved.wardId);
    expect(reread.report.repo).toBe(repo.dir);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
