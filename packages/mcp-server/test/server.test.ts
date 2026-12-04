import { HadesAbortError, HadesConfigError } from "@hades/engine";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { INSTRUCTIONS } from "../src/instructions.js";
import { createHadesServer } from "../src/server.js";
import { BusyError, defineTool, mapError } from "../src/tool-kit.js";
import { connect } from "./helpers/client.js";
import { setupCleanEnv } from "./helpers/env.js";

setupCleanEnv();

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop()!;
    await close().catch(() => undefined);
  }
  vi.restoreAllMocks();
});

function track<T extends { close: () => Promise<void> }>(value: T): T {
  closers.push(() => value.close());
  return value;
}

describe("instructions", () => {
  it("is one exported constant under 1500 chars", () => {
    expect(typeof INSTRUCTIONS).toBe("string");
    expect(INSTRUCTIONS.length).toBeGreaterThan(0);
    expect(INSTRUCTIONS.length).toBeLessThan(1500);
  });

  it("includes the Labels sentence", () => {
    expect(INSTRUCTIONS).toContain(
      "Labels: escaped = Escaped soul (tests miss the old bug), buried = Buried (tests catch it), lost = Lost (the run could not decide).",
    );
    expect(INSTRUCTIONS).toContain("summarise the findings for the user. Labels:");
    expect(INSTRUCTIONS.length).toBeLessThan(1500);
  });

  it("is sent on initialize", async () => {
    const { client, close } = track(await connect());
    expect(client.getInstructions()).toBe(INSTRUCTIONS);
    await close();
    closers.pop();
  });
});

describe("mapError", () => {
  it("maps every branch", () => {
    expect(mapError(new HadesConfigError("bad repo"))).toBe("bad repo");
    expect(mapError(new BusyError("already running"))).toBe("already running");
    expect(mapError(new HadesAbortError())).toBe("Summoning was cancelled");
    const abort = new Error("aborted");
    abort.name = "AbortError";
    expect(mapError(abort)).toBe("Summoning was cancelled");
    expect(mapError(new Error("boom"))).toBe("Hades failed: boom");
  });

  it("maps a thrown non-Error without a stack", () => {
    expect(mapError("oops")).toBe("Hades failed: oops");
    expect(mapError("oops")).not.toContain("at ");
    expect(mapError(undefined)).toBe("Hades failed: undefined");
  });
});

describe("defineTool wrapper", () => {
  function toolServer(onRun: (calls: number) => Promise<{ data: { ok: boolean }; summary: string }>) {
    const { server } = createHadesServer();
    let calls = 0;
    defineTool(
      server,
      {
        name: "probe",
        description: "probe tool",
        input: z.strictObject({}),
        output: z.object({ ok: z.boolean() }),
        annotations: { readOnlyHint: true },
        run: async () => {
          calls += 1;
          return onRun(calls);
        },
      },
      {},
    );
    return server;
  }

  async function callProbe(server: McpServer) {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const client = new Client({ name: "probe-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    closers.push(async () => {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    });
    return client.callTool({ name: "probe", arguments: {} });
  }

  it("returns redacted text and structured content", async () => {
    process.env["HADES_LLM_API_KEY"] = "key-secret-1";
    const server = toolServer(async () => ({
      data: { ok: true },
      summary: "done key-secret-1",
    }));
    const result = await callProbe(server);
    expect(result.isError).toBeFalsy();
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    expect(text).toBe("done ***");
    expect(JSON.stringify(result.structuredContent)).not.toContain("key-secret-1");
    delete process.env["HADES_LLM_API_KEY"];
  });

  it("turns a thrown non-Error into isError and keeps working", async () => {
    let calls = 0;
    const { server } = createHadesServer();
    defineTool(
      server,
      {
        name: "flaky",
        description: "flaky tool",
        input: z.strictObject({}),
        output: z.object({ ok: z.boolean() }),
        annotations: { readOnlyHint: true },
        run: async () => {
          calls += 1;
          if (calls === 1) throw "oops-string";
          return { data: { ok: true }, summary: "recovered" };
        },
      },
      {},
    );
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const client = new Client({ name: "flaky-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    closers.push(async () => {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    });

    const first = await client.callTool({ name: "flaky", arguments: {} });
    expect(first.isError).toBe(true);
    expect((first.content as Array<{ text: string }>)[0]!.text).toBe("Hades failed: oops-string");

    const second = await client.callTool({ name: "flaky", arguments: {} });
    expect(second.isError).toBeFalsy();
    expect((second.content as Array<{ text: string }>)[0]!.text).toBe("recovered");
    expect(calls).toBe(2);
  });

  it("redacts the Enterprise token from error text", async () => {
    process.env["HADES_GITHUB_ENTERPRISE_TOKEN"] = "ghe-secret-3";
    const server = toolServer(async () => {
      throw new HadesConfigError("bad ghe-secret-3 repo");
    });
    const result = await callProbe(server);
    expect((result.content as Array<{ text: string }>)[0]!.text).toBe("bad *** repo");
    delete process.env["HADES_GITHUB_ENTERPRISE_TOKEN"];
  });
  it("redacts secrets from error text", async () => {
    process.env["GITHUB_TOKEN"] = "gh-secret-2";
    const server = toolServer(async () => {
      throw new HadesConfigError("bad gh-secret-2 repo");
    });
    const result = await callProbe(server);
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    expect(text).toBe("bad *** repo");
    expect(text).not.toContain("gh-secret-2");
    delete process.env["GITHUB_TOKEN"];
  });
});
