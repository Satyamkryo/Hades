import { z } from "zod";
import { afterEach, describe, expect, it } from "vitest";
import type { RemoteTarget } from "@hades/engine";
import { adapterName, createCerberusClient, GITHUB_WRITE_TOKEN, readWriteToken } from "../src/index.js";
import { createFakeGithubFetch, FAKE_API_BASE } from "./helpers/fake-github.js";

describe("Cerberus client", () => {
  const saved = process.env[GITHUB_WRITE_TOKEN];
  afterEach(() => {
    if (saved === undefined) delete process.env[GITHUB_WRITE_TOKEN];
    else process.env[GITHUB_WRITE_TOKEN] = saved;
  });

  it("a GET to https://api.github.com carries HADES_GITHUB_WRITE_TOKEN and returns the parsed body from the fake host", async () => {
    // Planted at run time from parts, never stored as one literal.
    const planted = ["cerberus", "write", "token", "7f3a"].join("-");
    process.env[GITHUB_WRITE_TOKEN] = planted;
    const fake = createFakeGithubFetch({ pull: "open" });
    try {
      const target: RemoteTarget = {
        kind: "github",
        host: "github.com",
        baseUrl: "https://api.github.com",
        webUrl: "https://github.com",
        project: "octo/lib",
      };
      const picked = readWriteToken(target, process.env);
      expect(picked).toEqual({ token: planted, variable: GITHUB_WRITE_TOKEN });
      const forward: typeof fetch = ((input, init) => {
        const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        return fake.fetch(raw.replace("https://api.github.com", FAKE_API_BASE), init);
      }) as typeof fetch;
      const client = createCerberusClient({
        target,
        name: adapterName(target),
        project: target.project,
        token: picked.token,
        tokenVariable: picked.variable,
        fetch: forward,
      });
      const result = await client.get(
        "/repos/octo/lib/pulls/7",
        z.object({ number: z.number(), state: z.string() }).passthrough(),
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.number).toBe(7);
      expect(result.data.state).toBe("open");
      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]).toMatchObject({ method: "GET", url: `${FAKE_API_BASE}/repos/octo/lib/pulls/7` });
      expect(fake.requests[0]!.authorization).toBe(`Bearer ${planted}`);
    } finally {
      fake.close();
    }
  });
});
