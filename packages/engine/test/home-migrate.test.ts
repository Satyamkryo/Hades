import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

// Failure injection for `link`, `unlink` and `copyFile`; every other call goes to the real file system.
const hooks = vi.hoisted(() => ({
  link: undefined as undefined | ((src: string, dst: string) => Promise<void>),
  unlink: undefined as undefined | ((file: string) => Promise<void>),
  copyFile: undefined as undefined | ((src: string, dst: string, mode?: number) => Promise<void>),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    link: (src: string, dst: string) => (hooks.link ? hooks.link(src, dst) : real.link(src, dst)),
    unlink: (file: string) => (hooks.unlink ? hooks.unlink(file) : real.unlink(file)),
    copyFile: (src: string, dst: string, mode?: number) =>
      hooks.copyFile ? hooks.copyFile(src, dst, mode) : real.copyFile(src, dst, mode),
  };
});

import { legacyReportsDir, reportsDir } from "../src/home/layout.js";
import { migrateLegacyReports } from "../src/home/migrate.js";
import { findNewestReport } from "../src/report/store.js";
import { parsePropertyRuns, parsePropertyTimeoutMs } from "./helpers/property-runs.js";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
function makeProject(name: string): string {
  const dir = path.join(tempDir("hades-work-"), name);
  mkdirSync(dir);
  return dir;
}
beforeEach(() => {
  hooks.link = undefined;
  hooks.unlink = undefined;
});
afterEach(() => {
  hooks.link = undefined;
  hooks.unlink = undefined;
  hooks.copyFile = undefined;
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}
function writeLegacy(home: string, name: string, content: string, mtimeMs?: number): string {
  const dir = legacyReportsDir(home);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  writeFileSync(file, content);
  if (mtimeMs !== undefined) utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}
const report = (repo: string, extra = "") => JSON.stringify({ repo, entries: [], extra });
const MTIME = Date.UTC(2024, 0, 2, 3, 4, 5);

describe("migrateLegacyReports", () => {
  it("moves this repo's reports and keeps their mtimes", async () => {
    const home = tempDir("hades-home-");
    const repo = makeProject("proj");
    const a = writeLegacy(home, "a.json", report(repo), MTIME);
    const text = readFileSync(a, "utf8");
    const warnings = await migrateLegacyReports(home, repo);
    const dst = path.join(reportsDir(home, repo), "a.json");
    expect(warnings).toEqual([]);
    expect(existsSync(a)).toBe(false);
    expect(readFileSync(dst, "utf8")).toBe(text);
    expect(statSync(dst).mtimeMs).toBe(MTIME);
  });

  it("leaves other repos' reports untouched, without a warning", async () => {
    const home = tempDir("hades-home-");
    const repo = makeProject("proj");
    const other = makeProject("other");
    const file = writeLegacy(home, "o.json", report(other), MTIME);
    const warnings = await migrateLegacyReports(home, repo);
    expect(warnings).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(report(other));
    expect(statSync(file).mtimeMs).toBe(MTIME);
    expect(existsSync(reportsDir(home, repo))).toBe(false);
  });

  it("removes the legacy copy when the destination has the same bytes", async () => {
    const home = tempDir("hades-home-");
    const repo = makeProject("proj");
    const src = writeLegacy(home, "a.json", report(repo));
    mkdirSync(reportsDir(home, repo), { recursive: true });
    const dst = path.join(reportsDir(home, repo), "a.json");
    writeFileSync(dst, report(repo));
    expect(await migrateLegacyReports(home, repo)).toEqual([]);
    expect(existsSync(src)).toBe(false);
    expect(readFileSync(dst, "utf8")).toBe(report(repo));
  });

  it("leaves both files and warns when the destination has different bytes", async () => {
    const home = tempDir("hades-home-");
    const repo = makeProject("proj");
    const src = writeLegacy(home, "a.json", report(repo, "legacy"));
    mkdirSync(reportsDir(home, repo), { recursive: true });
    const dst = path.join(reportsDir(home, repo), "a.json");
    writeFileSync(dst, report(repo, "new"));
    const warnings = await migrateLegacyReports(home, repo);
    expect(warnings).toEqual(["report a.json left in place: a different report with that name exists"]);
    expect(readFileSync(src, "utf8")).toBe(report(repo, "legacy"));
    expect(readFileSync(dst, "utf8")).toBe(report(repo, "new"));
  });

  it("the reader uses the Repo folder copy over a same-name legacy report with different bytes", async () => {
    const home = tempDir("hades-home-");
    const repo = makeProject("proj");
    // The legacy copy is newer, so only the name rule can make the Repo folder copy win.
    const src = writeLegacy(home, "a.json", report(repo, "legacy"), MTIME + 1000);
    const srcBytes = readFileSync(src);
    mkdirSync(reportsDir(home, repo), { recursive: true });
    const dst = path.join(reportsDir(home, repo), "a.json");
    writeFileSync(dst, report(repo, "repo"));
    utimesSync(dst, new Date(MTIME), new Date(MTIME));
    const schema = z.object({ repo: z.string(), extra: z.string() }).passthrough();
    const { report: found, warnings } = await findNewestReport(repo, home, schema);
    expect(found?.path).toBe(dst);
    expect(found?.data.extra).toBe("repo");
    const skipped = warnings.filter((w) => w.startsWith("skipped summoning report"));
    expect(skipped).toEqual([
      `skipped summoning report a.json in ${legacyReportsDir(home)}: a different report with that name is in the Repo folder`,
    ]);
    // The legacy file stays in place with its bytes and mtime unchanged.
    expect(existsSync(src)).toBe(true);
    expect(readFileSync(src).equals(srcBytes)).toBe(true);
    expect(statSync(src).mtimeMs).toBe(MTIME + 1000);
  });

  it("leaves invalid JSON in place with one warning, once per process", async () => {
    const home = tempDir("hades-home-");
    const repo = makeProject("proj");
    const other = makeProject("other");
    const bad = writeLegacy(home, "bad.json", "{not json");
    writeLegacy(home, "shape.json", JSON.stringify({ repo: 5 }));
    const first = await migrateLegacyReports(home, repo);
    expect(first).toEqual([
      "report bad.json left in place: invalid JSON",
      "report shape.json left in place: invalid report",
    ]);
    // Another Repo in the same process does not repeat the warnings.
    expect(await migrateLegacyReports(home, other)).toEqual([]);
    expect(readFileSync(bad, "utf8")).toBe("{not json");
  });

  it("never touches a legacy .db file or non-report files", async () => {
    const home = tempDir("hades-home-");
    const repo = makeProject("proj");
    writeLegacy(home, "a.json", report(repo));
    const db = path.join(home, "0123456789abcdef.db");
    writeFileSync(db, "sqlite bytes");
    utimesSync(db, new Date(MTIME), new Date(MTIME));
    writeFileSync(path.join(legacyReportsDir(home), "note.txt"), "keep");
    await migrateLegacyReports(home, repo);
    expect(readFileSync(db, "utf8")).toBe("sqlite bytes");
    expect(statSync(db).mtimeMs).toBe(MTIME);
    expect(readFileSync(path.join(legacyReportsDir(home), "note.txt"), "utf8")).toBe("keep");
  });

  it("does nothing when there is no legacy folder", async () => {
    const home = tempDir("hades-home-");
    const repo = makeProject("proj");
    expect(await migrateLegacyReports(home, repo)).toEqual([]);
    expect(readdirSync(home)).toEqual([]);
  });

  it("copies with the same mtime when hard links are not available", async () => {
    for (const code of ["EXDEV", "EPERM", "ENOTSUP", "EINVAL"]) {
      const home = tempDir("hades-home-");
      const repo = makeProject("proj");
      const src = writeLegacy(home, "a.json", report(repo), MTIME);
      // Every link fails, as on a file system with no hard links at all.
      hooks.link = async () => {
        throw errno(code);
      };
      const warnings = await migrateLegacyReports(home, repo);
      const dst = path.join(reportsDir(home, repo), "a.json");
      expect(warnings, code).toEqual([]);
      expect(existsSync(src), code).toBe(false);
      expect(readFileSync(dst, "utf8"), code).toBe(report(repo));
      expect(statSync(dst).mtimeMs, code).toBe(MTIME);
      expect(readdirSync(reportsDir(home, repo)).filter((n) => n.includes(".tmp-")), code).toEqual([]);
      hooks.link = undefined;
    }
  });

  it("keeps a different report and removes nothing when the copy fallback meets an existing name", async () => {
    const home = tempDir("hades-home-");
    const repo = makeProject("proj");
    const src = writeLegacy(home, "a.json", report(repo));
    mkdirSync(reportsDir(home, repo), { recursive: true });
    const dst = path.join(reportsDir(home, repo), "a.json");
    writeFileSync(dst, "other bytes");
    hooks.link = async () => {
      throw errno("EXDEV");
    };
    const warnings = await migrateLegacyReports(home, repo);
    expect(warnings).toEqual(["report a.json left in place: a different report with that name exists"]);
    expect(readFileSync(src, "utf8")).toBe(report(repo));
    expect(readFileSync(dst, "utf8")).toBe("other bytes");
  });

  it("keeps the source and leaves no destination when the copy fallback fails", async () => {
    const home = tempDir("hades-home-");
    const repo = makeProject("proj");
    const src = writeLegacy(home, "a.json", report(repo));
    hooks.link = async () => {
      throw errno("EXDEV");
    };
    hooks.copyFile = async () => {
      throw errno("ENOSPC");
    };
    const warnings = await migrateLegacyReports(home, repo);
    expect(warnings).toEqual(["report a.json left in place: cannot be copied (ENOSPC)"]);
    expect(readFileSync(src, "utf8")).toBe(report(repo));
    expect(readdirSync(reportsDir(home, repo))).toEqual([]);
  });

  it("keeps both copies and warns when the old file cannot be removed", async () => {
    const home = tempDir("hades-home-");
    const repo = makeProject("proj");
    const src = writeLegacy(home, "a.json", report(repo), MTIME);
    hooks.unlink = async () => {
      throw errno("EBUSY");
    };
    const warnings = await migrateLegacyReports(home, repo);
    expect(warnings).toEqual(["report a.json copied but the old file could not be removed (EBUSY)"]);
    expect(readFileSync(src, "utf8")).toBe(report(repo));
    expect(readFileSync(path.join(reportsDir(home, repo), "a.json"), "utf8")).toBe(report(repo));
  });

  it("leaves the file and warns with the code only on an unexpected link error", async () => {
    const home = tempDir("hades-home-");
    const repo = makeProject("proj");
    const src = writeLegacy(home, "a.json", report(repo));
    hooks.link = async () => {
      throw errno("EACCES");
    };
    const warnings = await migrateLegacyReports(home, repo);
    expect(warnings).toEqual(["report a.json left in place: cannot be moved (EACCES)"]);
    expect(warnings.join("\n")).not.toContain(home);
    expect(readFileSync(src, "utf8")).toBe(report(repo));
  });

  it.runIf(process.platform === "win32")("leaves a file that another process holds open", async () => {
    const home = tempDir("hades-home-");
    const repo = makeProject("proj");
    const locked = writeLegacy(home, "locked.json", report(repo), MTIME);
    writeLegacy(home, "free.json", report(repo, "free"), MTIME);
    const script =
      `$f=[IO.File]::Open('${locked.replace(/'/g, "''")}','Open','Read','None');` +
      `Write-Output READY;Start-Sleep -Seconds 60`;
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("lock helper did not start")), 20_000);
        child.stdout.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("READY")) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.on("error", reject);
      });
      const warnings = await migrateLegacyReports(home, repo);
      // The locked file is left alone; the other report still moves.
      expect(warnings.length).toBeLessThanOrEqual(1);
      expect(warnings.join("\n")).not.toContain(home);
      expect(existsSync(path.join(reportsDir(home, repo), "free.json"))).toBe(true);
      const lockedAtDestination = existsSync(path.join(reportsDir(home, repo), "locked.json"));
      if (!lockedAtDestination) expect(existsSync(locked)).toBe(true);
    } finally {
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
    }
    // Nothing was lost: the bytes are in exactly one place or both.
    const inDest = path.join(reportsDir(home, repo), "locked.json");
    const copies = [locked, inDest].filter((f) => existsSync(f));
    expect(copies.length).toBeGreaterThanOrEqual(1);
    for (const f of copies) expect(readFileSync(f, "utf8")).toBe(report(repo));
  }, 40_000);

  it("two concurrent calls move each file once and lose nothing", async () => {
    const home = tempDir("hades-home-");
    const repo = makeProject("proj");
    for (let i = 0; i < 10; i++) writeLegacy(home, `r${i}.json`, report(repo, String(i)), MTIME + i * 1000);
    const [a, b] = await Promise.all([migrateLegacyReports(home, repo), migrateLegacyReports(home, repo)]);
    expect([a, b]).toEqual([[], []]);
    expect(readdirSync(legacyReportsDir(home))).toEqual([]);
    const moved = readdirSync(reportsDir(home, repo)).sort();
    expect(moved).toHaveLength(10);
    for (let i = 0; i < 10; i++) {
      const f = path.join(reportsDir(home, repo), `r${i}.json`);
      expect(readFileSync(f, "utf8")).toBe(report(repo, String(i)));
      expect(statSync(f).mtimeMs).toBe(MTIME + i * 1000);
    }
  });

  it("a second call in the same process does nothing", async () => {
    const home = tempDir("hades-home-");
    const repo = makeProject("proj");
    await migrateLegacyReports(home, repo);
    const later = writeLegacy(home, "late.json", report(repo));
    expect(await migrateLegacyReports(home, repo)).toEqual([]);
    expect(existsSync(later)).toBe(true);
  });
});

