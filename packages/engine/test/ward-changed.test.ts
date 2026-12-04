import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeSecretRedactor } from "../src/secrets/redact.js";
import { checkChangedSinceJudge } from "../src/ward/changed.js";

describe("changed since judge", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a file edited after judge is skipped with changedSinceJudge", () => {
    const redactor = makeSecretRedactor({});
    const files = [
      {
        path: "src/app.js",
        hunks: [{ lines: [{ kind: "added" as const, text: "const a = 1;", new: 1 }] }],
      },
      { path: "src/same.js", hunks: [] },
    ];
    const edited = checkChangedSinceJudge(
      [{ path: "src/app.js", content: Buffer.from("const a = 2;\n") }],
      files,
      redactor,
    );
    expect(edited.kept).toEqual([]);
    expect(edited.skipped["changedSinceJudge"]).toBe(1);
    expect(edited.warnings).toHaveLength(1);

    const kept = checkChangedSinceJudge(
      [
        { path: "src/app.js", content: Buffer.from("const a = 1;\n") },
        { path: "src/same.js", content: Buffer.from("anything\n") },
      ],
      files,
      redactor,
    );
    expect(kept.kept.map((e) => e.path).sort()).toEqual(["src/app.js", "src/same.js"]);
    expect(kept.skipped["changedSinceJudge"] ?? 0).toBe(0);
    expect(kept.warnings).toEqual([]);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
