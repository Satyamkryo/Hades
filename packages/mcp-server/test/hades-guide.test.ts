import { execFile } from "node:child_process";
import { copyFileSync, mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { KNOWN_GUIDES } from "../src/guides.js";
import { connect } from "./helpers/client.js";
import { setupCleanEnv } from "./helpers/env.js";

setupCleanEnv();

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, "..");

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

function skillsWith(names: string[]): string {
  const dir = tempDir("hades-skills-");
  for (const name of names) {
    const full = path.join(dir, name, "SKILL.md");
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, `# ${name}\nbody\n`);
  }
  return dir;
}

describe("hades_guide", () => {
  it("returns the judgment guide from the repo skills folder", async () => {
    const { client, close } = await connect({ skillsDir: path.resolve(pkgDir, "..", "..", "skills") });
    try {
      const result = await client.callTool({ name: "hades_guide", arguments: { name: "judgment" } });
      const data = result.structuredContent as { available: boolean; text: string; known: string[] };
      expect(data.available).toBe(true);
      expect(data.known).toEqual(["judgment", "explain-line", "history-question", "summon-and-guard", "warding", "archive", "cerberus"]);
      expect(data.text).toContain("submit_omens");
      expect(data.text).toContain("Known gap");
    } finally {
      await close();
    }
  });
  it("returns the file for each known name", async () => {
    const skillsDir = skillsWith([...KNOWN_GUIDES]);
    const { client, close } = await connect({ skillsDir });
    try {
      for (const name of KNOWN_GUIDES) {
        const result = await client.callTool({ name: "hades_guide", arguments: { name } });
        expect(result.isError).toBeFalsy();
        const data = result.structuredContent as { name: string; available: boolean; text: string };
        expect(data).toMatchObject({ name, available: true });
        expect(data.text).toContain(`# ${name}`);
      }
    } finally {
      await close();
    }
  });

  it("reports a known name without a file as unavailable", async () => {
    const skillsDir = skillsWith(["judgment"]);
    const { client, close } = await connect({ skillsDir });
    try {
      const result = await client.callTool({
        name: "hades_guide",
        arguments: { name: "explain-line" },
      });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as {
        name: string;
        available: boolean;
        known: string[];
      };
      expect(data).toEqual({
        name: "explain-line",
        available: false,
        text: "This guide has not been written yet; continue without it.",
        known: [...KNOWN_GUIDES],
      });
      expect(JSON.stringify(result.content)).toContain("This guide has not been written yet; continue without it.");
    } finally {
      await close();
    }
  });

  it.each([["unknown"], ["../x"], ["__proto__"], ["constructor"]])(
    "treats %s as an unknown guide",
    async (name) => {
      const skillsDir = skillsWith([...KNOWN_GUIDES]);
      const { client, close } = await connect({ skillsDir });
      try {
        const result = await client.callTool({ name: "hades_guide", arguments: { name } });
        expect(result.isError).toBeFalsy();
        const data = result.structuredContent as {
          name: string;
          available: boolean;
          known: string[];
        };
        expect(data.available).toBe(false);
        expect(data.known).toEqual([...KNOWN_GUIDES]);
      } finally {
        await close();
      }
    },
  );

  it("builds with no skills folder and creates an empty dist/skills", async () => {
    // Copy the script into a throwaway layout (<root>/packages/x/scripts) with
    // no <root>/skills, so the real checkout and its build output stay untouched.
    const root = tempDir("hades-copy-skills-");
    const scriptsDir = path.join(root, "packages", "x", "scripts");
    mkdirSync(scriptsDir, { recursive: true });
    const script = path.join(scriptsDir, "copy-skills.mjs");
    copyFileSync(path.join(pkgDir, "scripts", "copy-skills.mjs"), script);
    await new Promise<void>((resolve, reject) => {
      execFile(process.execPath, [script], (error) => (error ? reject(error) : resolve()));
    });
    const dist = path.join(root, "packages", "x", "dist", "skills");
    expect(statSync(dist).isDirectory()).toBe(true);
    expect(readdirSync(dist)).toEqual([]);
  });
});
