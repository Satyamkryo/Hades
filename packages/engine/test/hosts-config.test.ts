import { describe, expect, it } from "vitest";
import { readHostSettings } from "../src/hosts/config.js";

const GITHUB_COM = {
  kind: "github",
  host: "github.com",
  baseUrl: "https://api.github.com",
  webUrl: "https://github.com",
  enterprise: false,
};

const ENTERPRISE = {
  kind: "github",
  host: "ghe.example.test",
  baseUrl: "https://ghe.example.test/api/v3",
  webUrl: "https://ghe.example.test",
  enterprise: true,
};

describe("readHostSettings", () => {
  it("always knows github.com, with no warnings when nothing is set", () => {
    const settings = readHostSettings({});
    expect(settings.known).toEqual([GITHUB_COM]);
    expect(settings.warnings).toEqual([]);
    expect(settings.secrets()).toEqual([]);
    expect(settings.tokenFor("github.com")).toBeUndefined();
  });

  it("treats a blank HADES_GITHUB_API_URL as unset", () => {
    const settings = readHostSettings({ HADES_GITHUB_API_URL: "   " });
    expect(settings.known).toEqual([GITHUB_COM]);
    expect(settings.warnings).toEqual([]);
  });

  it("adds the Enterprise host from a valid URL", () => {
    const settings = readHostSettings({ HADES_GITHUB_API_URL: "https://ghe.example.test/api/v3" });
    expect(settings.known).toEqual([GITHUB_COM, ENTERPRISE]);
    expect(settings.warnings).toEqual([]);
  });

  it("drops a trailing slash, lower-cases the host and keeps a port in the URLs only", () => {
    const settings = readHostSettings({
      HADES_GITHUB_API_URL: "  https://GHE.Example.Test:8443/api/v3/  ",
    });
    expect(settings.known[1]).toEqual({
      kind: "github",
      host: "ghe.example.test",
      baseUrl: "https://ghe.example.test:8443/api/v3",
      webUrl: "https://ghe.example.test:8443",
      enterprise: true,
    });
  });

  it("keeps a deeper API path", () => {
    const settings = readHostSettings({ HADES_GITHUB_API_URL: "https://corp.example.test/ghe/api/v3" });
    expect(settings.known[1]?.baseUrl).toBe("https://corp.example.test/ghe/api/v3");
    expect(settings.known[1]?.webUrl).toBe("https://corp.example.test");
  });

  const invalid: [string, string, string][] = [
    ["not a URL", "not a url", "HADES_GITHUB_API_URL ignored: it is not a valid URL"],
    ["http", "http://ghe.example.test/api/v3", "HADES_GITHUB_API_URL ignored: it must use https"],
    ["ssh", "ssh://ghe.example.test/api/v3", "HADES_GITHUB_API_URL ignored: it must use https"],
    [
      "an empty path",
      "https://ghe.example.test",
      "HADES_GITHUB_API_URL ignored: it must include a path such as /api/v3",
    ],
    [
      "a root path",
      "https://ghe.example.test/",
      "HADES_GITHUB_API_URL ignored: it must include a path such as /api/v3",
    ],
    [
      "a user name",
      "https://alice@ghe.example.test/api/v3",
      "HADES_GITHUB_API_URL ignored: it must not contain a user name or password",
    ],
    [
      "a password",
      "https://:s3cretpw@ghe.example.test/api/v3",
      "HADES_GITHUB_API_URL ignored: it must not contain a user name or password",
    ],
    [
      "a query",
      "https://ghe.example.test/api/v3?token=abc123",
      "HADES_GITHUB_API_URL ignored: it must not contain a query or a fragment",
    ],
    [
      "a fragment",
      "https://ghe.example.test/api/v3#zq81",
      "HADES_GITHUB_API_URL ignored: it must not contain a query or a fragment",
    ],
  ];

  it.each(invalid)("ignores a value with %s, warns once with a fixed text", (_name, value, warning) => {
    const settings = readHostSettings({ HADES_GITHUB_API_URL: value });
    expect(settings.known).toEqual([GITHUB_COM]);
    expect(settings.warnings).toEqual([warning]);
    // The warning never repeats any part of the value.
    for (const piece of ["ghe.example.test", "alice", "s3cretpw", "abc123", "zq81", "not a url"]) {
      if (value.includes(piece)) expect(settings.warnings.join("\n")).not.toContain(piece);
    }
  });

  it.each(["https://github.com/api/v3", "https://api.github.com/anything", "https://GitHub.com/x"])(
    "treats %s as github.com with one warning",
    (value) => {
      const settings = readHostSettings({ HADES_GITHUB_API_URL: value });
      expect(settings.known).toEqual([GITHUB_COM]);
      expect(settings.warnings).toEqual([
        "HADES_GITHUB_API_URL points at github.com; using the default github.com settings",
      ]);
    },
  );
});

