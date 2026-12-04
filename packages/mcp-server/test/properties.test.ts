import fc from "fast-check";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveShas } from "../../engine/src/history/choose.js";
import type { CommitInfo } from "../../engine/src/history/scan.js";
import { cleanScenario, mixedFixScenario, type MixedFixScenario } from "../../engine/test/helpers/arbitraries.js";
import { answer, createFakeLlm } from "../../engine/test/helpers/fake-llm.js";
import { parsePropertyRuns, parsePropertyTimeoutMs } from "../../engine/test/helpers/property-runs.js";
import { git, makeRepo as makeRepoRaw, type CommitSpec, type TestRepo } from "../../engine/test/helpers/repo.js";
import { snapshot } from "../../engine/test/helpers/snapshot.js";
import { jsonBytes, RESULT_MAX_BYTES } from "../src/budget.js";
import { KNOWN_GUIDES, readGuide } from "../src/guides.js";
import { awaitNoNewLeftovers } from "./helpers/leftovers.js";
import type { RunSlot } from "../src/run-slot.js";
import { redactDeep } from "../src/redact.js";
import { makeSecretRedactor } from "@hades/engine";
import { connect } from "./helpers/client.js";
import { setupCleanEnv } from "./helpers/env.js";

setupCleanEnv();

// Server correctness properties (requirements 16.1, 16.2, 15.3, 4.9, 6.11).
// Git-backed: 5 runs by default, 20 with HADES_PROPERTY_RUNS=20.
// Pure (P3, P4, P5): 100 runs each.
const GIT_RUNS = { numRuns: parsePropertyRuns(process.env.HADES_PROPERTY_RUNS) };
const PROPERTY_TIMEOUT = parsePropertyTimeoutMs(process.env.HADES_PROPERTY_TIMEOUT_MS);

const createdRepos: string[] = [];
const createdHomes: string[] = [];
function makeRepo(commits: CommitSpec[]): TestRepo {
  const r = makeRepoRaw(commits);
  createdRepos.push(r.dir);
  return r;
}
function makeHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
  createdHomes.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of createdRepos) rmSync(dir, { recursive: true, force: true });
  for (const dir of createdHomes) rmSync(dir, { recursive: true, force: true });
});

const PKG = '{"name":"x","scripts":{"test":"node check.mjs"}}\n';
const PASS_CHECK = "process.exit(0);\n";

/** Fixture commits plus the harness every tool run needs. */
function harnessed(scenario: MixedFixScenario, check: string = PASS_CHECK): CommitSpec[] {
  const commits = scenario.commits.map((c) => ({ message: c.message, files: { ...c.files } }));
  commits[0]!.files["check.mjs"] = check;
  commits[0]!.files["package.json"] = PKG;
  return commits;
}

