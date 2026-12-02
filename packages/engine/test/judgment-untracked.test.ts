import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { lstat, open, readFile, readlink, realpath } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HadesAbortError } from "../src/errors.js";
import { UNTRACKED_MAX_BYTES, readUntracked } from "../src/review/untracked.js";
import { registerTemp } from "../src/summon/temp-registry.js";

// Spy on every `fs/promises` function untracked.ts can use to touch a file.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: vi.fn(actual.lstat),
    readFile: vi.fn(actual.readFile),
    open: vi.fn(actual.open),
    readlink: vi.fn(actual.readlink),
    realpath: vi.fn(actual.realpath),
  };
});

const dirs: string[] = [];

function makeRoot(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "hades-test-untracked-")));
  registerTemp(dir);
  dirs.push(dir);
  return dir;
}

function write(root: string, rel: string, content: string | Buffer): void {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), content);
}

beforeEach(() => {
  for (const fn of [lstat, readFile, open, readlink, realpath]) vi.mocked(fn).mockClear();
});
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

/** Every path any spied file function was called with. */
function touched(): string[] {
  return [lstat, readFile, open, readlink, realpath].flatMap((fn) =>
    vi.mocked(fn).mock.calls.map((call) => String(call[0])),
  );
}

describe("readUntracked: text files", () => {
  it("shows a text file as one synthetic hunk of added lines", async () => {
    const root = makeRoot();
    write(root, "src/new.ts", "one\ntwo\nthree\n");
    const { files, warnings } = await readUntracked(root, ["src/new.ts"]);
    expect(warnings).toEqual([]);
    expect(files).toEqual([
      {
        path: "src/new.ts",
        status: "added",
        additions: 3,
        deletions: 0,
        untracked: true,
        hunks: [
          {
            baseStart: 0,
            baseLines: 0,
            newStart: 1,
            newLines: 3,
            section: "",
            lines: [
              { kind: "added", text: "one", new: 1 },
              { kind: "added", text: "two", new: 2 },
              { kind: "added", text: "three", new: 3 },
            ],
          },
        ],
      },
    ]);
  });

  it("marks a missing final newline, strips CR and sets crlf, and handles empty and blank files", async () => {
    const root = makeRoot();
    write(root, "nonl.txt", "a\nb");
    write(root, "crlf.txt", "a\r\nb\r\n");
    write(root, "empty.txt", "");
    write(root, "blank.txt", "\n");
    const { files } = await readUntracked(root, ["nonl.txt", "crlf.txt", "empty.txt", "blank.txt"]);
    const [nonl, crlf, empty, blank] = files;
    expect(nonl!.hunks[0]!.noNewlineAtEnd).toEqual({ new: true });
    expect(nonl!.additions).toBe(2);
    expect(crlf).toMatchObject({ crlf: true, additions: 2 });
    expect(crlf!.hunks[0]!.lines.map((l) => l.text)).toEqual(["a", "b"]);
    expect(empty).toMatchObject({ status: "added", additions: 0, hunks: [], untracked: true });
    expect(blank!.hunks[0]!.lines).toEqual([{ kind: "added", text: "", new: 1 }]);
  });

  it("reads paths with spaces and non-ASCII names, in the order given", async () => {
    const root = makeRoot();
    write(root, "with space.txt", "s\n");
    write(root, "café/ü.txt", "c\n");
    const { files } = await readUntracked(root, ["with space.txt", "café/ü.txt"]);
    expect(files.map((f) => f.path)).toEqual(["with space.txt", "café/ü.txt"]);
    expect(files.every((f) => f.additions === 1)).toBe(true);
  });
});

describe("readUntracked: size and binary files", () => {
  it("lists a file over 1 MiB with its size and does not read it; exactly 1 MiB is read", async () => {
    const root = makeRoot();
    write(root, "big.txt", "x".repeat(UNTRACKED_MAX_BYTES + 1));
    write(root, "edge.txt", `${"y".repeat(UNTRACKED_MAX_BYTES - 1)}\n`);
    const { files } = await readUntracked(root, ["big.txt", "edge.txt"]);
    expect(files[0]).toMatchObject({ path: "big.txt", untracked: true, tooLarge: { bytes: UNTRACKED_MAX_BYTES + 1 }, hunks: [], additions: 0 });
    expect(files[1]).toMatchObject({ path: "edge.txt", additions: 1 });
    // Files over the limit are skipped by size with no read; files within it read at most MAX+1 bytes.
    expect(vi.mocked(readFile)).not.toHaveBeenCalled();
    expect(vi.mocked(open).mock.calls.map((c) => String(c[0]))).toEqual([path.join(root, "edge.txt")]);
  });

  it("lists a file with a NUL in its first 8,000 bytes as binary, without content", async () => {
    const root = makeRoot();
    write(root, "bin.dat", Buffer.from([65, 66, 0, 67]));
    write(root, "late-nul.txt", Buffer.concat([Buffer.alloc(8000, 97), Buffer.from([0])]));
    const { files } = await readUntracked(root, ["bin.dat", "late-nul.txt"]);
    expect(files[0]).toMatchObject({ path: "bin.dat", status: "binary", hunks: [], additions: 0, untracked: true });
    expect(files[1]).toMatchObject({ status: "added" }); // the NUL is past the probe: shown as text
  });
});

