import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function connect(server: McpServer): Promise<Client> {
  const client = new Client({ name: "spike-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

describe("sdk spike", () => {
  it("import paths resolve", () => {
    // Design 1.1: confirm these exact import paths work. StdioServerTransport is
    // only referenced, never constructed here (constructing binds real stdio).
    expect(typeof McpServer).toBe("function");
    expect(typeof StdioServerTransport).toBe("function");
    expect(typeof InMemoryTransport.createLinkedPair).toBe("function");
    expect(typeof Client).toBe("function");
  });

  it("strict zod object inputSchema; unknown field rejected; outputSchema + structuredContent", async () => {
    let calls = 0;
    const server = new McpServer({ name: "spike", version: "0.0.0" });
    server.registerTool(
      "echo",
      {
        description: "spike echo",
        inputSchema: z.strictObject({ word: z.string() }),
        outputSchema: z.object({ echoed: z.string() }),
      },
      async ({ word }) => {
        calls += 1;
        return {
          content: [{ type: "text" as const, text: word }],
          structuredContent: { echoed: word },
        };
      },
    );
    const client = await connect(server);

    const ok = await client.callTool({ name: "echo", arguments: { word: "hello" } });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent).toEqual({ echoed: "hello" });
    expect(calls).toBe(1);

    // Unknown field: strict schema fails SDK input validation, which the SDK
    // turns into a tool error result (engine must never be called).
    const bad = await client.callTool({
      name: "echo",
      arguments: { word: "hello", extra: 1 },
    });
    expect(bad.isError).toBe(true);
    expect(calls).toBe(1);

    await client.close();
    await server.close();
  });

  it("progress notifications reach the client onprogress handler", async () => {
    const server = new McpServer({ name: "spike", version: "0.0.0" });
    server.registerTool(
      "tick",
      {
        description: "spike progress",
        inputSchema: z.strictObject({}),
        outputSchema: z.object({ done: z.boolean() }),
      },
      async (_args, extra) => {
        const token = extra._meta?.progressToken;
        if (token === undefined) throw new Error("no progress token");
        for (let i = 1; i <= 3; i += 1) {
          await extra.sendNotification({
            method: "notifications/progress",
            params: { progressToken: token, progress: i, total: 3 },
          });
        }
        return {
          content: [{ type: "text" as const, text: "done" }],
          structuredContent: { done: true },
        };
      },
    );
    const client = await connect(server);

    const seen: Array<{ progress?: unknown; total?: unknown }> = [];
    const result = await client.callTool({ name: "tick", arguments: {} }, undefined, {
      onprogress: (p) => {
        seen.push({ progress: p.progress, total: p.total });
      },
    });
    expect(result.isError).toBeFalsy();
    expect(seen).toEqual([
      { progress: 1, total: 3 },
      { progress: 2, total: 3 },
      { progress: 3, total: 3 },
    ]);

    await client.close();
    await server.close();
  });

  it("client abort fires the tool extra.signal and rejects the call", async () => {
    let signalFired = false;
    let handlerSettled!: () => void;
    const handlerDone = new Promise<void>((resolve) => {
      handlerSettled = resolve;
    });
    const server = new McpServer({ name: "spike", version: "0.0.0" });
    server.registerTool(
      "long",
      {
        description: "spike cancel",
        inputSchema: z.strictObject({}),
      },
      async (_args, extra) => {
        await new Promise<void>((resolve) => {
          if (extra.signal.aborted) return resolve();
          extra.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        signalFired = extra.signal.aborted;
        handlerSettled();
        return { content: [{ type: "text" as const, text: "cancelled" }] };
      },
    );
    const client = await connect(server);

    const controller = new AbortController();
    const pending = client.callTool({ name: "long", arguments: {} }, undefined, {
      signal: controller.signal,
    });
    await sleep(200);
    controller.abort();
    await expect(pending).rejects.toThrow();
    await handlerDone;
    expect(signalFired).toBe(true);

    await client.close();
    await server.close();
  });

  it("resetTimeoutOnProgress lets a slow tool with progress outlive the client timeout", async () => {
    const server = new McpServer({ name: "spike", version: "0.0.0" });
    server.registerTool(
      "slow",
      {
        description: "spike 3s tool with progress every 500ms",
        inputSchema: z.strictObject({}),
        outputSchema: z.object({ done: z.boolean() }),
      },
      async (_args, extra) => {
        const token = extra._meta?.progressToken;
        for (let i = 1; i <= 6; i += 1) {
          await sleep(500);
          if (token !== undefined) {
            await extra.sendNotification({
              method: "notifications/progress",
              params: { progressToken: token, progress: i, total: 6 },
            });
          }
        }
        return {
          content: [{ type: "text" as const, text: "done" }],
          structuredContent: { done: true },
        };
      },
    );
    const client = await connect(server);

    // Control: a 1s timeout with no progress reset fires on the 3s tool.
    await expect(
      client.callTool({ name: "slow", arguments: {} }, undefined, { timeout: 1000 }),
    ).rejects.toThrow();

    // With progress resetting the timeout, the same 3s tool succeeds.
    const ok = await client.callTool({ name: "slow", arguments: {} }, undefined, {
      timeout: 1000,
      resetTimeoutOnProgress: true,
      onprogress: () => {},
    });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent).toEqual({ done: true });

    await client.close();
    await server.close();
  });
});
