import { describe, expect, it } from "vitest";
import { formatProgress } from "../scripts/summon-progress.js";

const sha = "abcdef0123456789abcdef0123456789abcdef01";

describe("formatProgress", () => {
  it("prints one line per phase", () => {
    expect(formatProgress({ phase: "scan", commitsScanned: 432, candidates: 267 })).toBe(
      "scan: 432 commits scanned, 267 candidate fixes",
    );
    expect(formatProgress({ phase: "baseline" })).toContain("baseline");
    expect(formatProgress({ phase: "choose", confirmation: "rules" })).toBe("choose: fixes chosen by rules");
    expect(formatProgress({ phase: "summon", state: "start", index: 0, total: 26, sha })).toBe(
      "summon 1/26: abcdef0 started",
    );
    expect(formatProgress({ phase: "summon", state: "done", index: 25, total: 26, sha, label: "escaped" })).toBe(
      "summon 26/26: abcdef0 escaped",
    );
    expect(formatProgress({ phase: "done" })).toContain("done");
  });
});