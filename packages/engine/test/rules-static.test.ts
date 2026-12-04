import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { rulePackDir } from "../src/runners/rule-pack.js";

const JS_DIR = path.join(rulePackDir(), "javascript");

function readRuleFiles(): { name: string; text: string }[] {
  const entries = readdirSync(JS_DIR, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".yaml"))
    .map((e) => e.name)
    .sort();
  return entries.map((name) => ({
    name,
    text: readFileSync(path.join(JS_DIR, name), "utf8"),
  }));
}

describe("rule pack static checks", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("holds 20 unique hades.js rules with CWE, source links and no registry refs", () => {
    const files = readRuleFiles();
    expect(files).toHaveLength(20);

    const ids = new Set<string>();
    for (const { name, text } of files) {
      // One rule per file; the file name matches the rule id.
      const base = name.replace(/\.yaml$/, "");
      const idMatch = /id:\s*hades\.js\.([A-Za-z0-9-]+)/.exec(text);
      expect(idMatch, `${name} has an id`).toBeDefined();
      const id = `hades.js.${idMatch![1]}`;
      expect(base, `${name} file name matches its id`).toBe(idMatch![1]);
      expect(/^hades\.js\.[a-z0-9-]+$/.test(id), `${name} id pattern`).toBe(true);
      expect(ids.has(id), `${id} is unique`).toBe(false);
      ids.add(id);

      expect(/languages:\s*\[javascript,\s*typescript\]/.test(text), `${name} languages`).toBe(true);
      expect(/severity:\s*(ERROR|WARNING|INFO)/.test(text), `${name} severity`).toBe(true);
      expect(/message:\s*>-/.test(text), `${name} message`).toBe(true);
      expect(/author:\s*hades/.test(text), `${name} author`).toBe(true);
      expect(/rule-version:\s*1/.test(text), `${name} rule-version`).toBe(true);

      const cweMatch = /CWE-(\d+)/.exec(text);
      expect(cweMatch, `${name} names a CWE`).toBeDefined();

      const hasSourceLink =
        text.includes("cwe.mitre.org") || text.includes("owasp.org");
      expect(hasSourceLink, `${name} links cwe.mitre.org or owasp.org`).toBe(true);

      expect(text, `${name} no semgrep.dev`).not.toContain("semgrep.dev");
      expect(text, `${name} no semgrep-rules`).not.toContain("semgrep-rules");
      expect(text.toLowerCase(), `${name} no registry config`).not.toContain("registry");

      // A plain (unquoted) YAML scalar cannot hold `: `; quote such patterns.
      for (const [index, line] of text.split(/\r?\n/).entries()) {
        const plain = /^\s*- pattern:\s+([^'"|>].*)$/.exec(line);
        if (plain) {
          expect(plain[1]!.includes(": "), `${name}:${index + 1} unquoted ': ' in a pattern`).toBe(false);
        }
      }
    }

    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
