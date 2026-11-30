import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { diffListings, listRealHades } from "./helpers/real-home-guard.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

describe("real home guard listing", () => {
  it("is empty for a missing folder and reports added, changed and removed entries", () => {
    const root = mkdtempSync(path.join(tmpdir(), "hades-home-"));
    dirs.push(root);
    expect(listRealHades(path.join(root, "nope")).size).toBe(0);
    mkdirSync(path.join(root, "reports"));
    writeFileSync(path.join(root, "reports", "a.json"), "1");
    writeFileSync(path.join(root, "b.json"), "1");
    const before = listRealHades(root);
    expect(diffListings(before, listRealHades(root))).toEqual([]);
    writeFileSync(path.join(root, "c.json"), "1");
    utimesSync(path.join(root, "b.json"), new Date(1000), new Date(1000));
    rmSync(path.join(root, "reports", "a.json"));
    const lines = diffListings(before, listRealHades(root));
    expect(lines.some((l) => l.startsWith("added: c.json"))).toBe(true);
    expect(lines.some((l) => l.startsWith("changed: b.json"))).toBe(true);
    expect(lines).toContain(`removed: ${path.join("reports", "a.json")}`);
  });
});