describe("readUntracked: Secret files and Lockfiles are never opened", () => {
  const SECRET_MARKER = "UNIQUE-SECRET-MARKER-9f3a";

  it("lists Secret files by path with secretOmitted and makes no file call for them", async () => {
    const root = makeRoot();
    const secrets = [".env", "config/.env.production", "certs/server.pem", "deploy/id_rsa", "deploy/id_rsa.pub", "credentials.json", "tls/site.key", "store.p12"];
    for (const s of secrets) write(root, s, `${SECRET_MARKER}\n`);
    write(root, "ok.txt", "fine\n");
    const { files, warnings } = await readUntracked(root, [...secrets, "ok.txt"]);
    expect(warnings).toEqual([]);
    expect(files.map((f) => f.path)).toEqual([...secrets, "ok.txt"]);
    for (const f of files.slice(0, -1)) {
      expect(f).toEqual({ path: f.path, status: "added", additions: 0, deletions: 0, hunks: [], untracked: true, secretOmitted: true });
    }
    // The spied file functions saw only `ok.txt`: nothing else was opened, listed or resolved.
    expect(touched().every((p) => p.endsWith("ok.txt"))).toBe(true);
    expect(JSON.stringify(files)).not.toContain(SECRET_MARKER);
  });

  it("does not open a Secret file named in files either", async () => {
    const root = makeRoot();
    write(root, ".env", `${SECRET_MARKER}\n`);
    const { files } = await readUntracked(root, [".env"], { named: [".env"] });
    expect(files[0]).toMatchObject({ secretOmitted: true });
    expect(touched()).toEqual([]);
  });

  it("lists an unnamed Lockfile with unknown counts and never opens it", async () => {
    const root = makeRoot();
    write(root, "package-lock.json", '{"lock":true}\n');
    write(root, "web/yarn.lock", "# lock\n");
    write(root, "pnpm-lock.yaml", "x\n");
    write(root, "bun.lockb", Buffer.from([1, 2, 3]));
    write(root, "npm-shrinkwrap.json", "{}\n");
    const names = ["package-lock.json", "web/yarn.lock", "pnpm-lock.yaml", "bun.lockb", "npm-shrinkwrap.json"];
    const { files } = await readUntracked(root, names);
    for (const f of files) {
      expect(f).toMatchObject({ status: "added", untracked: true, lockfile: true, countsUnknown: true, additions: 0, deletions: 0, hunks: [] });
    }
    expect(touched()).toEqual([]);
  });

  it("reads a named Lockfile like any other file", async () => {
    const root = makeRoot();
    write(root, "package-lock.json", "{\n}\n");
    write(root, "other/yarn.lock", "y\n");
    const { files } = await readUntracked(root, ["package-lock.json", "other/yarn.lock"], { named: ["package-lock.json"] });
    expect(files[0]).toMatchObject({ path: "package-lock.json", additions: 2 });
    expect(files[0]!.lockfile).toBeUndefined();
    expect(files[0]!.countsUnknown).toBeUndefined();
    expect(files[1]).toMatchObject({ path: "other/yarn.lock", lockfile: true, countsUnknown: true });
  });
});

