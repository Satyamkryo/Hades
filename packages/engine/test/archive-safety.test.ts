import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  archivePreview,
  archiveRemove,
  archiveWrite,
  type StoredArchiveContent,
} from "../src/archive/archive.js";
import { archiveAbsPath, sha256Hex } from "../src/archive/files.js";
import { loadPreview } from "../src/confirm/preview-store.js";
import { runGit } from "../src/git/exec.js";
import { judge } from "../src/review/judge.js";
import { submitOmens } from "../src/review/submit.js";
import { saveWarding } from "../src/ward/report-store.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

interface FixtureSecrets {
  commitSubject?: string;
  omenText?: string;
  findingMessage?: string;
}

async function makeFixture(secrets: FixtureSecrets = {}): Promise<{ r: TestRepo; hadesHome: string }> {
  const r = makeRepo([
    { message: "add app", files: { "src/app.js": "const a = 1;\n" } },
    { message: "fix crash when a is null", files: { "src/app.js": "const a = 2;\n" } },
  ]);
  repos.push(r);
  const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
  homes.push(hadesHome);
  if (secrets.commitSubject !== undefined) {
    git(r.dir, "commit", "--allow-empty", "-q", "-m", secrets.commitSubject);
  }
  if (secrets.omenText !== undefined) {
    writeFileSync(path.join(r.dir, "src", "app.js"), "const a = 3;\n");
    const page = await judge(r.dir, { target: { kind: "uncommitted" } }, { hadesHome, host: null, llm: null, env: {} });
    if (page.empty) throw new Error("expected a page");
    await submitOmens(
      page.judgmentId,
      [
        {
          file: "src/app.js",
          lines: [1, 1],
          severity: "warning",
          title: `Check ${secrets.omenText}`,
          explanation: `Why ${secrets.omenText}.`,
        },
      ],
      "Walkthrough.",
      { hadesHome, env: {} },
    );
  }
  if (secrets.findingMessage !== undefined) {
    const head = (await runGit(r.dir, ["rev-parse", "HEAD"])).stdout.trim();
    await saveWarding(
      hadesHome,
      r.dir,
      {
        head,
        createdAt: new Date().toISOString(),
        osvMode: "online",
        scanners: [{ scanner: "opengrep", status: "ran", durationMs: 5, findings: 1 }],
        counts: { filesScanned: 1, bytesScanned: 2, secretFilesInPlace: 0, skipped: {} },
        configFilesIgnored: { paths: [], more: 0 },
        findings: [
          {
            id: "f1",
            scanner: "opengrep",
            ruleId: "hades.js.eval-input",
            severity: "ERROR",
            file: "src/app.js",
            lines: [1, 1],
            message: secrets.findingMessage,
          },
        ],
        layout: [],
        warnings: [],
        incomplete: false,
        pending: [],
        layoutVersion: 1,
      },
      Date.now(),
    );
  }
  return { r, hadesHome };
}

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

async function gitStatus(root: string): Promise<string> {
  return (await runGit(root, ["status", "--porcelain=v2"])).stdout;
}

async function gitHead(root: string): Promise<string> {
  return (await runGit(root, ["rev-parse", "HEAD"])).stdout.trim();
}

