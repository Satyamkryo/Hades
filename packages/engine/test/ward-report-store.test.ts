import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HadesAbortError } from "../src/errors.js";
import { wardingsDir } from "../src/home/layout.js";
import { findNewestWarding, readWarding, saveWarding } from "../src/ward/report-store.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

// Failure injection for `rename`: the first rename after the flag is set
// fails with a retryable error so `writeAtomic` enters its retry wait.
const renameHooks = vi.hoisted(() => ({ failNext: false as boolean }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    rename: async (oldPath: string, newPath: string) => {
      if (renameHooks.failNext) {
        renameHooks.failNext = false;
        const error = new Error("operation not permitted") as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      }
      return real.rename(oldPath, newPath);
    },
  };
});

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  renameHooks.failNext = false;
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

  it("a cancelled save publishes nothing, prunes nothing and leaves no temp file", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "1\n" } }]);
    repos.push(repo);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const report = {
      head: repo.shas[0] ?? null,
      createdAt: new Date().toISOString(),
      osvMode: "online" as const,
      scanners: [],
      counts: { filesScanned: 1, bytesScanned: 2, secretFilesInPlace: 0, skipped: {} },
      configFilesIgnored: { paths: [], more: 0 },
      findings: [],
      layout: [],
      warnings: [],
      incomplete: false,
      pending: [],
      layoutVersion: 1,
    };
    const controller = new AbortController();
    controller.abort();
    await expect(saveWarding(hadesHome, repo.dir, report, Date.now(), controller.signal)).rejects.toThrow(HadesAbortError);
    const newest = await findNewestWarding(hadesHome, repo.dir);
    expect(newest.found).toBeUndefined();
    const names = readdirSync(wardingsDir(hadesHome, repo.dir));
    expect(names.filter((n) => n.includes(".tmp-"))).toEqual([]);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();

    // Abort during the rename retry wait: the first rename fails with a
    // retryable error, the abort lands in the wait, and the save aborts
    // without publishing anything or leaving a temp file.
    renameHooks.failNext = true;
    const retryController = new AbortController();
    const saving = saveWarding(hadesHome, repo.dir, report, Date.now(), retryController.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    retryController.abort();
    await expect(saving).rejects.toThrow(HadesAbortError);
    const retryNames = readdirSync(wardingsDir(hadesHome, repo.dir));
    expect(retryNames.filter((n) => n.includes(".tmp-"))).toEqual([]);
    const afterAbort = await findNewestWarding(hadesHome, repo.dir);
    expect(afterAbort.found).toBeUndefined();
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
