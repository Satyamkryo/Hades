import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { opengrepArgs, parseOpengrepOutput } from "../src/runners/opengrep.js";
import { rulePackDir } from "../src/runners/rule-pack.js";

function readKnownRuleIds(): string[] {
  const dir = path.join(rulePackDir(), "javascript");
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => {
      const text = readFileSync(path.join(dir, f), "utf8");
      const m = /id:\s*(hades\.js\.[A-Za-z0-9-]+)/.exec(text);
      return m ? m[1]! : "";
    })
    .filter((id) => id !== "");
}

describe("opengrep runner", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("builds a local-config scan that never uses auto or a registry", () => {
    const args = opengrepArgs("C:\\pack", "C:\\snap\\out\\opengrep.json", "C:\\snap\\src");
    expect(args.slice(0, 2)).toEqual(["scan", "--config"]);
    expect(args).toContain("C:\\pack");
    expect(args).toContain("--json");
    expect(args).toContain("--disable-nosem");
    expect(args).toContain("--no-git-ignore");
    expect(args).toContain("--no-progress-bar");
    expect(args).toContain("--");
    expect(args[args.length - 1]).toBe("C:\\snap\\src");
    const joined = args.join(" ");
    expect(joined).not.toContain("auto");
    expect(joined).not.toContain("registry");
  });

  it("parses the recorded output into the bare Rule pack id", () => {
    const snap = path.join(os.tmpdir(), "hades-ward-test-snap").replace(/\\/g, "/");
    const dotted = snap.replace(/^[A-Za-z]:[\\/]/, "").replace(/[\\/]/g, ".");
    const raw = readFileSync(
      path.resolve(import.meta.dirname, "fixtures", "ward", "recorded", "opengrep-findings.json"),
      "utf8",
    )
      .split("__HADES_SPIKE_ROOT_DOTTED__").join(dotted)
      .split("__HADES_SPIKE_ROOT__").join(snap)
      .split("hades-spike.eval-call").join("hades.js.eval-non-literal");
    const knownRuleIds = readKnownRuleIds();
    expect(knownRuleIds).toContain("hades.js.eval-non-literal");
    const { findings, dropped, warnings } = parseOpengrepOutput(raw, { knownRuleIds });
    expect(dropped).toBe(0);
    expect(warnings).toEqual([]);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.ruleId).toBe("hades.js.eval-non-literal");
    expect(findings[0]!.scanner).toBe("opengrep");
    expect(findings[0]!.file).toContain("app.js");
    expect(findings[0]!.lines).not.toBeNull();
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("keeps valid results when an error type is an array", () => {
    const raw = JSON.stringify({
      results: [
        {
          check_id: "prefix.hades.js.eval-non-literal",
          path: "src/app.js",
          start: { line: 1 },
          end: { line: 2 },
          extra: { message: "eval", severity: "ERROR" },
        },
      ],
      errors: [{ type: ["PartialParsing", ["src/app.js"]], message: "partial" }],
    });
    const { findings, dropped, warnings } = parseOpengrepOutput(raw, {
      knownRuleIds: ["hades.js.eval-non-literal"],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.ruleId).toBe("hades.js.eval-non-literal");
    expect(dropped).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("PartialParsing");
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
