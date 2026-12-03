import { afterEach, describe, expect, it } from "vitest";
import { createFakeGithubFetch, FAKE_API_BASE } from "./helpers/fake-github.js";

describe("fake GitHub host", () => {
  let close: (() => void) | undefined;
  afterEach(() => {
    close?.();
    close = undefined;
  });

  it("serves the fake host, and the guard fails a request to any other host", async () => {
    const fake = createFakeGithubFetch({ pull: "open" });
    close = fake.close;
    const ok = await fetch(`${FAKE_API_BASE}/repos/octo/lib/pulls/7`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ number: 7, state: "open" });
    await expect(fetch("https://api.github.com/user")).rejects.toThrow(/no fake host/);
    await expect(fetch("https://example.com/")).rejects.toThrow(/no fake host/);
  });
});
