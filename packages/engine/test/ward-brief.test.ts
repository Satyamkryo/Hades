import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readBrief, saveBrief, type StoredWardSection } from "../src/review/brief-store.js";
import { storeWard } from "../src/ward/brief-ward.js";
import { briefFile, makeBrief } from "./helpers/judgment-brief.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

describe("ward brief store", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("adds a ward section to a v1 Stored brief, reading back as v2 with pages unchanged", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "1\n" } }]);
    repos.push(repo);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const brief = makeBrief(repo.dir, [briefFile({ path: "src/a.ts" })]);
    brief.layout = [[{ kind: "index", from: 0, to: 1 }]];
    await saveBrief(hadesHome, brief);

    const section: StoredWardSection = {
      wardedAt: new Date().toISOString(),
      osvMode: "online",
      scanners: [],
      counts: { filesScanned: 0, bytesScanned: 0, secretFilesInPlace: 0, skipped: {} },
      configFilesIgnored: { paths: [], more: 0 },
      findings: [],
      layout: [],
      warnings: [],
      incomplete: false,
      pending: [],
      layoutVersion: 1,
    };
    const stored = await storeWard(hadesHome, brief, section);
    expect(stored.alreadyStored).toBe(false);

    const reread = await readBrief(hadesHome, repo.dir, brief.judgmentId);
    expect(reread.status).toBe("found");
    if (reread.status !== "found") return;
    expect(reread.brief.schemaVersion).toBe(2);
    expect(reread.brief.ward).toBeDefined();
    expect(reread.brief.layout).toEqual(brief.layout);
    expect(reread.brief.files.map((f) => f.path)).toEqual(brief.files.map((f) => f.path));
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
