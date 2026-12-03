import { describe, expect, it } from "vitest";
import type { HostPullFile } from "@hades/engine";
import { placeOmens } from "../src/index.js";

function file(over: Partial<HostPullFile> & { path: string }): HostPullFile {
  return {
    status: "modified",
    additions: 1,
    deletions: 1,
    ...over,
  };
}

describe("place omens", () => {
  it("one Omen for each row of the design notes table gives the expected comment fields or Body Omen", () => {
    const files: HostPullFile[] = [
      file({ path: "src/new.js", status: "added", additions: 2, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+one\n+two\n" }),
      file({ path: "src/app.js", patch: "@@ -10,3 +10,3 @@\n ctx\n-old\n+new\n ctx\n" }),
      file({ path: "src/renamed.js", previousPath: "src/old.js", status: "renamed", patch: "@@ -1,2 +1,2 @@\n a\n-b\n+c\n" }),
      file({ path: "src/gone.js", status: "removed", additions: 0, deletions: 2, patch: "@@ -1,2 +0,0 @@\n-gone one\n-gone two\n" }),
      file({ path: "assets/logo.png", additions: 0, deletions: 0 }),
    ];
    const { placed, body } = placeOmens(
      [
        { id: "o1", file: "src/new.js", side: "new", lines: [2, 2], severity: "critical" },
        { id: "o2", file: "src/app.js", side: "new", lines: [10, 12], severity: "critical" },
        { id: "o3", file: "src/gone.js", side: "base", lines: [2, 2], severity: "warning" },
        { id: "o4", file: "src/app.js", side: "base", lines: [10, 11], severity: "warning" },
        { id: "o5", file: "src/old.js", side: "new", lines: [2, 2], severity: "nitpick" },
        { id: "o6", file: "src/missing.js", side: "new", lines: [1, 1], severity: "nitpick" },
        { id: "o7", file: "assets/logo.png", side: "new", lines: [1, 1], severity: "nitpick" },
        { id: "o8", file: "src/app.js", side: "new", lines: [100, 100], severity: "nitpick" },
      ],
      files,
    );
    expect(placed).toEqual([
      { omenId: "o1", path: "src/new.js", side: "RIGHT", line: 2 },
      { omenId: "o2", path: "src/app.js", side: "RIGHT", line: 12, startLine: 10, startSide: "RIGHT" },
      { omenId: "o3", path: "src/gone.js", side: "LEFT", line: 2 },
      { omenId: "o4", path: "src/app.js", side: "LEFT", line: 11, startLine: 10, startSide: "LEFT" },
      { omenId: "o5", path: "src/renamed.js", side: "RIGHT", line: 2 },
    ]);
    expect(body.map((b) => b.omenId).sort()).toEqual(["o6", "o7", "o8"]);
    expect(body.find((b) => b.omenId === "o6")?.reason).toContain("not in the pull request");
    expect(body.find((b) => b.omenId === "o7")?.reason).toContain("no patch");
    expect(body.find((b) => b.omenId === "o8")?.reason).toContain("one GitHub hunk");
  });
});
