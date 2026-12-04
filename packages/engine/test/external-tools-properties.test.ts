import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import { installTool } from "../src/external-tools/install.js";
import type { ToolManifest } from "../src/external-tools/manifest.js";
import { abortExternalToolDownloads, resetExternalToolsForTests } from "../src/external-tools/manager.js";
import { makeTarGz, makeZip } from "./helpers/archives.js";

const tmpRoots: string[] = [];

function tempRoot(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "hades-extprops-"));
  tmpRoots.push(d);
  return d;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function listAll(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string): Promise<void> {
    let names: string[];
    try {
      names = await readdir(current);
    } catch {
      return;
    }
    for (const name of names) {
      const full = path.join(current, name);
      if ((await stat(full)).isDirectory()) await walk(full);
      else out.push(path.relative(dir, full).split(path.sep).join("/"));
    }
  }
  await walk(dir);
  return out.sort();
}

const nameArb = fc.constantFrom(
  "prog",
  "keep.dat",
  "LICENSE",
  "readme.txt",
  "docs/notes.txt",
  "../evil.txt",
  "/abs.txt",
  "sub/../evil.txt",
  "a:b.txt",
  "..\\evil.txt",
  "",
);

const entryArb = fc.record({
  name: nameArb,
  data: fc.uint8Array({ minLength: 0, maxLength: 512 }).map((a) => Buffer.from(a)),
  method: fc.constantFrom(0, 8) as fc.Arbitrary<0 | 8>,
});

describe("external tools property 9", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("global fetch must not be called"));
    resetExternalToolsForTests();
  });
  afterEach(async () => {
    await abortExternalToolDownloads();
    for (const d of tmpRoots.splice(0)) rmSync(d, { recursive: true, force: true });
    resetExternalToolsForTests();
    vi.restoreAllMocks();
  });

  it("hostile archives are refused or install only the listed files; nothing outside the tool folder changes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("zip", "tar.gz") as fc.Arbitrary<"zip" | "tar.gz">,
        fc.array(entryArb, { minLength: 1, maxLength: 6 }),
        async (kind, entries) => {
          const root = tempRoot();
          const toolsDir = path.join(root, "external-tools");
          const sentinel = path.join(root, "sentinel.txt");
          writeFileSync(sentinel, "sentinel");
          const before = await listAll(root);

          const archive = kind === "zip" ? makeZip(entries) : makeTarGz(entries);
          const manifest = {
            tool: "gitleaks",
            version: "8.30.1",
            repo: "gitleaks/gitleaks",
            tag: "v8.30.1",
            assets: {
              "win32-x64": {
                file: "gitleaks_test.zip",
                size: archive.length,
                sha256: sha256(archive),
                kind,
                program: "prog",
                keep: ["keep.dat"],
              },
            },
            licenceFiles: ["LICENSE"],
          } as unknown as ToolManifest;
          const fakeFetch = (async () =>
            new Response(archive as BodyInit, { status: 200, headers: { "content-length": String(archive.length) } })) as typeof fetch;
          // The property runs on any platform; the manifest key only matters
          // to installTool, which is given the platform with a matching asset.
          const { platformKey } = await import("../src/external-tools/platform.js");
          const platform = platformKey() ?? "win32-x64";
          (manifest.assets as Record<string, unknown>)[platform] = (manifest.assets as Record<string, unknown>)["win32-x64"];

          let outcome: Awaited<ReturnType<typeof installTool>>;
          try {
            outcome = await installTool(manifest, platform as "win32-x64", { toolsDir, fetch: fakeFetch });
          } catch {
            outcome = { ok: false, reason: "downloadFailed", message: "threw" };
          }

          // Nothing outside <external-tools>/gitleaks/ is created or changed.
          const after = await listAll(root);
          expect(after).toContain("sentinel.txt");
          expect(await readFile(sentinel, "utf8")).toBe("sentinel");
          for (const file of after) {
            if (before.includes(file)) continue;
            expect(file.startsWith("external-tools/gitleaks/")).toBe(true);
          }
          // No leftover staging folders or .part files.
          for (const file of after) {
            expect(path.basename(file).startsWith(".staging-")).toBe(false);
            expect(file.endsWith(".part")).toBe(false);
          }

          const versionDir = path.join(toolsDir, "gitleaks", "8.30.1");
          if (!outcome.ok) {
            // A refused archive leaves no version folder.
            await expect(stat(versionDir).then(() => true, () => false)).resolves.toBe(false);
            return;
          }
          const names = (await readdir(versionDir)).sort();
          for (const name of names) {
            expect(["prog", "keep.dat", "LICENSE", ".hades-tool.json"]).toContain(name);
          }
          const progEntry = entries.find((e) => e.name === "prog");
          if (progEntry !== undefined) {
            expect(await readFile(path.join(versionDir, "prog"))).toEqual(progEntry.data);
          }
        },
      ),
      { numRuns: 100 },
    );
  }, 300_000);
});
