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
  it("mentions github.com in src/ only under hosts/", () => {
    const offenders = tsFiles(SRC)
      .filter((file) => !rel(SRC, file).startsWith("hosts/"))
      .filter((file) => readFileSync(file, "utf8").includes("github.com"))
      .map((file) => rel(SRC, file));
    expect(offenders).toEqual([]);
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