function worktreePaths(dir: string): string[] {
  return git(dir, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((l) => l.startsWith("worktree "));
}

/** Summoning leftovers in the OS temp dir. */
function tempLeftovers(): string[] {
  return readdirSync(os.tmpdir())
    .filter((n) => n.startsWith("hades-summon-") || n.startsWith("hades-patch-"))
    .sort();
}

/** Wait until a cancelled run fully settled: the slot frees only after cleanup. */
async function waitForSlot(slot: RunSlot): Promise<void> {
  const settled = Date.now() + 60_000;
  while (slot.current !== undefined) {
    if (Date.now() > settled) {
      throw new Error(`slot did not free after abort: ${JSON.stringify(slot.current)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function worktrees(dir: string): string[] {
  return execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  })
    .split("\n")
    .filter((line) => line.startsWith("worktree "));
}

function prepareRealTree(r: TestRepo, dirty: boolean, sourcePath: string): void {
  git(r.dir, "branch", "side");
  if (dirty) {
    appendFileSync(path.join(r.dir, ...sourcePath.split("/")), "// uncommitted edit\n");
    writeFileSync(path.join(r.dir, "scratch.txt"), "untracked\n");
  }
}

/** Every 40-hex string under a SHA-carrying key, recursively. */
function collectShas(value: unknown): string[] {
  const out: string[] = [];
  const keys = new Set(["sha", "baseSha", "headSha", "fixShas", "revertShas", "escapedSouls"]);
  const walk = (node: unknown): void => {
    if (typeof node === "string") return;
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry);
      return;
    }
    if (typeof node === "object" && node !== null) {
      for (const [key, entry] of Object.entries(node)) {
        if (!keys.has(key)) {
          walk(entry);
          continue;
        }
        if (typeof entry === "string") out.push(entry);
        else if (Array.isArray(entry)) {
          for (const sha of entry) {
            if (typeof sha === "string") out.push(sha);
          }
        } else walk(entry);
      }
    }
  };
  walk(value);
  return out.filter((sha) => /^[0-9a-f]{40}$/.test(sha));
}

const opArb = fc.constantFrom(
  "summon",
  "haunted",
  "ask",
  "askBad",
  "report",
  "guide",
  "resurrectHost",
  "resurrectCancel",
);

describe("server properties", () => {
  it(
    "P1+P2: after any tool sequence the tree is unchanged and every reported SHA exists",
    async () => {
      const tmpBefore = tempLeftovers();
      // P2 must really check a Test context SHA: count the escaped entries that carry one.
      let escapedWithContext = 0;
      await fc.assert(
        fc.asyncProperty(
          mixedFixScenario,
          fc.boolean(),
          fc.array(opArb, { minLength: 2, maxLength: 5 }),
          async (scenario, dirty, ops) => {
            const r = makeRepo(harnessed(scenario));
            try {
              const firstSource = scenario.sourcePaths[0]!;
              prepareRealTree(r, dirty, firstSource);
              const before = snapshot(r.dir);
              const home = makeHome();
              const skills = makeHome();
              const { client, slot, close } = await connect({ hadesHome: home, skillsDir: skills, host: null, llm: null });
              const results: unknown[] = [];
              try {
                for (const op of ops) {
                  switch (op) {
                    case "summon":
                      results.push((await client.callTool({ name: "summon", arguments: { repo: r.dir } })).structuredContent);
                      break;
                    case "haunted":
                      results.push((await client.callTool({ name: "rank_haunted", arguments: { repo: r.dir } })).structuredContent);
                      break;
                    case "ask":
                      results.push(
                        (await client.callTool({ name: "ask_history", arguments: { repo: r.dir, file: firstSource } })).structuredContent,
                      );
                      break;
                    case "askBad":
                      expect((await client.callTool({ name: "ask_history", arguments: { repo: r.dir, file: "/abs/x" } })).isError).toBe(true);
                      break;
                    case "report":
                      results.push((await client.callTool({ name: "resurrection_report", arguments: { repo: r.dir } })).structuredContent);
                      break;
                    case "guide":
                      results.push((await client.callTool({ name: "hades_guide", arguments: { name: "judgment" } })).structuredContent);
                      break;
                    case "resurrectHost": {
                      const fix = r.shas[scenario.fixIndex]!;
                      const done = await client.callTool({ name: "resurrect", arguments: { repo: r.dir, shas: [fix] } });
                      expect(done.isError).toBeFalsy();
                      results.push(done.structuredContent);
                      break;
                    }
                    case "resurrectCancel": {
                      const fix = r.shas[scenario.fixIndex]!;
                      const controller = new AbortController();
                      const pending = client.callTool(
                        { name: "resurrect", arguments: { repo: r.dir, shas: [fix] } },
                        undefined,
                        { signal: controller.signal },
                      );
                      pending.catch(() => undefined);
                      await new Promise((resolve) => setTimeout(resolve, 200));
                      controller.abort();
                      await expect(pending).rejects.toThrow();
                      // Settle before touching anything else: the slot frees only
                      // after the engine removed the worktrees, so the repo must
                      // stay put until then.
                      await waitForSlot(slot);
                      break;
                    }
                  }
                }
                // The slot frees only after cleanup, so by now the run fully settled.
                expect(slot.current).toBeUndefined();
                // P1: the real tree is unchanged and nothing is left behind.
                expect(snapshot(r.dir)).toEqual(before);
                expect(worktrees(r.dir)).toHaveLength(1);
                expect(await awaitNoNewLeftovers(tmpBefore)).toEqual([]);
                expect(readFileSync(path.join(r.dir, "node_modules", "marker.txt"), "utf8")).toBe("marker");
                // P2: every SHA in a SHA field exists in the repo.
                for (const result of results) {
                  const entries = (result as { entries?: { label?: string; sha?: string; testContext?: { sha?: string } }[] } | undefined)?.entries;
                  for (const entry of Array.isArray(entries) ? entries : []) {
                    if (entry.label === "escaped" && entry.testContext !== undefined) {
                      expect(entry.testContext.sha).toBe(entry.sha);
                      expect(collectShas(entry.testContext)).toEqual([entry.sha]);
                      escapedWithContext += 1;
                    }
                  }
                  for (const sha of collectShas(result)) {
                    expect(() => git(r.dir, "cat-file", "-e", `${sha}^{commit}`)).not.toThrow();
                  }
                }
              } finally {
                await close();
              }
            } finally {
              r.cleanup();
            }
          },
        ),
        {
          ...GIT_RUNS,
          // One fixed run with a clean fix and a host Summoning, so an escaped entry is certain.
          examples: [[fc.sample(cleanScenario, { numRuns: 1, seed: 42 })[0]!, false, ["resurrectHost"]]],
        },
      );
      expect(escapedWithContext).toBeGreaterThan(0);
    },
    PROPERTY_TIMEOUT,
  );

  it(
    "P6: no Secret-file content in any Tool result or captured LLM prompt",
    async () => {
      const secretName = fc.constantFrom(
        ".env",
        ".env.prod",
        "server.pem",
        "api.key",
        "id_rsa",
        "bundle.p12",
        "credentials.json",
      );
      await fc.assert(
        fc.asyncProperty(secretName, async (secret) => {
          const marker = `HADES-SECRET-${randomBytes(8).toString("hex")}`;
          // The marker lives only in Secret-file contents (never in messages,
          // paths or source files). The rename target shares a large
          // non-marker body so git still detects the rename, and the omitted
          // section proves the filter engaged on the Secret side.
          const sharedBody = Array.from({ length: 9 }, (_, i) => `KEY${i}=v${i}`).join("\n");
          const r = makeRepo([
            {
              message: "init",
              files: {
                [secret]: `SECRET=${marker}\n${sharedBody}\n`,
                "other.txt": "x\n",
                "src/app.ts": "v1\n",
                "package.json": PKG,
                "check.mjs": PASS_CHECK,
              },
            },
            {
              message: "fix config loading",
              files: {
                [secret]: null,
                "config.ts": `${sharedBody}\n`,
                "src/app.ts": "v2\n",
              },
            },
          ]);
          try {
            const home = makeHome();
            const echoFake = createFakeLlm(() =>
              JSON.stringify({ explanation: "the config probably loaded from this change" }),
            );
            const asked = await connect({ hadesHome: home, llm: echoFake, host: null });
            try {
              const answer = await asked.client.callTool({
                name: "ask_history",
                arguments: { repo: r.dir, file: "config.ts" },
              });
              expect(answer.isError).toBeFalsy();
              const blob = `${JSON.stringify(answer.structuredContent)}${(answer.content as Array<{ text: string }>)[0]!.text}`;
              expect(blob).not.toContain(marker);
              expect(blob).toContain("secret file omitted");
              for (const call of echoFake.calls) {
                expect(call.user).not.toContain(marker);
                expect(call.system).not.toContain(marker);
              }
              expect(echoFake.calls.length).toBeGreaterThan(0);
            } finally {
              await asked.close();
            }

            const confirmFake = createFakeLlm([answer(true, "yes")]);
            const summoned = await connect({ hadesHome: home, llm: confirmFake, host: null });
            try {
              const result = await summoned.client.callTool({ name: "resurrect", arguments: { repo: r.dir } });
              expect(result.isError).toBeFalsy();
              const blob = `${JSON.stringify(result.structuredContent)}${(result.content as Array<{ text: string }>)[0]!.text}`;
              expect(blob).not.toContain(marker);
              for (const call of confirmFake.calls) {
                expect(call.user).not.toContain(marker);
                expect(call.system).not.toContain(marker);
              }
              expect(confirmFake.calls.some((call) => call.user.includes("secret file omitted"))).toBe(true);
            } finally {
              await summoned.close();
            }

            const plain = await connect({ hadesHome: home, llm: null, host: null });
            try {
              for (const call of [
                { name: "summon", arguments: { repo: r.dir } },
                { name: "rank_haunted", arguments: { repo: r.dir } },
                { name: "hades_guide", arguments: { name: "judgment" } },
              ]) {
                const result = await plain.client.callTool(call);
                expect(result.isError).toBeFalsy();
                expect(JSON.stringify(result)).not.toContain(marker);
              }
            } finally {
              await plain.close();
            }
          } finally {
            r.cleanup();
          }
        }),
        GIT_RUNS,
      );

    },
    PROPERTY_TIMEOUT,
  );

  it(
    "P7a: every ask_history result fits the output budget with a matching note",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.integer({ min: 100, max: 8000 }), { minLength: 3, maxLength: 15 }),
          async (sizes) => {
            const commits: CommitSpec[] = sizes.map((size, i) => ({
              message: `fix thing ${i}`,
              files: {
                "src/a.ts": `// HEADMARK-${i}\n${"h".repeat(Math.max(0, Math.floor(size / 2)))}\n// TAILMARK-${i}\n${"t".repeat(Math.max(0, Math.ceil(size / 2)))}\n`,
              },
            }));
            const r = makeRepo(commits);
            try {
              const home = makeHome();
              const { client, close } = await connect({ hadesHome: home, host: null, llm: null });
              try {
                const result = await client.callTool({
                  name: "ask_history",
                  arguments: { repo: r.dir, file: "src/a.ts" },
                });
                expect(result.isError).toBeFalsy();
                const data = result.structuredContent as {
                  commits: Array<{ diff: string; diffTruncated: boolean }>;
                  echoes: unknown[];
                  truncated?: { commits: number; note: string };
                  warnings: string[];
                };
                expect(jsonBytes(result.structuredContent)).toBeLessThanOrEqual(RESULT_MAX_BYTES);
                for (const commit of data.commits) {
                  expect(commit.diff.length).toBeLessThanOrEqual(2048 + 50);
                }
                if (data.truncated !== undefined) {
                  expect(data.truncated.commits).toBeGreaterThan(0);
                  expect(data.truncated.note).toBe(`truncated, ${data.truncated.commits} more`);
                  expect(data.warnings.some((w) => w.includes(`truncated, ${data.truncated!.commits} more`))).toBe(true);
                }
                // With at most 15 commits the 30-commit cutoff never fires, so
                // every summaryOnly commit and every drop was counted in N.
                const converted = data.commits.filter((c) => (c as { summaryOnly?: boolean }).summaryOnly === true).length;
                const dropped = sizes.length - data.commits.length;
                expect(data.echoes).toHaveLength(data.commits.length);
                if (data.truncated !== undefined) {
                  expect(data.truncated.commits).toBe(converted + dropped);
                  expect(data.truncated.commits).toBeGreaterThan(0);
                  expect(data.truncated.note).toBe(`truncated, ${data.truncated.commits} more`);
                } else {
                  expect(converted).toBe(0);
                  expect(dropped).toBe(0);
                }
              } finally {
                await close();
              }
            } finally {
              r.cleanup();
            }
          },
        ),
        GIT_RUNS,
      );

    },
    PROPERTY_TIMEOUT,
  );

  it(
    "P7b: every resurrect result fits the output budget with a matching note",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 2, max: 6 }),
          fc.integer({ min: 100, max: 12000 }),
          async (fixes, size) => {
            const head = Math.floor(size / 2);
            const tail = Math.ceil(size / 2);
            const script = `console.log("HEADMARK-" + "h".repeat(${head}));\nconsole.log("TAILMARK-" + "t".repeat(${tail}));\n`;
            const commits: CommitSpec[] = [
              {
                message: "init",
                files: {
                  "package.json": PKG,
                  "check.mjs": script,
                  "src/a.js": "v0\n",
                },
              },
            ];
            for (let i = 0; i < fixes; i++) {
              commits.push({ message: `chore ${i}`, files: { [`src/f${i}.js`]: `v${i}\n` } });
            }
            const r = makeRepo(commits);
            try {
              const home = makeHome();
              const { client, close } = await connect({ hadesHome: home, host: null, llm: null });
              try {
                const shas = r.shas.slice(1);
                const result = await client.callTool({ name: "resurrect", arguments: { repo: r.dir, shas } });
                expect(result.isError).toBeFalsy();
                const data = result.structuredContent as {
                  entries: Array<{ testOutputExcerpt: string; truncated?: boolean; excerptOmitted?: boolean }>;
                  note?: string;
                };
                expect(jsonBytes(result.structuredContent)).toBeLessThanOrEqual(RESULT_MAX_BYTES);
                const omitted = data.entries.filter((e) => e.excerptOmitted);
                for (const entry of data.entries) {
                  expect(entry.testOutputExcerpt.length).toBeLessThanOrEqual(2048 + 50);
                  // Excerpts keep the tail: a capped excerpt ends with the run's
                  // tail (the cut can split the TAILMARK label itself, so match
                  // the trailing output, not the label).
                  if (entry.truncated === true) {
                    expect(entry.testOutputExcerpt.trimEnd().endsWith("t".repeat(50))).toBe(true);
                    expect(entry.testOutputExcerpt).not.toContain("HEADMARK-");
                  } else {
                    expect(entry.testOutputExcerpt).toContain("TAILMARK-");
                  }
                }
                if (data.note !== undefined) {
                  expect(omitted.length).toBeGreaterThan(0);
                  expect(data.note).toContain(`truncated, ${omitted.length} more excerpts`);
                } else {
                  expect(omitted).toHaveLength(0);
                }
              } finally {
                await close();
              }
            } finally {
              r.cleanup();
            }
          },
        ),
        GIT_RUNS,
      );

    },
    PROPERTY_TIMEOUT,
  );
});

