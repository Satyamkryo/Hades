import { afterEach, describe, expect, it } from "vitest";
import { resolveCommitIds } from "../src/review/evidence.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
});

describe("resolveCommitIds", () => {
  it("resolves a full commit id", async () => {
    const r = makeRepo([{ message: "one", files: { "a.txt": "1\n" } }]);
    repos.push(r);
    const full = r.shas[0]!;
    const out = await resolveCommitIds(r.dir, [full]);
    expect(out.get(full)).toBe(full);
  });
});