describe("archive safety", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes nothing without confirm, with an unknown previewId, or after the data changed", async () => {
    const { r, hadesHome } = await makeFixture();
    const unknownId = `p-${"0".repeat(32)}`;
    await expect(archiveWrite(r.dir, unknownId, false, { hadesHome })).rejects.toThrow();
    await expect(archiveWrite(r.dir, unknownId, true, { hadesHome })).rejects.toThrow();

    const preview = await archivePreview(r.dir, { hadesHome });
    expect(preview.empty).toBe(false);
    if (preview.empty) return;
    git(r.dir, "commit", "--allow-empty", "-q", "-m", "drift");
    await expect(archiveWrite(r.dir, preview.previewId, true, { hadesHome })).rejects.toThrow();
    expect(existsSync(path.join(r.dir, ".kiro"))).toBe(false);

    await expect(archiveRemove(r.dir, false, { hadesHome })).rejects.toThrow();
    // A confirmed remove with nothing to remove throws nothing and removes nothing.
    await expect(archiveRemove(r.dir, true, { hadesHome })).resolves.toEqual({ removed: [], warnings: [] });
    expect(existsSync(path.join(r.dir, ".kiro"))).toBe(false);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("writes exactly the Stored preview's content byte for byte", async () => {
    const { r, hadesHome } = await makeFixture();
    const preview = await archivePreview(r.dir, { hadesHome });
    expect(preview.empty).toBe(false);
    if (preview.empty) return;
    await archiveWrite(r.dir, preview.previewId, true, { hadesHome });

    const loaded = await loadPreview(hadesHome, r.dir, preview.previewId);
    expect(loaded.status).toBe("found");
    if (loaded.status !== "found") return;
    const stored = loaded.preview.content as StoredArchiveContent;
    for (const file of stored.files) {
      const disk = await readFile(archiveAbsPath(r.dir, file.path));
      expect(disk.toString("utf8")).toBe(file.content);
      expect(preview.files.find((f) => f.path === file.path)?.content).toBe(file.content);
    }
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("write then remove changes only the Archive files and Hades-created folders", async () => {
    const { r, hadesHome } = await makeFixture();
    const before = { listing: await listRepoFiles(r.dir), status: await gitStatus(r.dir), head: await gitHead(r.dir) };

    const preview = await archivePreview(r.dir, { hadesHome });
    expect(preview.empty).toBe(false);
    if (preview.empty) return;
    await archiveWrite(r.dir, preview.previewId, true, { hadesHome });
    const between = { listing: await listRepoFiles(r.dir), status: await gitStatus(r.dir), head: await gitHead(r.dir) };
    await archiveRemove(r.dir, true, { hadesHome });
    const after = { listing: await listRepoFiles(r.dir), status: await gitStatus(r.dir), head: await gitHead(r.dir) };

    // After the remove, the Repo is exactly as it was before the write.
    expect(after.listing).toEqual(before.listing);
    expect(after.status).toBe(before.status);
    expect(after.head).toBe(before.head);

    // Nothing under .git changed at any point.
    const gitOnly = (listing: ListedFile[]): ListedFile[] => listing.filter((f) => f.rel === ".git" || f.rel.startsWith(".git/"));
    expect(gitOnly(between.listing)).toEqual(gitOnly(before.listing));
    expect(gitOnly(after.listing)).toEqual(gitOnly(before.listing));

    // Between the write and the remove, only the Archive files differ.
    const beforeByRel = new Map(before.listing.map((f) => [f.rel, f]));
    const betweenByRel = new Map(between.listing.map((f) => [f.rel, f]));
    for (const rel of new Set([...beforeByRel.keys(), ...betweenByRel.keys()])) {
      const a = beforeByRel.get(rel);
      const b = betweenByRel.get(rel);
      if (JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)) {
        expect(rel.startsWith(".kiro/")).toBe(true);
      }
    }
    const stripKiro = (status: string): string =>
      status
        .split("\n")
        .filter((line) => !line.includes(".kiro"))
        .join("\n");
    expect(stripKiro(between.status)).toBe(before.status);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("keeps a planted secret out of Archive files, Stored previews and results", async () => {
    // All planted values are built at run time from parts, never stored as one literal.
    const alpha = ["planted", "alpha", "7f3a9c"].join("-") + "x1";
    const beta = ["planted", "beta", "4bd1e8"].join("-") + "y2";
    const gamma = ["planted", "gamma", "9e2f5a"].join("-") + "z3";
    const { r, hadesHome } = await makeFixture({
      commitSubject: `fix ${alpha} handling`,
      omenText: beta,
      findingMessage: gamma,
    });

    const preview = await archivePreview(r.dir, { hadesHome });
    expect(preview.empty).toBe(false);
    if (preview.empty) return;
    const resultText = JSON.stringify(preview);
    await archiveWrite(r.dir, preview.previewId, true, { hadesHome });

    const loaded = await loadPreview(hadesHome, r.dir, preview.previewId);
    expect(loaded.status).toBe("found");
    if (loaded.status !== "found") return;
    const storedText = JSON.stringify(loaded.preview);
    const diskText = (await readFile(archiveAbsPath(r.dir, ".kiro/steering/hades-archive.md"))).toString("utf8");

    for (const secret of [alpha, beta, gamma]) {
      expect(resultText).not.toContain(secret);
      expect(storedText).not.toContain(secret);
      expect(diskText).not.toContain(secret);
    }
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
