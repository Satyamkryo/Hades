import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { readHostSettings } from "../src/hosts/config.js";
import { parseRemote, readRemoteTarget } from "../src/hosts/remote.js";
import { git, makeRepo } from "./helpers/repo.js";

const settings = readHostSettings({ HADES_GITHUB_API_URL: "https://ghe.example.test/api/v3" });
const known = settings.known;

const GITHUB = {
  kind: "github",
  host: "github.com",
  baseUrl: "https://api.github.com",
  webUrl: "https://github.com",
  project: "octo/lib",
};
const ENTERPRISE = {
  kind: "github",
  host: "ghe.example.test",
  baseUrl: "https://ghe.example.test/api/v3",
  webUrl: "https://ghe.example.test",
  project: "octo/lib",
};
const LOCAL = { kind: "local" };

describe("parseRemote forms", () => {
  const forms = [
    "https://github.com/octo/lib",
    "https://github.com/octo/lib.git",
    "https://github.com/octo/lib/",
    "https://github.com/octo/lib.git/",
    "http://github.com/octo/lib.git",
    "https://github.com:8443/octo/lib.git",
    "http://github.com:8080/octo/lib",
    "https://user@github.com/octo/lib",
    "https://user:pass@github.com/octo/lib.git",
    "http://user:pass@github.com/octo/lib",
    "git@github.com:octo/lib",
    "git@github.com:octo/lib.git",
    "github.com:octo/lib.git",
    "git@github.com:octo/lib/",
    "ssh://git@github.com/octo/lib.git",
    "ssh://git@github.com:22/octo/lib",
    "ssh://github.com:2222/octo/lib/",
    "ssh://user:pass@github.com/octo/lib.git",
    "  https://github.com/octo/lib.git\n",
    "HTTPS://GitHub.COM/octo/lib",
    "https://GITHUB.com/octo/lib",
    "git@GitHub.com:octo/lib.git",
  ];

  it.each(forms)("recognises %j as github.com octo/lib", (url) => {
    expect(parseRemote(url, known)).toEqual(GITHUB);
  });

  it("recognises the Enterprise host in every form", () => {
    for (const url of [
      "https://ghe.example.test/octo/lib.git",
      "http://ghe.example.test/octo/lib",
      "https://GHE.example.test:8443/octo/lib/",
      "git@ghe.example.test:octo/lib.git",
      "ssh://git@ghe.example.test:2222/octo/lib",
      "https://user:pass@ghe.example.test/octo/lib",
    ]) {
      expect(parseRemote(url, known)).toEqual(ENTERPRISE);
    }
  });

  it("gives https API and web URLs for an http remote, and ignores the remote's port", () => {
    expect(parseRemote("http://github.com:8080/octo/lib", known)).toMatchObject({
      baseUrl: "https://api.github.com",
      webUrl: "https://github.com",
    });
    expect(parseRemote("https://ghe.example.test:9999/octo/lib", known)).toMatchObject({
      baseUrl: "https://ghe.example.test/api/v3",
      webUrl: "https://ghe.example.test",
    });
  });

  it("takes API and web URLs from the configured port", () => {
    const withPort = readHostSettings({ HADES_GITHUB_API_URL: "https://ghe.example.test:8443/api/v3" });
    expect(parseRemote("git@ghe.example.test:octo/lib", withPort.known)).toMatchObject({
      host: "ghe.example.test",
      baseUrl: "https://ghe.example.test:8443/api/v3",
      webUrl: "https://ghe.example.test:8443",
    });
  });

  it("does not know the Enterprise host when it is not configured", () => {
    expect(parseRemote("https://ghe.example.test/octo/lib", readHostSettings({}).known)).toEqual(LOCAL);
  });

  it("returns local for unknown hosts", () => {
    for (const url of [
      "https://gitlab.com/octo/lib.git",
      "git@bitbucket.org:octo/lib.git",
      "https://github.com.evil.test/octo/lib",
      "https://notgithub.com/octo/lib",
      "https://github.com./octo/lib",
    ]) {
      expect(parseRemote(url, known)).toEqual(LOCAL);
    }
  });

  it("returns local for unknown schemes, local paths and Windows paths", () => {
    for (const url of [
      "file:///srv/git/lib.git",
      "git://github.com/octo/lib.git",
      "ftp://github.com/octo/lib",
      "/srv/git/lib.git",
      "../lib",
      "C:\\repo\\lib",
      "C:/repo/lib",
      "E:\\Hades",
    ]) {
      expect(parseRemote(url, known)).toEqual(LOCAL);
    }
  });

  it("returns local for empty and malformed URLs", () => {
    for (const url of ["", "   ", "https://", "https://[::1", "http://:80/octo/lib", "://github.com/octo/lib", "ssh://git@github.com:notaport/octo/lib"]) {
      expect(parseRemote(url, known)).toEqual(LOCAL);
    }
  });

  it("returns local for the wrong number of path segments", () => {
    for (const url of [
      "https://github.com/",
      "https://github.com/octo",
      "https://github.com/octo/",
      "https://github.com/octo/lib/extra",
      "https://github.com/group/sub/lib.git",
      "git@github.com:octo",
      "git@github.com:a/b/c.git",
      "https://github.com/.git",
    ]) {
      expect(parseRemote(url, known)).toEqual(LOCAL);
    }
  });

  it("returns local for names outside [A-Za-z0-9_.-]", () => {
    for (const url of [
      "https://github.com/oc to/lib",
      "https://github.com/octo/li%20b",
      "https://github.com/../lib",
      "https://github.com/octo/..",
      "https://github.com/./lib",
      "git@github.com:oc*to/lib",
    ]) {
      expect(parseRemote(url, known)).toEqual(LOCAL);
    }
  });

  it("keeps dots, dashes and underscores in names", () => {
    expect(parseRemote("https://github.com/my-org_1/my.lib-2.git", known)).toMatchObject({
      project: "my-org_1/my.lib-2",
    });
  });

  it("never copies credentials or ports into the target", () => {
    const target = parseRemote("https://alice:s3cret@github.com:8443/octo/lib.git", known);
    const blob = JSON.stringify(target);
    expect(blob).not.toContain("alice");
    expect(blob).not.toContain("s3cret");
    expect(blob).not.toContain("8443");
    expect(Object.keys(target).sort()).toEqual(["baseUrl", "host", "kind", "project", "webUrl"]);
  });

  it("does not change the known hosts it is given", () => {
    const before = JSON.stringify(known);
    parseRemote("https://github.com/octo/lib", known);
    expect(JSON.stringify(known)).toBe(before);
  });
});

