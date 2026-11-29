import { describe, expect, it } from "vitest";
import { resolveShas } from "../src/history/choose.js";
import type { CommitInfo } from "../src/history/scan.js";

const sha = (head: string): string => (head + "0".repeat(40)).slice(0, 40);

function commits(): CommitInfo[] {
  return [
    { sha: sha("a1b2c3d"), parent: sha("f"), message: "fix: newest" },
    { sha: sha("b2c3d4e"), parent: sha("a"), message: "chore: middle" },
    { sha: sha("a1b2c9f"), parent: sha("b"), message: "fix: oldest" },
  ];
}

describe("resolveShas", () => {
  it("matches full SHAs and 7-char prefixes", () => {
    const all = commits();
    const full = resolveShas(all, [all[0]!.sha]);
    expect(full).toEqual({
      ok: true,
      chosen: [{ ...all[0], matchedRules: ["keyword"] }],
    });
    const short = resolveShas(all, [all[2]!.sha.slice(0, 7)]);
    expect(short.ok).toBe(true);
    if (short.ok) {
      expect(short.chosen.map((c) => c.sha)).toEqual([all[2]!.sha]);
      expect(short.chosen[0]!.matchedRules).toEqual(["keyword"]);
    }
  });

  it("matches case-insensitively", () => {
    const all = commits();
    const upper = all[1]!.sha.slice(0, 8).toUpperCase();
    const out = resolveShas(all, [upper]);
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.chosen.map((c) => c.sha)).toEqual([all[1]!.sha]);
  });

  it("reports unknown SHAs without matching anything", () => {
    const out = resolveShas(commits(), ["deadbee", "1234567"]);
    expect(out).toEqual({ ok: false, unknown: ["deadbee", "1234567"], ambiguous: [] });
  });

  it("reports ambiguous prefixes", () => {
    // a1b2c3d... and a1b2c9f... share their first 5 hex digits.
    const out = resolveShas(commits(), ["a1b2c"]);
    expect(out).toEqual({ ok: false, unknown: [], ambiguous: ["a1b2c"] });
  });

  it("dedupes duplicate forms and returns scan order", () => {
    const all = commits();
    const out = resolveShas(all, [
      all[2]!.sha.slice(0, 7),
      all[0]!.sha,
      all[2]!.sha,
      all[0]!.sha.slice(0, 12).toUpperCase(),
    ]);
    expect(out.ok).toBe(true);
    if (out.ok) {
      // Newest first, even though the inputs ran oldest-first.
      expect(out.chosen.map((c) => c.sha)).toEqual([all[0]!.sha, all[2]!.sha]);
    }
  });

  it("keeps commits with no rule match, with empty matchedRules", () => {
    const all = commits();
    const out = resolveShas(all, [all[1]!.sha.slice(0, 7)]);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.chosen).toHaveLength(1);
      expect(out.chosen[0]!.matchedRules).toEqual([]);
    }
  });
});
