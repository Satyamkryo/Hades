import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chooseLlm } from "../src/resurrect.js";
import { createFakeLlm } from "./helpers/fake-llm.js";

const VARS = ["HADES_LLM_BASE_URL", "HADES_LLM_API_KEY", "HADES_LLM_MODEL"];
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  saved.clear();
  for (const v of VARS) {
    saved.set(v, process.env[v]);
    delete process.env[v];
  }
});

afterEach(() => {
  for (const v of VARS) {
    const value = saved.get(v);
    if (value === undefined) delete process.env[v];
    else process.env[v] = value;
  }
});

function setEnv(vars: Record<string, string>): void {
  for (const v of VARS) delete process.env[v];
  for (const [k, value] of Object.entries(vars)) process.env[k] = value;
}

describe("chooseLlm", () => {
  it("uses an injected client without touching the environment", () => {
    const llm = createFakeLlm([]);
    const choice = chooseLlm({ llm }, process.env);
    expect(choice).toEqual({ kind: "llm", client: llm });
  });

  it("uses no LLM when every variable is blank, with no warning", () => {
    setEnv({ HADES_LLM_BASE_URL: "  ", HADES_LLM_API_KEY: "", HADES_LLM_MODEL: "   " });
    expect(chooseLlm({}, process.env)).toEqual({ kind: "none" });
  });

  it("creates a client when every variable is set", () => {
    setEnv({ HADES_LLM_BASE_URL: "http://localhost:9", HADES_LLM_API_KEY: "k", HADES_LLM_MODEL: "m" });
    const choice = chooseLlm({}, process.env);
    expect(choice.kind).toBe("llm");
  });

  it("treats an explicit null client as no LLM, with no warning", () => {
    setEnv({ HADES_LLM_BASE_URL: "http://localhost:9", HADES_LLM_API_KEY: "k", HADES_LLM_MODEL: "m" });
    expect(chooseLlm({ llm: null }, process.env)).toEqual({ kind: "none" });
  });

  it("warns naming the missing variables when partly configured", () => {
    setEnv({ HADES_LLM_BASE_URL: "http://localhost:9" });
    const choice = chooseLlm({}, process.env);
    expect(choice.kind).toBe("none");
    if (choice.kind === "none") {
      expect(choice.warning).toContain("HADES_LLM_API_KEY");
      expect(choice.warning).toContain("HADES_LLM_MODEL");
      expect(choice.warning).not.toContain("HADES_LLM_BASE_URL");
    }
  });
});

describe("chooseLlm timeout", () => {
  async function withSlowServer(delayMs: number, run: (url: string) => Promise<void>): Promise<void> {
    const server = createServer((_req, res) => {
      setTimeout(() => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
      }, delayMs);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("builds the client with the given timeout instead of the 30 s default", async () => {
    await withSlowServer(300, async (url) => {
      setEnv({ HADES_LLM_BASE_URL: url, HADES_LLM_API_KEY: "k", HADES_LLM_MODEL: "m" });
      const short = chooseLlm({}, process.env, undefined, 100);
      const long = chooseLlm({}, process.env, undefined, 5_000);
      if (short.kind !== "llm" || long.kind !== "llm") throw new Error("expected clients");
      await expect(short.client.complete("s", "u")).rejects.toThrow(/timed out/);
      await expect(long.client.complete("s", "u")).resolves.toBe("{}");
    });
  });
});