// Property 4: migration never loses a report.
type LegacyKind = "mine" | "other" | "invalid" | "mine-equal" | "mine-different" | "repo-only";
const legacyPlan = fc.array(
  fc.record({
    kind: fc.constantFrom<LegacyKind>("mine", "mine", "other", "invalid", "mine-equal", "mine-different", "repo-only"),
    tag: fc.string({ minLength: 0, maxLength: 12 }),
    // Unique, whole-second mtimes so "the newest" is well defined.
    rank: fc.nat({ max: 1_000_000 }),
  }),
  { minLength: 1, maxLength: 9 },
);

function listBytes(dir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) out.set(name, readFileSync(path.join(dir, name)));
  return out;
}
/** Multiset of (name, bytes) over both folders, as `name\0bytes` -> count. */
function multiset(folders: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const dir of folders) {
    for (const [name, bytes] of listBytes(dir)) {
      const key = `${name}\0${bytes.toString("latin1")}`;
      out.set(key, (out.get(key) ?? 0) + 1);
    }
  }
  return out;
}

describe("migration property", () => {
  it(
    "P4: never loses a report, keeps mtimes, leaves other repos alone, finds the newest",
    async () => {
      await fc.assert(
        fc.asyncProperty(legacyPlan, async (plan) => {
          const home = tempDir("hades-home-");
          const repo = makeProject("mine");
          const other = makeProject("other");
          const legacy = legacyReportsDir(home);
          const dest = reportsDir(home, repo);
          mkdirSync(legacy, { recursive: true });
          mkdirSync(dest, { recursive: true });
          const mtimes = new Map<string, number>(); // `<folder>/<name>` -> mtime
          const put = (dir: string, name: string, content: string, mtime: number): void => {
            const file = path.join(dir, name);
            writeFileSync(file, content);
            utimesSync(file, new Date(mtime), new Date(mtime));
            mtimes.set(file, mtime);
          };
          const uniqueNames = new Set<string>(); // Repo reports whose name is not in the Repo folder
          const repoFolderNames = new Set<string>();
          plan.forEach((item, i) => {
            const name = `r${i}.json`;
            // Distinct by construction: index breaks ties between equal ranks.
            const mtime = MTIME + (item.rank * 10 + i) * 1000;
            const mine = JSON.stringify({ repo, tag: item.tag, i });
            switch (item.kind) {
              case "mine":
                put(legacy, name, mine, mtime);
                uniqueNames.add(name);
                break;
              case "other":
                put(legacy, name, JSON.stringify({ repo: other, tag: item.tag }), mtime);
                break;
              case "invalid":
                put(legacy, name, i % 2 === 0 ? `{not json ${item.tag}` : JSON.stringify({ repo: i }), mtime);
                break;
              case "mine-equal":
                put(legacy, name, mine, mtime);
                put(dest, name, mine, mtime + 500_000_000);
                repoFolderNames.add(name);
                break;
              case "mine-different":
                put(legacy, name, mine, mtime);
                put(dest, name, JSON.stringify({ repo, tag: `${item.tag}-newer`, i }), mtime + 500_000_000);
                repoFolderNames.add(name);
                break;
              case "repo-only":
                put(dest, name, mine, mtime);
                repoFolderNames.add(name);
                break;
            }
          });
          const beforeSet = multiset([legacy, dest]);
          const legacyBefore = listBytes(legacy);
          const dbBefore = path.join(home, "0123456789abcdef.db");
          writeFileSync(dbBefore, "db");

          const schema = z.object({ repo: z.string() }).passthrough();
          const { report } = await findNewestReport(repo, home, schema);

          // 1. Nothing is lost: only exact duplicates (same name and bytes) were removed.
          const expected = new Map(beforeSet);
          plan.forEach((item, i) => {
            if (item.kind !== "mine-equal") return;
            const name = `r${i}.json`;
            const key = `${name}\0${legacyBefore.get(name)!.toString("latin1")}`;
            expected.set(key, (expected.get(key) ?? 0) - 1);
          });
          expect(multiset([legacy, dest])).toEqual(expected);

          // 2. Every Repo report with a unique name is in the Repo folder, bytes and mtime intact.
          for (const name of uniqueNames) {
            const file = path.join(dest, name);
            expect(readFileSync(file)).toEqual(legacyBefore.get(name));
            expect(statSync(file).mtimeMs).toBe(mtimes.get(path.join(legacy, name)));
            expect(existsSync(path.join(legacy, name))).toBe(false);
          }

          // 3. Other repos' reports, invalid files and different-bytes legacy files are unchanged.
          plan.forEach((item, i) => {
            const name = `r${i}.json`;
            if (item.kind === "other" || item.kind === "invalid" || item.kind === "mine-different") {
              const file = path.join(legacy, name);
              expect(readFileSync(file)).toEqual(legacyBefore.get(name));
              expect(statSync(file).mtimeMs).toBe(mtimes.get(file));
            }
            if (item.kind === "mine-equal") expect(existsSync(path.join(legacy, name))).toBe(false);
          });
          expect(readFileSync(dbBefore, "utf8")).toBe("db");
          expect(readdirSync(dest).filter((n) => n.includes(".tmp-"))).toEqual([]);

          // 4. The newest Repo report by original mtime is found (the Repo folder wins a name clash).
          const candidates: { name: string; mtime: number }[] = [];
          plan.forEach((item, i) => {
            const name = `r${i}.json`;
            if (item.kind === "mine") candidates.push({ name, mtime: mtimes.get(path.join(legacy, name))! });
            if (repoFolderNames.has(name)) candidates.push({ name, mtime: mtimes.get(path.join(dest, name))! });
          });
          if (candidates.length === 0) {
            expect(report).toBeUndefined();
          } else {
            const newest = candidates.reduce((a, b) => (b.mtime > a.mtime ? b : a));
            expect(report?.name).toBe(newest.name);
            expect(report?.mtimeMs).toBe(newest.mtime);
          }
        }),
        { numRuns: parsePropertyRuns(process.env.HADES_PROPERTY_RUNS) },
      );
    },
    parsePropertyTimeoutMs(process.env.HADES_PROPERTY_TIMEOUT_MS),
  );
});