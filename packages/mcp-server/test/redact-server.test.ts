import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { GitError } from "../../engine/src/errors.js";
import { makeSecretRedactor } from "@hades/engine";
import { createHadesServer } from "../src/server.js";
import { defineTool } from "../src/tool-kit.js";
import { log } from "../src/log.js";
import { redactDeep } from "../src/redact.js";
import { setupCleanEnv } from "./helpers/env.js";

setupCleanEnv();

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env["GITHUB_TOKEN"];
});

/** A throwaway tool on its own server for white-box redaction checks. */
async function connectProbe(
  run: () => Promise<string>,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const { server } = createHadesServer();
  defineTool(
    server,
    {
      name: "probe",
      description: "probe",
      input: z.strictObject({}),
      output: z.object({ ok: z.boolean() }),
      annotations: { readOnlyHint: true },
      run: async () => {
        const out = await run();
        return { data: { ok: true }, summary: out };
      },
    },
    {},
  );
  const client = new Client({ name: "probe-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("redact switch on the Server (Requirement 15.1.4)", () => {
  it("masks a Google API key format in the tool error text and the stderr log", async () => {
    // Google keys are only known to the Shared helper (old exact-only redaction missed them).
    const google = ["AI", "za"].join("") + "A".repeat(35);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true as never);
    const { client, close } = await connectProbe(async () => {
      throw new GitError("git log -- boom", 128, `fatal: hung up on ${google}`);
    });
    try {
      const result = await client.callTool({ name: "probe", arguments: {} });
      expect(result.isError).toBe(true);
      const blob = JSON.stringify(result);
      expect(blob).not.toContain(google);
      expect(blob).toContain("***");
      const logged = errSpy.mock.calls.map((call) => String(call[0])).join("\n");
      expect(logged).toContain("probe failed");
      expect(logged).not.toContain(google);
    } finally {
      await close();
    }
  });

  it("redactDeep applies the helper to every string and log masks formats", () => {
    const google = ["AI", "za"].join("") + "B".repeat(35);
    const out = redactDeep({ a: `key ${google} here` }, makeSecretRedactor({}));
    expect(JSON.stringify(out)).not.toContain(google);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true as never);
    log("info", `hello ${google} world`);
    expect(String(err.mock.calls[0]![0])).toBe("[hades] info hello *** world\n");
  });
});
