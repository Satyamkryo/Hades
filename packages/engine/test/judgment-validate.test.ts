import { afterEach, describe, expect, it } from "vitest";
import type { BriefFile } from "../src/review/layout.js";
import { validateOmens } from "../src/review/validate.js";
import { briefFile, makeBrief } from "./helpers/judgment-brief.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
});

describe("validateOmens", () => {
  it("accepts a valid Omen and stores its commit id in full", async () => {
    const r = makeRepo([{ message: "one", files: { "calc.js": "a\nb\n" } }]);
    repos.push(r);
    const file: BriefFile = briefFile({
      path: "calc.js",
      extra: {
        hunks: [{
          baseStart: 1, baseLines: 2, newStart: 1, newLines: 2, section: "",
          lines: [
            { kind: "context", text: "a", base: 1, new: 1 },
            { kind: "deleted", text: "b", base: 2 },
            { kind: "added", text: "b changed", new: 2 },
          ],
        }],
      },
    });
    const brief = makeBrief(r.dir, [file]);
    const out = await validateOmens(
      [{
        file: "calc.js", lines: [2, 2], severity: "warning", title: "Changed", explanation: "Why.",
        quote: "b changed", evidence: [{ kind: "commit", sha: r.shas[0]!.slice(0, 8) }],
      }],
      brief,
      { keys: new Map(), count: 0 },
      { redact: (t) => t },
    );
    expect(out.rejected).toEqual([]);
    expect(out.accepted).toHaveLength(1);
    expect(out.accepted[0]!.omen).toMatchObject({
      file: "calc.js", side: "new", lines: [2, 2], severity: "warning",
      evidence: [{ kind: "commit", sha: r.shas[0] }],
    });
  });
});
