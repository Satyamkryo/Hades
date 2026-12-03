import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeRepo, type TestRepo } from "../packages/engine/test/helpers/repo.js";
import {
  buildOmenScript,
  checkSubmitResult,
  compareSnapshots,
  parseArgs,
  takeSnapshot,
  type PageLike,
} from "./judgment-check-lib.js";

// Pure helpers only, on a fixture repo made in the OS temp folder. Nothing here reads E:\demo,
// starts the server or touches ~/.hades.
const repos: TestRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
});

const page: PageLike = {
  files: [
    {
      path: "src/calc.js",
      header: { history: { sources: [{ id: "commit:abc1234", text: "fix: retry the call\n\nlonger body" }] } },
      hunks: [
        {
          lines: [
            { kind: "context", text: "a", base: 1, new: 1 },
            { kind: "deleted", text: "old line", base: 2 },
            { kind: "added", text: "new line one", new: 2 },
            { kind: "added", text: "new line two", new: 3 },
            { kind: "added", text: "new line three", new: 4 },
            { kind: "added", text: "new line four", new: 5 },
          ],
        },
      ],
    },
  ],
};

describe("judgment-check helpers", () => {
  it("builds the scripted Omens and compares an unchanged fixture repo as unchanged", () => {
    const script = buildOmenScript([page], "fixed");
    const expected = script.omens.map((p) => p.expect);
    // One valid Omen per severity, a base-side one, a said echo, and one Omen per rejection code.
    expect(script.omens.filter((p) => p.expect === "accepted").map((p) => p.omen["severity"])).toEqual([
      "critical", "warning", "nitpick", "nitpick", "nitpick",
    ]);
    expect(script.omens.find((p) => p.omen["side"] === "base")?.omen).toMatchObject({ file: "src/calc.js", lines: [2, 2], quote: "old line" });
    expect(script.omens.find((p) => p.omen["echo"] !== undefined && p.expect === "accepted")?.omen["echo"]).toEqual({
      confidence: "said", sourceId: "commit:abc1234", text: "fix: retry the call",
    });
    expect(expected.filter((e) => e !== "accepted").sort()).toEqual(
      ["invalid-echo", "lines-not-in-diff", "quote-mismatch", "secret-file", "unknown-evidence"],
    );
    expect(script.corrected?.expect).toBe("accepted");
    expect(script.notes).toEqual([]);
    // Only the dedicated base-side Omen uses side "base" when added lines are shown.
    expect(script.omens.filter((p) => p.omen["side"] === "base")).toHaveLength(1);

    // A Judgment that only deletes lines: every Omen goes on a deleted line with side "base".
    const deleteOnly: PageLike = {
      files: [
        {
          path: "src/old.js",
          hunks: [
            {
              lines: [
                { kind: "context", text: "keep", base: 1, new: 1 },
                { kind: "deleted", text: "gone one", base: 2 },
                { kind: "deleted", text: "gone two", base: 3 },
              ],
            },
          ],
        },
      ],
    };
    const del = buildOmenScript([deleteOnly], "fixed");
    const delAccepted = del.omens.filter((p) => p.expect === "accepted");
    expect(delAccepted.map((p) => p.omen["severity"])).toEqual(["critical", "warning", "nitpick", "nitpick"]);
    for (const p of delAccepted) {
      expect(p.omen).toMatchObject({ file: "src/old.js", side: "base" });
      expect(["gone one", "gone two"]).toContain(p.omen["quote"]);
    }
    for (const p of del.omens.filter((o) => o.omen["file"] === "src/old.js")) expect(p.omen["side"]).toBe("base");
    expect(del.omens.filter((p) => p.expect !== "accepted").map((p) => p.expect).sort()).toEqual(
      ["invalid-echo", "lines-not-in-diff", "quote-mismatch", "secret-file", "unknown-evidence"],
    );
    expect(del.corrected?.omen).toMatchObject({ side: "base", quote: "gone one" });
    expect(del.notes).toContain("no added line is shown in this Judgment, so every Omen was built on deleted lines with side \"base\"");

    // Nothing added or deleted: no Omens, one note.
    const none = buildOmenScript([{ files: [{ path: "a.js", hunks: [{ lines: [{ kind: "context", text: "x", base: 1, new: 1 }] }] }] }]);
    expect(none.omens).toEqual([]);
    expect(none.corrected).toBeUndefined();
    // A result that matches the script has no problems; a wrong one is reported.
    const result = {
      accepted: script.omens.flatMap((p, index) => (p.expect === "accepted" ? [{ index }] : [])),
      rejected: script.omens.flatMap((p, index) => (p.expect === "accepted" ? [] : [{ index, code: p.expect }])),
    };
    expect(checkSubmitResult(script.omens, result)).toEqual([]);
    expect(checkSubmitResult(script.omens, { ...result, rejected: result.rejected.slice(1) })).toHaveLength(1);

    // A snapshot compare of a fixture repo with nothing done in between reports no change.
    const r = makeRepo([{ message: "init", files: { "a.txt": "1\n", "b.txt": "2\n" } }]);
    repos.push(r);
    const before = takeSnapshot(r.dir);
    const after = takeSnapshot(r.dir);
    expect(before.head).toBe(r.shas[0]);
    expect(compareSnapshots(before, after)).toEqual({ differences: [], allowed: [] });

    // A second edit to an already-dirty file leaves porcelain status unchanged, but the
    // worktree content hashes still detect the change.
    const d = makeRepo([{ message: "init", files: { "a.txt": "1\n" } }]);
    repos.push(d);
    writeFileSync(path.join(d.dir, "a.txt"), "1\ndirty\n");
    const s1 = takeSnapshot(d.dir);
    writeFileSync(path.join(d.dir, "a.txt"), "1\ndirty\nmore\n");
    const s2 = takeSnapshot(d.dir);
    expect(s1.status).toBe(s2.status);
    const changed = compareSnapshots(s1, s2);
    expect(changed.differences).toContain("worktree content changed: a.txt");

    // The arguments of task 17: defaults, and a pull request pair.
    expect(parseArgs([]).range).toEqual({ from: "HEAD~5", to: "HEAD" });
    expect(parseArgs(["--pr", "1234", "--pr-host", "99", "--range", "v1.0..HEAD"])).toMatchObject({
      pr: 1234, prHost: 99, range: { from: "v1.0", to: "HEAD" },
    });
  });
});
