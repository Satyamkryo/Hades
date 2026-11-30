import Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { askHistory } from "../src/ask/ask-history.js";
import { repoId } from "../src/cache/repo-id.js";
import { diffSummary } from "../src/history/fix-diff.js";
import { matchRules } from "../src/history/candidates.js";
import { confirmCandidates } from "../src/llm/confirm-loop.js";
import { answer, createFakeLlm } from "./helpers/fake-llm.js";
import { makeRepo } from "./helpers/repo.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function tempDir(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), name));
  tempDirs.push(dir);
  return dir;
}

/** Unique marker, so only Secret-file contents under test can match it. */
function marker(): string {
  return `HADES-SECRET-${randomBytes(8).toString("hex")}`;
}

function dumpCache(home: string, repoDir: string): string {
  const dbPath = path.join(home, repoId(repoDir), "cache.db");
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
      name: string;
    }[];
    const out: Record<string, unknown> = {};
    for (const table of tables) {
      out[table.name] = db.prepare(`SELECT * FROM "${table.name}"`).all();
    }
    return JSON.stringify(out);
  } finally {
    db.close();
  }
}

describe("secret-file content never leaves the engine", () => {
  it("Summoning confirmation prompts contain no Secret-file content", async () => {
    const secret = marker();
    const repo = makeRepo([
      {
        message: "init",
        files: {
          ".env": `SECRET=${secret}\n`,
          "server.pem": `PRIVATE KEY ${secret}\n`,
          "src/app.ts": "const v = 1;\n",
        },
      },
      {
        message: "fix login bug",
        files: {
          ".env": `SECRET=${secret}\nMODE=prod\n`,
          "server.pem": `PRIVATE KEY ${secret}\nEXTRA=x\n`,
          "src/app.ts": "const v = 2;\n",
        },
      },
    ]);
    try {
      const fake = createFakeLlm([answer(true)]);
      const outcome = await confirmCandidates(
        fake,
        [
          {
            sha: repo.shas[1]!,
            parent: repo.shas[0]!,
            message: "fix login bug",
            matchedRules: matchRules("fix login bug"),
          },
        ],
        { maxLlmChecks: 5 },
        (sha) => diffSummary(repo.dir, sha),
      );
      expect(outcome.confirmed).toHaveLength(1);
      expect(fake.calls.length).toBeGreaterThan(0);
      for (const call of fake.calls) {
        expect(call.user).not.toContain(secret);
        expect(call.system).not.toContain(secret);
      }
      // The filter engaged: Secret hunks were replaced, not just absent.
      expect(fake.calls.some((call) => call.user.includes("secret file omitted"))).toBe(true);
    } finally {
      repo.cleanup();
    }
  });

  it("echo prompts, HistoryCommit.diff and the cache hold no Secret-file content across a rename from .env", async () => {
    const secret = marker();
    const repo = makeRepo([
      { message: "init", files: { ".env": `SECRET=${secret}\n`, "other.txt": "x\n" } },
      {
        message: "fix config loading",
        files: { ".env": null, "config.ts": `SECRET=${secret}\nPORT=1\n` },
      },
    ]);
    const home = tempDir("hades-home-");
    try {
      const fake = createFakeLlm([
        // Not a string at runtime either: the reply is a function, as before. Only the type is cast.
        (() => JSON.stringify({ explanation: "the config probably loaded from this change" })) as unknown as string,
      ]);
      const result = await askHistory(repo.dir, "config.ts", {}, { llm: fake, hadesHome: home, host: null });
      expect(fake.calls.length).toBeGreaterThan(0);
      for (const call of fake.calls) {
        expect(call.user).not.toContain(secret);
        expect(call.system).not.toContain(secret);
      }
      expect(result.commits.length).toBeGreaterThan(0);
      for (const commit of result.commits) {
        expect(commit.diff).not.toContain(secret);
      }
      // The filter engaged on a rename that crosses the Secret boundary.
      expect(result.commits.some((c) => c.diff.includes("secret file omitted"))).toBe(true);
      for (const echo of result.echoes) {
        expect(JSON.stringify(echo)).not.toContain(secret);
      }
      expect(dumpCache(home, repo.dir)).not.toContain(secret);
    } finally {
      repo.cleanup();
    }
  });
});
