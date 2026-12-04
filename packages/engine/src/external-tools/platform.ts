/** Platform keys for Managed external-tool downloads (`src/external-tools/`). */
export type PlatformKey =
  | "win32-x64"
  | "win32-arm64"
  | "linux-x64"
  | "linux-arm64"
  | "darwin-x64"
  | "darwin-arm64";

/** The platform of this process, or `undefined` when it has no official asset. */
export function platformKey(
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
): PlatformKey | undefined {
  const key = `${platform}-${arch}` as PlatformKey;
  switch (key) {
    case "win32-x64":
    case "win32-arm64":
    case "linux-x64":
    case "linux-arm64":
    case "darwin-x64":
    case "darwin-arm64":
      return key;
    default:
      return undefined;
  }
}