describe("tokens per host", () => {
  const both = {
    GITHUB_TOKEN: "gh-token-AAA",
    HADES_GITHUB_ENTERPRISE_TOKEN: "ghe-token-BBB",
    HADES_GITHUB_API_URL: "https://ghe.example.test/api/v3",
  };

  it("gives each host only its own token", () => {
    const settings = readHostSettings(both);
    expect(settings.tokenFor("github.com")).toBe("gh-token-AAA");
    expect(settings.tokenFor("ghe.example.test")).toBe("ghe-token-BBB");
    expect(settings.tokenFor("GHE.Example.Test")).toBe("ghe-token-BBB");
    expect(settings.tokenFor("gitlab.com")).toBeUndefined();
  });

  it("never gives github.com the Enterprise token when only that one is set", () => {
    const settings = readHostSettings({
      HADES_GITHUB_ENTERPRISE_TOKEN: "ghe-token-BBB",
      HADES_GITHUB_API_URL: "https://ghe.example.test/api/v3",
    });
    expect(settings.tokenFor("github.com")).toBeUndefined();
    expect(settings.tokenFor("ghe.example.test")).toBe("ghe-token-BBB");
  });

  it("never gives the Enterprise host GITHUB_TOKEN when only that one is set", () => {
    const settings = readHostSettings({
      GITHUB_TOKEN: "gh-token-AAA",
      HADES_GITHUB_API_URL: "https://ghe.example.test/api/v3",
    });
    expect(settings.tokenFor("ghe.example.test")).toBeUndefined();
    expect(settings.tokenFor("github.com")).toBe("gh-token-AAA");
  });

  it("gives no token to an Enterprise host that was ignored", () => {
    const settings = readHostSettings({
      HADES_GITHUB_ENTERPRISE_TOKEN: "ghe-token-BBB",
      HADES_GITHUB_API_URL: "http://ghe.example.test/api/v3",
    });
    expect(settings.tokenFor("ghe.example.test")).toBeUndefined();
    expect(settings.tokenFor("github.com")).toBeUndefined();
  });

  it("trims tokens and treats blank ones as unset", () => {
    const settings = readHostSettings({ GITHUB_TOKEN: "  gh-token-AAA \n", HADES_GITHUB_ENTERPRISE_TOKEN: "   " });
    expect(settings.tokenFor("github.com")).toBe("gh-token-AAA");
    expect(settings.secrets()).toEqual(["gh-token-AAA"]);
  });

  it("lists every non-blank token as a secret, even when the Enterprise URL is ignored", () => {
    expect(readHostSettings(both).secrets()).toEqual(["gh-token-AAA", "ghe-token-BBB"]);
    const ignored = readHostSettings({ ...both, HADES_GITHUB_API_URL: "nope" });
    expect(ignored.secrets()).toEqual(["gh-token-AAA", "ghe-token-BBB"]);
  });

  it("never puts a token in the known hosts or the warnings", () => {
    const settings = readHostSettings({ ...both, HADES_GITHUB_API_URL: "nope" });
    const blob = JSON.stringify({ known: settings.known, warnings: settings.warnings });
    expect(blob).not.toContain("gh-token-AAA");
    expect(blob).not.toContain("ghe-token-BBB");
  });
});
