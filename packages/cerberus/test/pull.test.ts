import { afterEach, describe, expect, it } from "vitest";
import type { RemoteTarget } from "@hades/engine";
import { createCerberusClient, GITHUB_WRITE_TOKEN, readPull, readWriteToken } from "../src/index.js";
import { createFakeGithubFetch, FAKE_API_BASE, FAKE_WEB_BASE } from "./helpers/fake-github.js";

describe("pull reads", () => {
  const saved = process.env[GITHUB_WRITE_TOKEN];
  afterEach(() => {
    if (saved === undefined) delete process.env[GITHUB_WRITE_TOKEN];
    else process.env[GITHUB_WRITE_TOKEN] = saved;
  });

  it("reads a pull request with 2 file pages, 2 comment pages and 1 review page from the fake host", async () => {
    // Planted at run time from parts, never stored as one literal.
    process.env[GITHUB_WRITE_TOKEN] = ["cerberus", "write", "token", "7f3a"].join("-");
    const fake = createFakeGithubFetch({ pull: "open" });
    try {
      const target: RemoteTarget = {
        kind: "github",
        host: "github.com",
        baseUrl: FAKE_API_BASE,
        webUrl: FAKE_WEB_BASE,
        project: "octo/lib",
      };
      const picked = readWriteToken(target, process.env);
      const client = createCerberusClient({
        target,
        name: "GitHub",
        project: target.project,
        token: picked.token,
        tokenVariable: picked.variable,
        fetch: fake.fetch,
      });
      const result = await readPull(client, 7);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.pull).toMatchObject({ number: 7, state: "open", draft: false });
      expect(result.data.pull.head.sha).toBe("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
      expect(result.data.files).toHaveLength(101);
      expect(result.data.files[0]).toMatchObject({ path: "src/new.js", status: "added" });
      expect(result.data.files.find((f) => f.previousPath === "src/old.js")).toMatchObject({
        path: "src/renamed.js",
      });
      expect(result.data.files.find((f) => f.path === "assets/logo.png")?.patch).toBeUndefined();
      expect(result.data.files.at(-1)).toMatchObject({ path: "src/last.js" });
      expect(result.data.comments).toHaveLength(101);
      expect(result.data.comments[0]!.body).toContain("<!-- hades-cerberus:v1 judgment=");
      expect(result.data.reviews).toHaveLength(1);
      expect(result.data.login).toBe("hades-bot");
      expect(result.data.warnings).toEqual([]);
    } finally {
      fake.close();
    }
  });
});
