import { afterEach, describe, expect, it } from "vitest";
import { readFilesForCommits } from "../src/history/commit-files.js";
import { listCandidates } from "../src/history/list-candidates.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
});
function repo(commits: Parameters<typeof makeRepo>[0]): TestRepo {
  const r = makeRepo(commits);
  repos.push(r);
  return r;
}

describe("readFilesForCommits", () => {
  it("keeps commits without files, spaces and unicode paths, and hostile names", async () => {
    const r = repo([
      { message: "init", files: { "a.txt": "a\n" } },
      { message: "unicode and spaces", files: { "src/café x.ts": "1\n", "tests/café.test.ts": "1\n" } },
    ]);
    git(r.dir, "commit", "--allow-empty", "-m", "empty");
    const head = git(r.dir, "rev-parse", "HEAD").trim();
    const map = await readFilesForCommits(r.dir, 10, head);
    const unicodeSha = r.shas[1]!;
    expect(map.get(unicodeSha)?.sort()).toEqual(["src/café x.ts", "tests/café.test.ts"]);
    expect(map.get(head)).toEqual([]);
    expect(map.get(r.shas[0]!)).toContain("a.txt");
    expect(map.size).toBe(3);
  });

  it("classifies a tests-only unicode fix as nothingToRevert and a source fix as eligible", async () => {
    const r = repo([
      { message: "init", files: { "src/café.ts": "1\n", "tests/café.test.ts": "1\n" } },
      { message: "fix crash in tests", files: { "tests/café.test.ts": "2\n" } },
      { message: "fix crash in source", files: { "src/café.ts": "2\n" } },
    ]);
    const list = await listCandidates(r.dir);
    const byMessage = new Map(list.candidates.map((c) => [c.message.split("\n")[0], c]));
    expect(byMessage.get("fix crash in tests")?.nothingToRevert).toBe(true);
    expect(byMessage.get("fix crash in source")?.nothingToRevert).toBe(false);
    expect(byMessage.get("fix crash in source")?.wouldRevert).toEqual(["src/café.ts"]);
  });
});
