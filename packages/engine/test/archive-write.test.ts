import { mkdtempSync, rmSync } from "node:fs";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { archivePreview, archiveWrite } from "../src/archive/archive.js";
import { archiveAbsPath, readArchiveRecord, sha256Hex } from "../src/archive/files.js";
import { buildPreview, savePreview } from "../src/confirm/preview-store.js";
import { repoFolder } from "../src/home/layout.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

describe("archivePreview and archiveWrite", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("previews then writes the Steering file with exactly the previewed content and records hashes and folders", async () => {
    const r = makeRepo([
      { message: "add app", files: { "src/app.js": "const a = 1;\n" } },
      { message: "fix crash when a is null", files: { "src/app.js": "const a = 2;\n" } },
    ]);
    repos.push(r);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);

    const preview = await archivePreview(r.dir, { hadesHome });
    expect(preview.empty).toBe(false);
    if (preview.empty) return;
    expect(preview.files.map((f) => f.path)).toEqual([".kiro/steering/hades-archive.md"]);
    expect(preview.files[0]!.action).toBe("create");

    const written = await archiveWrite(r.dir, preview.previewId, true, { hadesHome });
    expect(written.written).toEqual([".kiro/steering/hades-archive.md"]);

    const disk = await readFile(archiveAbsPath(r.dir, ".kiro/steering/hades-archive.md"));
    expect(disk.toString("utf8")).toBe(preview.files[0]!.content);

    const record = await readArchiveRecord(hadesHome, r.dir);
    expect(record?.files["steering"]).toEqual({ hash: sha256Hex(disk) });
    expect(record?.createdDirs).toContain(".kiro");
    expect(record?.createdDirs).toContain(".kiro/steering");
    const recordFile = path.join(repoFolder(hadesHome, r.dir), "archive.json");
    expect(recordFile.startsWith(hadesHome)).toBe(true);

    // A second preview sees the written file as unchanged.
    const again = await archivePreview(r.dir, { hadesHome });
    expect(again.empty).toBe(false);
    if (again.empty) return;
    expect(again.files[0]!.action).toBe("unchanged");
    expect(again.files[0]!.editedSinceWrite).toBeUndefined();
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("refuses a stored preview that names a file Hades never writes, writing nothing", async () => {
    const r = makeRepo([
      { message: "add app", files: { "src/app.js": "const a = 1;\n" } },
      { message: "fix crash when a is null", files: { "src/app.js": "const a = 2;\n" } },
    ]);
    repos.push(r);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);

    const content = {
      repo: r.dir,
      head: r.shas[1] ?? null,
      builtAt: new Date().toISOString(),
      files: [{ path: "../evil.md", action: "create", content: "evil", diskHash: null }],
    };
    const stored = buildPreview(content, content.builtAt);
    await savePreview(hadesHome, r.dir, stored);

    await expect(archiveWrite(r.dir, stored.previewId, true, { hadesHome })).rejects.toThrow(
      /never writes/,
    );
    expect(existsSync(archiveAbsPath(r.dir, "../evil.md"))).toBe(false);
    expect(existsSync(archiveAbsPath(r.dir, ".kiro/steering/hades-archive.md"))).toBe(false);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
