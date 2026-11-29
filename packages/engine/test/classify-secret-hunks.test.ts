import { describe, expect, it } from "vitest";
import { omitSecretHunks } from "../src/classify/secret-hunks.js";
import { makeSecretFileMatcher } from "../src/classify/files.js";

const section = (header: string, body: string[]) => [header, ...body].join("\n");

describe("omitSecretHunks", () => {
  const isSecret = makeSecretFileMatcher();

  it("omits the hunks of a Secret file and keeps source hunks", () => {
    const diff = [
      "diff --git a/.env b/.env",
      "index 1111111..2222222 100644",
      "--- a/.env",
      "+++ b/.env",
      "@@ -1 +1 @@",
      "-SECRET=old",
      "+SECRET=new",
      "diff --git a/src/a.ts b/src/a.ts",
      "index 3333333..4444444 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1 @@",
      "-const x = 1;",
      "+const x = 2;",
    ].join("\n");
    const { text, omitted } = omitSecretHunks(diff, isSecret);
    expect(text).toContain("secret file omitted: .env");
    expect(text).not.toContain("SECRET=old");
    expect(text).not.toContain("SECRET=new");
    expect(text).toContain("const x = 2;");
    expect(omitted).toEqual([".env"]);
  });

  it("omits when either side of a rename is a Secret file", () => {
    const renamed = section(
      "diff --git a/.env b/src/a.ts",
      ["similarity index 90%", "rename from .env", "rename to src/a.ts", "@@ -1 +1 @@", "-SECRET=x"],
    );
    expect(omitSecretHunks(renamed, isSecret).omitted).toEqual(["src/a.ts"]);

    const renamedTo = section(
      "diff --git a/src/a.ts b/credentials.json",
      ["similarity index 90%", "rename from src/a.ts", "rename to credentials.json"],
    );
    expect(omitSecretHunks(renamedTo, isSecret).omitted).toEqual(["credentials.json"]);
  });

  it("reads git's quoted paths", () => {
    const diff = section(
      'diff --git "a/my dir/server.pem" "b/my dir/server.pem"',
      ["index 1111111..2222222 100644", "@@ -1 +1 @@", "-KEY=old"],
    );
    const { text, omitted } = omitSecretHunks(diff, isSecret);
    expect(text).not.toContain("KEY=old");
    expect(omitted).toEqual(["my dir/server.pem"]);
  });

  it("keeps text before the first header, such as --stat output", () => {
    const diff = [
      " .env         | 2 +-",
      " src/a.ts     | 2 +-",
      " 2 files changed, 2 insertions(+), 2 deletions(-)",
      "diff --git a/.env b/.env",
      "index 1111111..2222222 100644",
      "@@ -1 +1 @@",
      "-SECRET=old",
    ].join("\n");
    const { text, omitted } = omitSecretHunks(diff, isSecret);
    expect(text).toContain(".env         | 2 +-");
    expect(text).not.toContain("SECRET=old");
    expect(omitted).toEqual([".env"]);
  });

  it("returns a diff without headers unchanged", () => {
    const plain = "just some text\nno headers here";
    expect(omitSecretHunks(plain, isSecret)).toEqual({ text: plain, omitted: [] });
    expect(omitSecretHunks("", isSecret)).toEqual({ text: "", omitted: [] });
  });

  it("omits every Secret section and lists each path", () => {
    const diff = [
      section("diff --git a/id_rsa b/id_rsa", ["@@ -1 +1 @@", "-PRIVATE"]),
      section("diff --git a/src/a.ts b/src/a.ts", ["@@ -1 +1 @@", "+const x = 1;"]),
      section("diff --git a/cert.p12 b/cert.p12", ["@@ -1 +1 @@", "-BINARY"]),
    ].join("\n");
    const { text, omitted } = omitSecretHunks(diff, isSecret);
    expect(omitted).toEqual(["id_rsa", "cert.p12"]);
    expect(text).not.toContain("PRIVATE");
    expect(text).not.toContain("BINARY");
    expect(text).toContain("const x = 1;");
  });
});
