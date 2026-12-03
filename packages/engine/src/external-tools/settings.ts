/** Settings for automatic Scanner downloads (Requirement 26.9). */

export type AutoInstall = "on" | "off";
export type SettingsProblem = "invalidSetting" | undefined;

let memoizedAuto: { value: AutoInstall; problem: SettingsProblem; raw: string | undefined } | undefined;
let memoizedMirror: { value: string | undefined; problem: SettingsProblem; raw: string | undefined } | undefined;

/**
 * `HADES_AUTO_INSTALL`: `1` → on; unset, blank, `0` or `off` → off; anything else
 * → off with `invalidSetting`. Read once per process. Downloads are opt-in.
 */
export function autoInstall(
  env: NodeJS.ProcessEnv = process.env,
): { value: AutoInstall; problem: SettingsProblem } {
  const raw = env["HADES_AUTO_INSTALL"];
  if (memoizedAuto !== undefined && memoizedAuto.raw === raw) {
    return { value: memoizedAuto.value, problem: memoizedAuto.problem };
  }
  const trimmed = raw?.trim();
  let out: { value: AutoInstall; problem: SettingsProblem };
  if (trimmed === "1") {
    out = { value: "on", problem: undefined };
  } else if (trimmed === undefined || trimmed === "" || trimmed === "0" || trimmed === "off") {
    out = { value: "off", problem: undefined };
  } else {
    out = { value: "off", problem: "invalidSetting" };
  }
  memoizedAuto = { ...out, raw };
  return out;
}

export const AUTO_INSTALL_MESSAGE =
  "HADES_AUTO_INSTALL must be 1 to allow scanner downloads; downloads are off";

/**
 * `HADES_EXTERNAL_TOOLS_MIRROR`: an `https:` URL without credentials, query or
 * fragment; invalid → downloads off with `invalidSetting`. Read once per
 * process.
 */
export function externalToolsMirror(
  env: NodeJS.ProcessEnv = process.env,
): { value: string | undefined; problem: SettingsProblem } {
  const raw = env["HADES_EXTERNAL_TOOLS_MIRROR"];
  if (memoizedMirror !== undefined && memoizedMirror.raw === raw) {
    return { value: memoizedMirror.value, problem: memoizedMirror.problem };
  }
  let out: { value: string | undefined; problem: SettingsProblem };
  if (raw === undefined || raw.trim() === "") {
    out = { value: undefined, problem: undefined };
  } else {
    const trimmed = raw.trim();
    let url: URL | undefined;
    try {
      url = new URL(trimmed);
    } catch {
      url = undefined;
    }
    if (
      url === undefined ||
      url.protocol !== "https:" ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      out = { value: undefined, problem: "invalidSetting" };
    } else {
      out = { value: trimmed, problem: undefined };
    }
  }
  memoizedMirror = { ...out, raw };
  return out;
}

export const MIRROR_MESSAGE =
  "HADES_EXTERNAL_TOOLS_MIRROR must be an https: URL without credentials, query or fragment; downloads are off";

/** Forget the memoised settings so tests can change the variables. */
export function resetExternalToolsSettingsForTests(): void {
  memoizedAuto = undefined;
  memoizedMirror = undefined;
}