describe("parseRemote property 1: remote parsing never leaks", () => {
  const word = (alphabet: string, min: number, max: number): fc.Arbitrary<string> =>
    fc.array(fc.constantFrom(...alphabet.split("")), { minLength: min, maxLength: max }).map((c) => c.join(""));
  // Credentials are made of characters that cannot occur in the fixed owner, repo and host
  // text, so a hit in the JSON can only be a leak.
  const credential = word("QXZ0123456789", 6, 10);
  const applyCase = (text: string, flags: boolean[]): string =>
    text.split("").map((ch, i) => (flags[i] === true ? ch.toUpperCase() : ch)).join("");

  const shapes = [
    (h: string, u: string, p: string, g: string, s: string, port: string) => `https://${u}:${p}@${h}${port}/octo/lib${g}${s}`,
    (h: string, u: string, p: string, g: string, s: string, port: string) => `http://${u}:${p}@${h}${port}/octo/lib${g}${s}`,
    (h: string, u: string, _p: string, g: string, s: string, port: string) => `https://${u}@${h}${port}/octo/lib${g}${s}`,
    (h: string, u: string, _p: string, g: string, s: string) => `${u}@${h}:octo/lib${g}${s}`,
    (h: string, u: string, p: string, g: string, s: string, port: string) => `ssh://${u}:${p}@${h}${port}/octo/lib${g}${s}`,
    (h: string, u: string, _p: string, g: string, s: string, port: string) => `ssh://${u}@${h}${port}/octo/lib${g}${s}`,
  ];

  it("leaks no user name, password or raw URL, and unknown hosts are always local", () => {
    fc.assert(
      fc.property(
        fc.record({
          shape: fc.integer({ min: 0, max: shapes.length - 1 }),
          host: fc.constantFrom("github.com", "ghe.example.test", "gitlab.com", "other.example.test"),
          user: credential,
          pass: credential,
          gitSuffix: fc.constantFrom("", ".git"),
          slash: fc.constantFrom("", "/"),
          port: fc.constantFrom("", ":8443", ":22"),
          flags: fc.array(fc.boolean(), { minLength: 20, maxLength: 20 }),
        }),
        ({ shape, host, user, pass, gitSuffix, slash, port, flags }) => {
          const url = shapes[shape]!(applyCase(host, flags), user, pass, gitSuffix, slash, port);
          const result = parseRemote(url, known);
          const blob = JSON.stringify(result);
          expect(blob).not.toContain(user);
          expect(blob).not.toContain(pass);
          expect(blob).not.toContain(url);
          if (host === "gitlab.com" || host === "other.example.test") {
            expect(result).toEqual({ kind: "local" });
          } else {
            expect(result).toMatchObject({ host, project: "octo/lib" });
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("readRemoteTarget", () => {
  it("returns local without an origin", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "a" } }]);
    try {
      expect(await readRemoteTarget(repo.dir, known)).toEqual(LOCAL);
    } finally {
      repo.cleanup();
    }
  });

  it("reads github.com and Enterprise origins, and treats other hosts as local", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "a" } }]);
    try {
      git(repo.dir, "remote", "add", "origin", "git@github.com:octo/lib.git");
      expect(await readRemoteTarget(repo.dir, known)).toEqual(GITHUB);
      git(repo.dir, "remote", "set-url", "origin", "https://user:pw@ghe.example.test/octo/lib.git");
      expect(await readRemoteTarget(repo.dir, known)).toEqual(ENTERPRISE);
      git(repo.dir, "remote", "set-url", "origin", "https://gitlab.com/octo/lib.git");
      expect(await readRemoteTarget(repo.dir, known)).toEqual(LOCAL);
    } finally {
      repo.cleanup();
    }
  });
});
