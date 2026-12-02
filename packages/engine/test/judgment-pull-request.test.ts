import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitCallCount } from "../src/git/exec.js";
import type { GitHost, HostPullDetails, ParsedRemote, RemoteTarget } from "../src/hosts/types.js";
import { validateRepo } from "../src/repo/validate.js";
import { readPullRequest } from "../src/review/pull-request.js";
import { createFakeHost } from "./helpers/fake-host.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
});

const REMOTE: RemoteTarget = {
  kind: "github",
  host: "github.com",
  baseUrl: "https://api.github.com",
  webUrl: "https://github.com",
  project: "octo/lib",
};

function hostWith(details: HostPullDetails): GitHost {
  const { host } = createFakeHost();
  return { ...host, pull: () => Promise.resolve({ ok: true as const, data: details }) };
}

describe("readPullRequest: core", () => {
  it("by number, with base and head in the local Repo: a local diff in 5 git calls", async () => {
    const r = makeRepo([{ message: "base", files: { "a.txt": "1\n" } }]);
    repos.push(r);
    const base = r.shas[0]!;
    git(r.dir, "checkout", "-q", "-b", "feature");
    writeFileSync(path.join(r.dir, "a.txt"), "1\n2\n");
    git(r.dir, "commit", "-q", "-am", "add two");
    const head = git(r.dir, "rev-parse", "HEAD").trim();
    const repo = await validateRepo(r.dir);
    const details: HostPullDetails = {
      number: 7, url: "https://github.com/octo/lib/pull/7", state: "open", draft: false,
      title: "Add two", body: "body", base: { ref: "main", sha: base }, head: { ref: "feature", sha: head },
    };
    const remote: ParsedRemote = REMOTE;

    const before = gitCallCount();
    const pr = await readPullRequest(repo, hostWith(details), { number: 7 }, { remote });
    expect(gitCallCount() - before).toBe(5); // existingCommits, MB, LOG, DIFF, TREE

    expect(pr.diffSource).toBe("local");
    expect(pr.headLocal).toBe(true);
    expect(pr.target).toEqual({ kind: "pr", baseSide: base, newSide: head, pr: 7 });
    expect(pr.details.title).toBe("Add two");
    expect(pr.files.map((f) => f.path)).toEqual(["a.txt"]);
    expect(pr.commits.map((c) => c.subject)).toEqual(["add two"]);
    expect(pr.historyAt).toBe(base);
    expect(pr.treeFiles).toContain("a.txt");
    expect(pr.warnings).toEqual([]);
    expect(pr.incomplete).toBe(false);
  });
});
