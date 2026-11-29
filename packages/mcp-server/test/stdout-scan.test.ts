import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, "../src");

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else if (full.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("stdout hygiene", () => {
  it("never writes to stdout from src (logs go to stderr)", () => {
    const bad: string[] = [];
    for (const file of listFiles(srcDir)) {
      const text = readFileSync(file, "utf8");
      if (/console\.(log|info)|process\.stdout\.write/.test(text)) {
        bad.push(path.relative(srcDir, file));
      }
    }
    expect(bad).toEqual([]);
  });
});
