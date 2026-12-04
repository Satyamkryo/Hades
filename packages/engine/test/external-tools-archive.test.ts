import { mkdtempSync, rmSync } from "node:fs";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unpack } from "../src/external-tools/archive.js";
import { makeTarGz, makeZip } from "./helpers/archives.js";

const dirs: string[] = [];

function tempDir(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "hades-archive-"));
  dirs.push(d);
  return d;
}

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string, prefix: string): Promise<void> {
    for (const name of await readdir(current)) {
      const full = path.join(current, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      if ((await stat(full)).isDirectory()) await walk(full, rel);
      else out.push(rel);
    }
  }
  await walk(dir, "");
  return out.sort();
}

describe("unpack", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("a zip and a tar.gz holding the program, a kept file and an unlisted file unpack to exactly the program and the kept file", async () => {
    for (const kind of ["zip", "tar.gz"] as const) {
      const dir = tempDir();
      const archive = path.join(dir, `tool.${kind}`);
      const program = Buffer.from(`${kind}-program-bytes`);
      const kept = Buffer.from(`${kind}-kept-bytes`);
      const bytes =
        kind === "zip"
          ? makeZip([
              { name: "tool", data: program, method: 8 },
              { name: "helper.dll", data: kept, method: 0 },
              { name: "readme.txt", data: Buffer.from("not needed") },
            ])
          : makeTarGz([
              { name: "tool", data: program },
              { name: "helper.dll", data: kept },
              { name: "readme.txt", data: Buffer.from("not needed") },
            ]);
      await writeFile(archive, bytes);
      const staging = path.join(dir, "staging");
      await unpack(archive, { kind, program: "tool", keep: ["helper.dll"], licenceFiles: [] }, staging);
      expect(await listFiles(staging)).toEqual(["helper.dll", "tool"]);
      expect(await readFile(path.join(staging, "tool"))).toEqual(program);
      expect(await readFile(path.join(staging, "helper.dll"))).toEqual(kept);
    }
  });

  it("a zip with a ../ entry is refused with nothing written outside the staging folder", async () => {
    const dir = tempDir();
    const archive = path.join(dir, "tool.zip");
    await writeFile(
      archive,
      makeZip([
        { name: "tool", data: Buffer.from("program") },
        { name: "../evil.txt", data: Buffer.from("evil") },
      ]),
    );
    const staging = path.join(dir, "staging");
    await expect(
      unpack(archive, { kind: "zip", program: "tool", keep: [], licenceFiles: [] }, staging),
    ).rejects.toThrow();
    expect(await listFiles(staging).catch(() => [] as string[])).toEqual([]);
    // Nothing escaped the staging folder.
    const top = await readdir(dir);
    expect(top.sort()).toEqual(["staging", "tool.zip"]);
  });
});
