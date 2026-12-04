import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { leakedTemps } from "../src/summon/temp-registry.js";
import { createSnapshot, removeSnapshot, writeSnapshotFile } from "../src/ward/snapshot.js";

describe("scan snapshot", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes files at their repo-relative paths and removes the folder afterwards", async () => {
    const snap = await createSnapshot();
    try {
      expect(await writeSnapshotFile(snap, "src/app.js", Buffer.from("console.log(1);\n"))).toEqual({
        ok: true,
      });
      expect(await writeSnapshotFile(snap, "sub/dir/util.ts", Buffer.from("export const x = 1;\n"))).toEqual(
        { ok: true },
      );
      expect(readFileSync(path.join(snap.src, "src", "app.js"), "utf8")).toBe("console.log(1);\n");
      expect(readFileSync(path.join(snap.src, "sub", "dir", "util.ts"), "utf8")).toBe(
        "export const x = 1;\n",
      );
      expect(await writeSnapshotFile(snap, "../evil.js", Buffer.from("x"))).toEqual({
        ok: false,
        reason: "unwritablePath",
      });
    } finally {
      expect(await removeSnapshot(snap)).toBeUndefined();
    }
    expect(existsSync(snap.root)).toBe(false);
    expect(leakedTemps()).toEqual([]);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
