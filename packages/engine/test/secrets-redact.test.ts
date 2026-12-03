import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeSecretRedactor, SECRET_ENV_NAMES } from "../src/secrets/redact.js";

describe("makeSecretRedactor", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("fetch must not be called"),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("removes an exact token, one key of each format and a private-key block, keeping the line count", () => {
    // All secret-shaped values are built at run time from parts (Requirement 24.1).
    const exactToken = ["planted", "exact", "token", "7f3a9c"].join("-") + "x1y2";
    const ghFine =
      ["github", "_pat_"].join("") + ["Ab1_", "Cd2_", "Ef3_", "Gh4_"].join("").repeat(2);
    const ghClassic = ["gh", "p_"].join("") + "a1B2".repeat(9);
    const awsKey = ["AK", "IA"].join("") + ["IOSF", "ODNN", "7EXA", "MPLE"].join("");
    const openaiKey = ["sk", "-"].join("") + "x9Y8".repeat(8);
    const slackToken = ["xox", "b-"].join("") + ["12345", "67890", "abc"].join("");
    const stripeKey = ["sk", "_live_"].join("") + ["AbC123", "XyZ456", "7890ab"].join("");
    const googleKey = ["AI", "za"].join("") + "A".repeat(35);
    const npmToken = ["np", "m_"].join("") + "aB3".repeat(12);
    const gitlabPat = ["gl", "pat-"].join("") + "xY9_".repeat(5);
    const gitlabRoutable = ["gl", "pat-"].join("") + "aB3_".repeat(5) + "." + "xY" + "." + "z9".repeat(4);
    const pypiToken = ["pypi", "-AgEIcHlwaS5vcmc"].join("") + "a1B2".repeat(10);
    const sendgridKey = ["S", "G."].join("") + "c".repeat(22) + "." + "d".repeat(43);
    const beginMarker = ["-----BEGIN ", "RSA PRIVATE KEY", "-----"].join("");
    const keyBody1 = ["MIIE", "owIB", "AAKC", "AQEA"].join("") + "x".repeat(32);
    const keyBody2 = "y".repeat(44);
    const endMarker = ["-----END ", "RSA PRIVATE KEY", "-----"].join("");

    const inputLines = [
      `const token = "${exactToken}";`,
      `fine = "${ghFine}"`,
      `classic = "${ghClassic}"`,
      `aws = "${awsKey}" end`,
      `openai = "${openaiKey}";`,
      `slack = "${slackToken}"`,
      `stripe = "${stripeKey}"`,
      `google = "${googleKey}"`,
      `npm = "${npmToken}"`,
      `gitlab = "${gitlabPat}"`,
      `gitlab-routable = "${gitlabRoutable}"`,
      `pypi = "${pypiToken}"`,
      `sendgrid = "${sendgridKey}"`,
      beginMarker,
      keyBody1,
      keyBody2,
      endMarker,
      "const after = 1;",
    ];
    const input = inputLines.join("\n");

    const redactor = makeSecretRedactor({ GITHUB_TOKEN: exactToken });
    const out = redactor.text(input);

    for (const secret of [
      exactToken,
      ghFine,
      ghClassic,
      awsKey,
      openaiKey,
      slackToken,
      stripeKey,
      googleKey,
      npmToken,
      gitlabPat,
      gitlabRoutable,
      pypiToken,
      sendgridKey,
      keyBody1,
      keyBody2,
    ]) {
      expect(out).not.toContain(secret);
    }
    expect(out).not.toContain("PRIVATE KEY-----");
    expect(out.split("\n")).toHaveLength(inputLines.length);

    const lineOut = redactor.lines(inputLines);
    expect(lineOut).toHaveLength(inputLines.length);
    const joined = lineOut.join("\n");
    for (const secret of [
      exactToken,
      ghFine,
      ghClassic,
      awsKey,
      openaiKey,
      slackToken,
      stripeKey,
      googleKey,
      npmToken,
      gitlabPat,
      gitlabRoutable,
      pypiToken,
      sendgridKey,
    ]) {
      expect(joined).not.toContain(secret);
    }

    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("masks a diff-prefixed 16-char body starting with + above a lone END", () => {
    // "+" is valid base64, so the raw 16-char line matches KEY_MATERIAL_LINE
    // while the stripped 15-char remainder does not; either must mask.
    const body = `+${"A".repeat(15)}`;
    expect(body).toHaveLength(16);
    const redactor = makeSecretRedactor({});
    expect(redactor.lines([body, "-----END RSA PRIVATE KEY-----"])).toEqual(["***", "***"]);
    expect(redactor.text([` ${"B".repeat(20)}`, body, "-----END RSA PRIVATE KEY-----"].join("\n"))).not.toContain("A");
  });

  it("removes the Cerberus write token values", () => {
    // Both planted values are built at run time from parts, never stored as one literal.
    const writeToken = ["planted", "write", "token", "9f3a"].join("-") + "q7w2";
    const enterpriseWriteToken = ["planted", "ghe", "write", "4bd1"].join("-") + "z8x0";
    expect(SECRET_ENV_NAMES).toContain("HADES_GITHUB_WRITE_TOKEN");
    expect(SECRET_ENV_NAMES).toContain("HADES_GITHUB_ENTERPRISE_WRITE_TOKEN");
    const redactor = makeSecretRedactor({
      HADES_GITHUB_WRITE_TOKEN: writeToken,
      HADES_GITHUB_ENTERPRISE_WRITE_TOKEN: enterpriseWriteToken,
    });
    const out = redactor.text(`post with ${writeToken} and ${enterpriseWriteToken} done`);
    expect(out).not.toContain(writeToken);
    expect(out).not.toContain(enterpriseWriteToken);
  });
});
