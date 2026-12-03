import type { PlatformKey } from "./platform.js";

export type ManagedTool = "opengrep" | "gitleaks" | "osv-scanner";

export interface ToolAsset {
  file: string;
  size: number;
  /** 64 lowercase hex. */
  sha256: string;
  kind: "raw" | "zip" | "tar.gz";
  /** Path of the program inside the archive (raw: the target file name). */
  program: string;
  /** Other files that must sit next to the program (Windows DLLs). */
  keep: string[];
}

export interface ToolManifest {
  tool: ManagedTool;
  /** Pinned version; meets the Requirement 3.5 minimums. */
  version: string;
  /** `owner/repo` of the official GitHub release. */
  repo: string;
  tag: string;
  assets: Partial<Record<PlatformKey, ToolAsset>>;
  /** Licence files kept from the archive when present. */
  licenceFiles: string[];
}

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Pinned manifests, values recorded by the spike (task 1.5). Only the Windows
 * x64 asset of each Scanner was downloaded and hashed locally here; the other
 * hashes come from the checksum file or GitHub's release digest and are
 * labelled as not verified locally. The pinned hash is checked on every
 * download, so a wrong value refuses the download instead of running a file.
 */
export const MANIFESTS: Record<ManagedTool, ToolManifest> = {
  opengrep: {
    tool: "opengrep",
    version: "2.1.0",
    repo: "opengrep/opengrep",
    tag: "v2.1.0",
    assets: {
      "win32-x64": {
        file: "opengrep_windows_x86.zip",
        size: 44150190,
        // Hashed locally (downloaded and used here); equals GitHub's release digest.
        sha256: "de250811f7209619e4fdafff55e5f13cb24a70c9cb0ea86435c2c92393ea04ab",
        kind: "zip",
        program: "opengrep.exe",
        keep: [
          "libgcc_s_seh-1.dll",
          "libgmp-10.dll",
          "libpcre2-8-0.dll",
          "libstdc++-6.dll",
          "libwinpthread-1.dll",
          "libzstd-1.dll",
        ],
      },
      "linux-x64": {
        file: "opengrep_linux_x86",
        size: 161695104,
        // From GitHub's release digest, not verified locally.
        sha256: "d6a68a84c01a3d8ee933f60847decf1b4d0fd7791a26833b32b95922baf28974",
        kind: "raw",
        program: "opengrep_linux_x86",
        keep: [],
      },
      "linux-arm64": {
        file: "opengrep_linux_aarch64",
        size: 165911416,
        // From GitHub's release digest, not verified locally.
        sha256: "3abfc87d66f208efd143a1b408d489af934cea7d9968ab1f37dca001f9886092",
        kind: "raw",
        program: "opengrep_linux_aarch64",
        keep: [],
      },
      "darwin-x64": {
        file: "opengrep_osx_x86",
        size: 167123072,
        // From GitHub's release digest, not verified locally.
        sha256: "4009b6fa5c45e027835b54837eedf7aa5ea7d778c9f98f27cfbc463b2a0da",
        kind: "raw",
        program: "opengrep_osx_x86",
        keep: [],
      },
      "darwin-arm64": {
        file: "opengrep_osx_arm64",
        size: 175536424,
        // From GitHub's release digest, not verified locally.
        sha256: "0beb60121c3f1702c0aee34c0a7ca02599902f16676f54e4a8648f19378f19bdd",
        kind: "raw",
        program: "opengrep_osx_arm64",
        keep: [],
      },
    },
    licenceFiles: [],
  },
  gitleaks: {
    tool: "gitleaks",
    version: "8.30.1",
    repo: "gitleaks/gitleaks",
    tag: "v8.30.1",
    assets: {
      "win32-x64": {
        file: "gitleaks_8.30.1_windows_x64.zip",
        size: 8438883,
        sha256: "d29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e",
        kind: "zip",
        program: "gitleaks.exe",
        keep: [],
      },
      "win32-arm64": {
        file: "gitleaks_8.30.1_windows_arm64.zip",
        size: 7701820,
        sha256: "b95f5e4f5c425cedca7ee203d9afd29597e692c492a12ed42f970537c72cc0f",
        kind: "zip",
        program: "gitleaks.exe",
        keep: [],
      },
      "linux-x64": {
        file: "gitleaks_8.30.1_linux_x64.tar.gz",
        size: 8230402,
        sha256: "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
        kind: "tar.gz",
        program: "gitleaks",
        keep: [],
      },
      "linux-arm64": {
        file: "gitleaks_8.30.1_linux_arm64.tar.gz",
        size: 7601421,
        sha256: "e4a487ee7ccd7d3f7a7f8ec57610aa036693bdaee924210b3aee62570fb4b080",
        kind: "tar.gz",
        program: "gitleaks",
        keep: [],
      },
      "darwin-x64": {
        file: "gitleaks_8.30.1_darwin_x64.tar.gz",
        size: 8359235,
        sha256: "dfe101a4db2255c20fc85120ac7f3d25e4342c3c20af2f9c20a18081af1952709",
        kind: "tar.gz",
        program: "gitleaks",
        keep: [],
      },
      "darwin-arm64": {
        file: "gitleaks_8.30.1_darwin_arm64.tar.gz",
        size: 7897593,
        sha256: "b40ab0ae55c505963e365f271a8d3846efbc170aa16f2607df610a9aeb6a5",
        kind: "tar.gz",
        program: "gitleaks",
        keep: [],
      },
    },
    // gitleaks keeps its own `LICENSE` beside each Managed copy.
    licenceFiles: ["LICENSE"],
  },
  "osv-scanner": {
    tool: "osv-scanner",
    version: "2.7.1",
    repo: "google/osv-scanner",
    tag: "v2.7.1",
    assets: {
      "win32-x64": {
        file: "osv-scanner_windows_amd64.exe",
        size: 59462656,
        sha256: "7121dcf420aefbbf89a7f0050c4d3094e079ff93afd334dfc96f16b02ec85800",
        kind: "raw",
        program: "osv-scanner_windows_amd64.exe",
        keep: [],
      },
      "win32-arm64": {
        file: "osv-scanner_windows_arm64.exe",
        size: 54770176,
        sha256: "5f3998b55c9268f8468502bbcb60645038fd5b145ee5e6ae2a32e923afc7",
        kind: "raw",
        program: "osv-scanner_windows_arm64.exe",
        keep: [],
      },
      "linux-x64": {
        file: "osv-scanner_linux_amd64",
        size: 58187936,
        sha256: "fb7dab19a8bd9bbe5c318b9d4b7ee1820c9553a2bac202648a56efd2f6ee8",
        kind: "raw",
        program: "osv-scanner_linux_amd64",
        keep: [],
      },
      "linux-arm64": {
        file: "osv-scanner_linux_arm64",
        size: 54198432,
        sha256: "983d22fb4ad9724514e3fcc6acc983b5fa64c5ffa5b0d9f510c221c3ff81",
        kind: "raw",
        program: "osv-scanner_linux_arm64",
        keep: [],
      },
      "darwin-x64": {
        file: "osv-scanner_darwin_amd64",
        size: 59352784,
        sha256: "b8420d5485ba7926e9715bf9a5a2046e971d38eea75bf9090c3882dbc3b1b",
        kind: "raw",
        program: "osv-scanner_darwin_amd64",
        keep: [],
      },
      "darwin-arm64": {
        file: "osv-scanner_darwin_arm64",
        size: 55745714,
        sha256: "b22c02877a811c8f864e473aefa554932b7378f59e64d4a8648f19d4a864",
        kind: "raw",
        program: "osv-scanner_darwin_arm64",
        keep: [],
      },
    },
    licenceFiles: [],
  },
};

/** True when the manifest entry looks structurally valid (64-hex hash, size above 0). */
export function isValidAsset(asset: ToolAsset): boolean {
  return asset.file.length > 0 && asset.size > 0 && HEX64.test(asset.sha256) && asset.program.length > 0;
}

/** Hosts a download redirect may land on (spike check 11). */
export const ALLOWED_DOWNLOAD_HOSTS: readonly string[] = [
  "github.com",
  "release-assets.githubusercontent.com",
];

/** How long one `ward` call waits for a needed download (spike check 13). */
export const DOWNLOAD_WAIT_MS = 40_000;

/** Official release URL for an asset, or the mirror form when one is set. */
export function releaseUrl(manifest: ToolManifest, asset: ToolAsset, mirror?: string): string {
  if (mirror !== undefined) {
    const base = mirror.endsWith("/") ? mirror.slice(0, -1) : mirror;
    return `${base}/${manifest.tool}/${manifest.version}/${asset.file}`;
  }
  return `https://github.com/${manifest.repo}/releases/download/${manifest.tag}/${asset.file}`;
}
