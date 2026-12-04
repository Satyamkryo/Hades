import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadAsset } from "../src/external-tools/fetch-asset.js";

const dirs: string[] = [];

function tempDir(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "hades-fetch-"));
  dirs.push(d);
  return d;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function binaryResponse(body: Uint8Array, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body as BodyInit, { status, headers });
}

function redirectResponse(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}

describe("downloadAsset", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("global fetch must not be called"));
  });
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("follows one redirect to an allowed host and writes the file with the pinned hash", async () => {
    const dir = tempDir();
    const part = path.join(dir, "tool.part");
    const bytes = new TextEncoder().encode("fake-scanner-bytes");
    const asset = { size: bytes.length, sha256: sha256(bytes) };
    const calls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      calls.push(url);
      if (url === "https://github.com/o/r/releases/download/v1/tool.zip") {
        return redirectResponse("https://release-assets.githubusercontent.com/f/tool.zip");
      }
      return binaryResponse(bytes, 200, { "content-length": String(bytes.length) });
    }) as typeof fetch;
    const seen: [number, number][] = [];
    const result = await downloadAsset("https://github.com/o/r/releases/download/v1/tool.zip", asset, part, {
      fetch: fakeFetch,
      onBytes: (b, t) => void seen.push([b, t]),
    });
    expect(result).toEqual({ ok: true, bytes: bytes.length });
    expect(calls).toEqual([
      "https://github.com/o/r/releases/download/v1/tool.zip",
      "https://release-assets.githubusercontent.com/f/tool.zip",
    ]);
    expect(await readFile(part, "utf8")).toBe("fake-scanner-bytes");
  });

  it("a SHA-256 mismatch gives checksum and leaves no .part file", async () => {
    const dir = tempDir();
    const part = path.join(dir, "tool.part");
    const bytes = new TextEncoder().encode("other-bytes");
    const asset = { size: bytes.length, sha256: "0".repeat(64) };
    const fakeFetch = (async () => binaryResponse(bytes, 200)) as typeof fetch;
    const result = await downloadAsset("https://github.com/o/r/releases/download/v1/tool.zip", asset, part, {
      fetch: fakeFetch,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("checksum");
    expect(existsSync(part)).toBe(false);
  });

  it("a redirect to a host that is not allowed is refused without requesting it", async () => {
    const dir = tempDir();
    const part = path.join(dir, "tool.part");
    const bytes = new TextEncoder().encode("x");
    const asset = { size: bytes.length, sha256: sha256(bytes) };
    const calls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      calls.push(url);
      if (url === "https://github.com/o/r/releases/download/v1/tool.zip") {
        return redirectResponse("https://evil.example.com/tool.zip");
      }
      return binaryResponse(bytes, 200);
    }) as typeof fetch;
    const result = await downloadAsset("https://github.com/o/r/releases/download/v1/tool.zip", asset, part, {
      fetch: fakeFetch,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("downloadFailed");
      expect(result.message).toContain("evil.example.com");
    }
    expect(calls).toEqual(["https://github.com/o/r/releases/download/v1/tool.zip"]);
    expect(existsSync(part)).toBe(false);
  });
});
