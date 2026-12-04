import { mkdtempSync, rmSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { archivePreview, archiveRemove, archiveWrite } from "../src/archive/archive.js";
import { readArchiveRecord, sha256Hex } from "../src/archive/files.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

interface ListedFile {
  rel: string;
  size: number;
  hash: string;
}

async function listRepoFiles(root: string): Promise<ListedFile[]> {
  const out: ListedFile[] = [];
  async function walk(dir: string): Promise<void> {
    for (const name of await readdir(dir)) {
      const abs = path.join(dir, name);
      const st = await stat(abs);
      if (st.isDirectory()) {
        await walk(abs);
      } else if (st.isFile()) {
        const buf = await readFile(abs);
        out.push({ rel: path.relative(root, abs).split(path.sep).join("/"), size: st.size, hash: sha256Hex(buf) });
      }
    }
  }
  await walk(root);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

describe("archiveRemove", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("write then remove leaves the fixture repo's listing equal to the one before the write", async () => {
    const r = makeRepo([
      { message: "add app", files: { "src/app.js": "const a = 1;\n" } },
      { message: "fix crash when a is null", files: { "src/app.js": "const a = 2;\n" } },
    ]);
    repos.push(r);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);

    const before = await listRepoFiles(r.dir);
    expect(before.some((f) => f.rel.startsWith(".kiro/"))).toBe(false);

    const preview = await archivePreview(r.dir, { hadesHome });
    expect(preview.empty).toBe(false);
    if (preview.empty) return;
    await archiveWrite(r.dir, preview.previewId, true, { hadesHome });
    const between = await listRepoFiles(r.dir);
    expect(between.some((f) => f.rel === ".kiro/steering/hades-archive.md")).toBe(true);

    const removed = await archiveRemove(r.dir, true, { hadesHome });
    expect(removed.removed).toEqual([".kiro/steering/hades-archive.md"]);

    const after = await listRepoFiles(r.dir);
    expect(after).toEqual(before);
    expect(await readArchiveRecord(hadesHome, r.dir)).toBeNull();
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
