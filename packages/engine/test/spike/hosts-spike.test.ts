// Spike for the git-hosts spec (task 1): file moves and manual redirects on Windows.
// Everything happens in the OS temp directory; nothing touches the repo or ~/.hades.
import { constants } from "node:fs";
import {
  copyFile,
  link,
  mkdtemp,
  readFile,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// A fixed time well in the past, whole seconds so every file system stores it exactly.
const PAST = new Date("2020-01-02T03:04:05.000Z");
const OTHER_PAST = new Date("2021-06-07T08:09:10.000Z");

describe("hosts spike", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "hades-spike-hosts-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("link rejects with EEXIST when the destination exists and both files stay unchanged", async () => {
    const a = join(dir, "a.json");
    const b = join(dir, "b.json");
    await writeFile(a, "bytes of a");
    await writeFile(b, "bytes of b");
    await utimes(a, PAST, PAST);
    await utimes(b, OTHER_PAST, OTHER_PAST);

    await expect(link(a, b)).rejects.toMatchObject({ code: "EEXIST" });

    expect(await readFile(a, "utf8")).toBe("bytes of a");
    expect(await readFile(b, "utf8")).toBe("bytes of b");
    expect((await stat(a)).mtimeMs).toBe(PAST.getTime());
    expect((await stat(b)).mtimeMs).toBe(OTHER_PAST.getTime());
  });

  it("link then unlink keeps a fixed past mtime", async () => {
    const a = join(dir, "a.json");
    const b = join(dir, "b.json");
    await writeFile(a, "moved bytes");
    await utimes(a, PAST, PAST);

    await link(a, b);
    await unlink(a);

    expect(await readFile(b, "utf8")).toBe("moved bytes");
    expect((await stat(b)).mtimeMs).toBe(PAST.getTime());
    await expect(stat(a)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("copyFile with COPYFILE_EXCL plus utimes keeps the mtime, and refuses an existing destination", async () => {
    const a = join(dir, "a.json");
    const b = join(dir, "b.json");
    const c = join(dir, "c.json");
    await writeFile(a, "copied bytes");
    await utimes(a, PAST, PAST);

    await copyFile(a, b, constants.COPYFILE_EXCL);
    await utimes(b, PAST, PAST);
    expect(await readFile(b, "utf8")).toBe("copied bytes");
    expect((await stat(b)).mtimeMs).toBe(PAST.getTime());

    await writeFile(c, "existing");
    await expect(copyFile(a, c, constants.COPYFILE_EXCL)).rejects.toMatchObject({
      code: "EEXIST",
    });
    expect(await readFile(c, "utf8")).toBe("existing");
  });

  it("fetch with redirect manual returns the 301 status and its Location header", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(301, { Location: "/next" });
      res.end();
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/start`, { redirect: "manual" });
      expect(res.status).toBe(301);
      expect(res.headers.get("location")).toBe("/next");
      await res.arrayBuffer();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
