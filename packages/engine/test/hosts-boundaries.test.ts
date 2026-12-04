import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ENGINE = path.resolve(import.meta.dirname, "..");
const SRC = path.join(ENGINE, "src");

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : tsFiles(full);
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

const rel = (base: string, file: string): string => path.relative(base, file).split(path.sep).join("/");

describe("host boundaries", () => {
  // These files may name github.com only inside https://github.com/<owner>/<repo>/... URLs
  // (install hints and official release downloads).
  const GITHUB_URL_FILES = ["external-tools/manifest.ts", "runners/detect.ts"];

  it("mentions github.com in src/ only under hosts/", () => {
    const offenders = tsFiles(SRC)
      .filter((file) => !rel(SRC, file).startsWith("hosts/"))
      .filter((file) => !GITHUB_URL_FILES.includes(rel(SRC, file)))
      .filter((file) => readFileSync(file, "utf8").includes("github.com"))
      .map((file) => rel(SRC, file));
    expect(offenders).toEqual([]);
  });

  it("mentions github.com in the allowlisted files only inside https://github.com/<owner>/<repo>/ URLs", () => {
    // A path part is plain characters or one `${...}` (manifest.repo holds "owner/repo").
    const part = String.raw`(?:[\w.-]+|\$\{[\w.]+\})`;
    // After <owner>/<repo> comes a path ("/") or, in the install hints, an anchor ("#").
    const url = new RegExp(String.raw`https://github\.com/(?:${part}/${part}|\$\{[\w.]+\})[/#]`, "g");
    // The one bare host name allowed: the ALLOWED_DOWNLOAD_HOSTS entry in manifest.ts.
    const downloadHosts = /(export const ALLOWED_DOWNLOAD_HOSTS[^=]*=\s*\[[^\]]*?)"github\.com",/;
    for (const file of GITHUB_URL_FILES) {
      let text = readFileSync(path.join(SRC, file), "utf8");
      expect(text, file).toContain("github.com");
      if (file === "external-tools/manifest.ts") {
        expect(text, file).toMatch(downloadHosts);
        text = text.replace(downloadHosts, "$1");
      }
      const left = text.replace(url, "");
      const stray = left
        .split(/\r?\n/)
        .map((line, i) => ({ line: i + 1, text: line.trim() }))
        .filter((l) => l.text.includes("github.com"));
      expect(stray, file).toEqual([]);
    }
  });

  it("lets nothing outside hosts/ import hosts/github.ts, in the engine or the MCP server", () => {
    const roots = [SRC, path.join(ENGINE, "scripts"), path.resolve(ENGINE, "..", "mcp-server", "src")];
    const importsGithub = /from\s+["'][^"']*\/github(?:\.js)?["']/;
    const offenders = roots
      .flatMap((root) => tsFiles(root))
      .filter((file) => !file.startsWith(path.join(SRC, "hosts") + path.sep))
      .filter((file) => importsGithub.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(ENGINE, file).split(path.sep).join("/"));
    expect(offenders).toEqual([]);
  });

  it("lets only hosts/create.ts import hosts/github.ts inside hosts/", () => {
    const users = tsFiles(path.join(SRC, "hosts"))
      .filter((file) => /from\s+["']\.\/github\.js["']/.test(readFileSync(file, "utf8")))
      .map((file) => rel(SRC, file))
      .sort();
    expect(users).toEqual(["hosts/create.ts"]);
  });

  it("has no write method or non-GET request in the host code", () => {
    const text = tsFiles(path.join(SRC, "hosts"))
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    expect(text).not.toMatch(/method:\s*["'](?!GET["'])[A-Z]+["']/i);
    expect(text).not.toMatch(/\b(postReview|createReview|postComment|createComment)\b/);
  });
});
