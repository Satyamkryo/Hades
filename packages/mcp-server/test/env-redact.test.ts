import { afterEach, describe, expect, it, vi } from "vitest";
import { makeSecretRedactor } from "@hades/engine";
import { cleanEnv, secrets } from "../src/env.js";
import { log } from "../src/log.js";
import { redactDeep } from "../src/redact.js";
import { setupCleanEnv } from "./helpers/env.js";

setupCleanEnv();

describe("cleanEnv", () => {
  it("deletes exactly-unexpanded references and keeps real values", () => {
    const env: NodeJS.ProcessEnv = {
      HADES_LLM_API_KEY: "${HADES_LLM_API_KEY}",
      HADES_LLM_MODEL: "gpt-x",
      GITHUB_TOKEN: "token-${SOME_OTHER}",
      OTHER: "${HADES_LLM_API_KEY}",
    };
    const cleaned = cleanEnv(env);
    expect(cleaned).toEqual(["HADES_LLM_API_KEY"]);
    expect(env["HADES_LLM_API_KEY"]).toBeUndefined();
    expect(env["HADES_LLM_MODEL"]).toBe("gpt-x");
    expect(env["GITHUB_TOKEN"]).toBe("token-${SOME_OTHER}");
    expect(env["OTHER"]).toBe("${HADES_LLM_API_KEY}");
  });

  it("watches the Enterprise token, API URL and git path", () => {
    const env: NodeJS.ProcessEnv = {
      HADES_GITHUB_ENTERPRISE_TOKEN: "${HADES_GITHUB_ENTERPRISE_TOKEN}",
      HADES_GITHUB_API_URL: "${HADES_GITHUB_API_URL}",
      HADES_GIT_PATH: "${HADES_GIT_PATH}",
    };
    expect(cleanEnv(env).sort()).toEqual(["HADES_GITHUB_API_URL", "HADES_GITHUB_ENTERPRISE_TOKEN", "HADES_GIT_PATH"]);
    expect(env["HADES_GIT_PATH"]).toBeUndefined();
    const real: NodeJS.ProcessEnv = { HADES_GITHUB_API_URL: "https://ghe.example/api/v3", HADES_GIT_PATH: "/usr/bin/git" };
    expect(cleanEnv(real)).toEqual([]);
    expect(real["HADES_GIT_PATH"]).toBe("/usr/bin/git");
  });
  it("ignores blank and missing values", () => {
    const env: NodeJS.ProcessEnv = { HADES_LLM_API_KEY: "", HADES_LLM_MODEL: " ${X} " };
    expect(cleanEnv(env)).toEqual([]);
    expect(env["HADES_LLM_API_KEY"]).toBe("");
  });
});

describe("secrets", () => {
  it("returns only non-empty token and key", () => {
    expect(secrets({ GITHUB_TOKEN: "t", HADES_LLM_API_KEY: "k" })).toEqual(["t", "k"]);
    expect(secrets({ GITHUB_TOKEN: "", HADES_LLM_API_KEY: undefined })).toEqual([]);
    expect(secrets({})).toEqual([]);
  });
  it("adds the Enterprise token, but not the API URL or the git path", () => {
    expect(
      secrets({
        GITHUB_TOKEN: "t",
        HADES_GITHUB_ENTERPRISE_TOKEN: "ghe",
        HADES_LLM_API_KEY: "k",
        HADES_GITHUB_API_URL: "https://ghe.example/api/v3",
        HADES_GIT_PATH: "/usr/bin/git",
      }),
    ).toEqual(["t", "ghe", "k"]);
    expect(secrets({ HADES_GITHUB_ENTERPRISE_TOKEN: "" })).toEqual([]);
  });
});

describe("redactDeep", () => {
  it("redacts strings at any depth without mutating the input", () => {
    const input = { a: "key-secret here", nested: [{ b: "nope" }, "key-secret!"], n: 42, nil: null };
    const out = redactDeep(input, makeSecretRedactor({}, ["key-secret"]));
    expect(out).toEqual({ a: "*** here", nested: [{ b: "nope" }, "***!"], n: 42, nil: null });
    expect(input.a).toBe("key-secret here");
  });

  it("handles arrays, empty secrets and non-plain values", () => {
    expect(redactDeep(["a", "b"], makeSecretRedactor({}))).toEqual(["a", "b"]);
    expect(redactDeep("plain", makeSecretRedactor({}, ["plain"]))).toBe("***");
    expect(redactDeep(7 as unknown as string, makeSecretRedactor({}, ["7"]))).toBe(7);
  });
});

describe("log", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes redacted lines to stderr only", () => {
    process.env["HADES_LLM_API_KEY"] = "super-secret";
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true as never);
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true as never);
    log("info", "hello super-secret world");
    expect(err).toHaveBeenCalledOnce();
    expect(err.mock.calls[0]![0]).toBe("[hades] info hello *** world\n");
    expect(out).not.toHaveBeenCalled();
    delete process.env["HADES_LLM_API_KEY"];
  });
});