describe("server pure properties", () => {
  it("P3: resolveShas resolves exactly the matching inputs or lists every bad one", () => {
    const shaArb = fc
      .array(fc.integer({ min: 0, max: 15 }).map((n) => n.toString(16)), { minLength: 40, maxLength: 40 })
      .map((digits) => digits.join(""));
    fc.assert(
      fc.property(
        fc.uniqueArray(shaArb, { minLength: 1, maxLength: 12 }),
        fc.array(fc.integer({ min: 0, max: 11 }), { minLength: 0, maxLength: 6 }),
        fc.array(fc.stringMatching(/^[0-9a-f]{7,40}$/), { minLength: 0, maxLength: 4 }),
        (shas, picks, randoms) => {
          const commits: CommitInfo[] = shas.map((sha, i) => ({
            sha,
            parent: "0".repeat(40),
            message: `change ${i}`,
          }));
          const prefixes = picks
            .filter((p) => p < shas.length)
            .map((p) => {
              const sha = shas[p]!;
              const len = 7 + (p % Math.min(34, sha.length - 7 + 1));
              return sha.slice(0, Math.min(len, sha.length));
            });
          const inputs = [...new Set([...prefixes, ...randoms.map((s) => s.toLowerCase())])];
          const hits = (input: string): CommitInfo[] =>
            commits.filter((c) => c.sha.toLowerCase().startsWith(input));
          const expectedUnknown = inputs.filter((input) => hits(input).length === 0);
          const expectedAmbiguous = inputs.filter((input) => hits(input).length > 1);

          const resolved = resolveShas(commits, inputs);
          if (!resolved.ok) {
            expect([...resolved.unknown].sort()).toEqual([...expectedUnknown].sort());
            expect([...resolved.ambiguous].sort()).toEqual([...expectedAmbiguous].sort());
            expect(expectedUnknown.length + expectedAmbiguous.length).toBeGreaterThan(0);
            return;
          }
          expect(expectedUnknown).toEqual([]);
          expect(expectedAmbiguous).toEqual([]);
          const matched = new Set<string>();
          for (const input of inputs) matched.add(hits(input)[0]!.sha);
          expect(resolved.chosen.map((c) => c.sha)).toEqual(
            commits.filter((c) => matched.has(c.sha)).map((c) => c.sha),
          );
        },
      ),
      { numRuns: 100 },
    );
  });

  it("P4: redactDeep output never contains a secret", () => {
    // Alphanumeric secrets: the "***" mask cannot reconstitute them.
    const secret = fc.stringMatching(/^[A-Za-z0-9]{8,24}$/);
    fc.assert(
      fc.property(
        fc.uniqueArray(secret, { minLength: 1, maxLength: 3 }),
        fc.array(fc.string({ maxLength: 60 }), { minLength: 1, maxLength: 10 }),
        fc.array(fc.nat(), { minLength: 1, maxLength: 10 }),
        (secrets, parts, offsets) => {
          // Splice every secret into the generated strings, plus keep whole copies.
          const texts = parts.map((p, i) => {
            const s = secrets[i % secrets.length]!;
            const at = (offsets[i % offsets.length] ?? 0) % (p.length + 1);
            return `${p.slice(0, at)}${s}${p.slice(at)}`;
          });
          const value = {
            texts,
            nested: { joined: texts.join("~"), count: texts.length },
            whole: secrets[0]!,
          };
          const out = redactDeep(value, makeSecretRedactor({}, secrets));
          const text = JSON.stringify(out);
          for (const s of secrets) {
            expect(text).not.toContain(s);
          }
          expect((out as typeof value).nested.count).toBe(texts.length);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("P5: guide names never reach the file system as paths", async () => {
    // Unique parent owns skills/, x and z, so traversal targets stay inside it.
    const parent = mkdtempSync(path.join(os.tmpdir(), "hades-skills-"));
    const skills = path.join(parent, "skills");
    mkdirSync(skills);
    const sentinelFiles: string[] = [];
    const sentinelMarkers: string[] = [];
    try {
      for (const name of KNOWN_GUIDES) {
        const file = path.join(skills, `${name}`, "SKILL.md");
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, `# ${name}\n`);
      }
      // Sentinels at the targets a path join would reach from skillsDir.
      for (const target of ["x", "z"]) {
        const marker = `HADES-SENTINEL-${randomBytes(4).toString("hex")}`;
        const file = path.join(parent, target);
        writeFileSync(file, marker);
        sentinelFiles.push(file);
        sentinelMarkers.push(marker);
      }
      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.constantFrom(
              "judgment",
              "explain-line",
              "history-question",
              "summon-and-guard",
              "../x",
              "__proto__",
              "constructor",
              "hasOwnProperty",
              "",
              " ",
              "JUDGMENT",
              "judgment ",
              " judgment",
              "judgment/SKILL.md",
              "sub/../../z",
            ),
            { minLength: 1, maxLength: 6 },
          ),
          fc.string({ maxLength: 60 }),
          async (fixed, random) => {
            for (const name of [...fixed, random]) {
              const result = await readGuide(name, skills);
              const known = (KNOWN_GUIDES as string[]).includes(name);
              expect(result.available).toBe(known);
              if (known) {
                // Exactly the mapped file is read.
                expect(result.text).toBe(`# ${name}\n`);
              } else {
                expect(result.text).toBeUndefined();
                for (const marker of sentinelMarkers) {
                  expect(JSON.stringify(result)).not.toContain(marker);
                }
              }
            }
          },
        ),
        { numRuns: 100 },
      );
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