describe("readUntracked: paths that leave the Repo, links and odd files", () => {
  it("skips unsafe paths with a warning and no file access", async () => {
    const root = makeRoot();
    const outside = path.join(path.dirname(root), "outside.txt");
    const bad = ["../outside.txt", "a/../../outside.txt", outside, "C:\\Windows\\win.ini", "\\\\server\\share\\x", "/etc/passwd", "a\\b.txt", "a/./b.txt".replace("./", "/"), "", "x\0y"];
    const { files, warnings } = await readUntracked(root, bad);
    expect(files).toEqual([]);
    expect(warnings).toHaveLength(bad.length);
    expect(touched()).toEqual([]);
    for (const w of warnings) expect(w).not.toContain("outside.txt"); // the path text is not echoed
  });

  it("does not follow a symbolic link: it is listed with its target path", async () => {
    const root = makeRoot();
    const outsideDir = makeRoot();
    write(outsideDir, "target.txt", "OUTSIDE-CONTENT\n");
    try {
      symlinkSync(path.join(outsideDir, "target.txt"), path.join(root, "link.txt"), "file");
    } catch {
      return; // links cannot be made here (no privilege): nothing to check
    }
    const { files } = await readUntracked(root, ["link.txt"]);
    expect(files).toEqual([
      { path: "link.txt", status: "added", additions: 0, deletions: 0, hunks: [], untracked: true, symlink: { target: path.join(outsideDir, "target.txt") } },
    ]);
    expect(vi.mocked(readFile)).not.toHaveBeenCalled(); // the target was never read
    expect(vi.mocked(open)).not.toHaveBeenCalled();
  });

  it("treats whatever lstat reports as a link as a link, even where real file links cannot be made", async () => {
    const root = makeRoot();
    write(root, "link.txt", "REAL-FILE-CONTENT\n");
    vi.mocked(lstat).mockImplementationOnce((async () => ({
      isSymbolicLink: () => true,
      isFile: () => false,
      size: 10,
    })) as unknown as typeof lstat);
    vi.mocked(readlink).mockImplementationOnce((async () => "../elsewhere/target") as unknown as typeof readlink);
    const { files } = await readUntracked(root, ["link.txt"]);
    expect(files).toEqual([
      { path: "link.txt", status: "added", additions: 0, deletions: 0, hunks: [], untracked: true, symlink: { target: "../elsewhere/target" } },
    ]);
    expect(vi.mocked(readFile)).not.toHaveBeenCalled();
    expect(vi.mocked(open)).not.toHaveBeenCalled();
    expect(vi.mocked(realpath)).not.toHaveBeenCalled();
  });

  it("lists a folder link as a link, and skips a file reached through a folder link that leaves the Repo", async () => {
    const root = makeRoot();
    const outsideDir = makeRoot();
    write(outsideDir, "secret.txt", "OUTSIDE-CONTENT\n");
    try {
      symlinkSync(outsideDir, path.join(root, "linkdir"), "junction");
    } catch {
      return;
    }
    const direct = await readUntracked(root, ["linkdir"]);
    expect(direct.files[0]).toMatchObject({ path: "linkdir", symlink: { target: expect.any(String) } });
    vi.mocked(readFile).mockClear();
    vi.mocked(open).mockClear();
    const through = await readUntracked(root, ["linkdir/secret.txt"]);
    expect(through.files).toEqual([]);
    expect(through.warnings).toEqual(["linkdir/secret.txt resolves outside the Repo and was not read"]);
    expect(vi.mocked(readFile)).not.toHaveBeenCalled();
    expect(vi.mocked(open)).not.toHaveBeenCalled();
  });

  it("rejects a parent link swapped outside the Repo after validation", async () => {
    const root = makeRoot();
    const insideDir = makeRoot();
    const outsideDir = makeRoot();
    write(insideDir, "secret.txt", "INSIDE\n");
    const MARKER = "OUTSIDE-MARKER-7c1d9e";
    write(outsideDir, "secret.txt", `${MARKER}\n`);
    try {
      symlinkSync(insideDir, path.join(root, "linkdir"), "junction");
    } catch {
      return; // links cannot be made here (no privilege): nothing to check
    }
    // Validation sees the inside target; the swap happens before the open.
    vi.mocked(realpath).mockImplementationOnce((async (p: string) => {
      const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      const validated = await actual.realpath(p);
      rmSync(path.join(root, "linkdir"), { recursive: true, force: true });
      symlinkSync(outsideDir, path.join(root, "linkdir"), "junction");
      return validated; // stale: the check below must still reject the opened file
    }) as unknown as typeof realpath);
    const { files, warnings } = await readUntracked(root, ["linkdir/secret.txt"]);
    expect(files).toEqual([]);
    expect(warnings).toEqual(["linkdir/secret.txt resolves outside the Repo and was not read"]);
    expect(JSON.stringify(files)).not.toContain(MARKER);
  });

  it("skips a nested repository folder, a folder and a missing file with a warning each", async () => {
    const root = makeRoot();
    mkdirSync(path.join(root, "nested"));
    mkdirSync(path.join(root, "folder"));
    const { files, warnings } = await readUntracked(root, ["nested/", "folder", "gone.txt"]);
    expect(files).toEqual([]);
    expect(warnings).toEqual([
      "nested/ is a nested git repository and was not read",
      "folder is not a regular file and was not read",
      "gone.txt could not be read and was skipped",
    ]);
  });

  it("keeps going after one unreadable file", async () => {
    const root = makeRoot();
    write(root, "b.txt", "b\n");
    const { files, warnings } = await readUntracked(root, ["a-missing.txt", "b.txt"]);
    expect(files.map((f) => f.path)).toEqual(["b.txt"]);
    expect(warnings).toHaveLength(1);
  });
});

describe("readUntracked: abort", () => {
  it("throws HadesAbortError for an aborted signal before touching any file", async () => {
    const root = makeRoot();
    write(root, "a.txt", "a\n");
    const controller = new AbortController();
    controller.abort();
    await expect(readUntracked(root, ["a.txt"], { signal: controller.signal })).rejects.toBeInstanceOf(HadesAbortError);
    expect(touched()).toEqual([]);
  });

  it("stops between files when aborted part-way", async () => {
    const root = makeRoot();
    write(root, "a.txt", "a\n");
    write(root, "b.txt", "b\n");
    const controller = new AbortController();
    vi.mocked(open).mockImplementationOnce(async (...args: Parameters<typeof open>) => {
      controller.abort();
      return (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).open(...args);
    });
    await expect(readUntracked(root, ["a.txt", "b.txt"], { signal: controller.signal })).rejects.toBeInstanceOf(HadesAbortError);
    expect(vi.mocked(open).mock.calls.map((c) => String(c[0]))).toEqual([path.join(root, "a.txt")]);
  });
});
