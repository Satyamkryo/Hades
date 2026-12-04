import { mkdtempSync, rmSync } from "node:fs";
import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isPreviewId } from "../src/confirm/preview-id.js";
import { buildPreview, loadPreview, savePreview } from "../src/confirm/preview-store.js";
import { repoFolder } from "../src/home/layout.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("confirm preview store", () => {
  it("saves a preview, loads it by previewId, and a rebuild with the stored build time matches", async () => {
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    dirs.push(hadesHome);
    const repo = mkdtempSync(path.join(os.tmpdir(), "hades-repo-"));
    dirs.push(repo);

    const content = {
      repo,
      files: [{ path: "src/a.ts", action: "create", content: "hello" }],
      head: "abc123",
    };
    const built = buildPreview(content);
    expect(isPreviewId(built.previewId)).toBe(true);

    const { path: saved, warnings } = await savePreview(hadesHome, repo, built);
    expect(warnings).toEqual([]);
    expect(saved.endsWith(`${built.previewId}.json`)).toBe(true);

    const loaded = await loadPreview(hadesHome, repo, built.previewId);
    expect(loaded.status).toBe("found");
    if (loaded.status !== "found") throw new Error("expected the Stored preview to load");
    expect(loaded.preview.content).toEqual(content);

    // The same content rebuilt with the Stored preview's build time hashes the same.
    const reordered = { head: "abc123", repo, files: [{ content: "hello", action: "create", path: "src/a.ts" }] };
    expect(buildPreview(reordered, loaded.preview.builtAt).previewId).toBe(built.previewId);
  });

  it("a stored preview whose content was edited in place is refused", async () => {
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    dirs.push(hadesHome);
    const repo = mkdtempSync(path.join(os.tmpdir(), "hades-repo-"));
    dirs.push(repo);

    const built = buildPreview({ repo, secret: "original" });
    await savePreview(hadesHome, repo, built);

    // Tamper with the content but keep the filename and the previewId field.
    const file = path.join(repoFolder(hadesHome, repo), "previews", `${built.previewId}.json`);
    const raw = JSON.parse(readFileSync(file, "utf8")) as { content: { secret: string } };
    raw.content = { ...raw.content, secret: "tampered" };
    writeFileSync(file, JSON.stringify(raw));

    const loaded = await loadPreview(hadesHome, repo, built.previewId);
    expect(loaded.status).toBe("unknown");
  });
});
