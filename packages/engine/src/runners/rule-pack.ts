import path from "node:path";

/**
 * Locate the Hades Opengrep rule pack (`packages/engine/rules/opengrep`).
 *
 * Resolves `../../rules/opengrep` from `src/runners/` and from
 * `dist/runners/` (same depth), so it works under Vitest and in the build
 * without a copy step. Opengrep loads only `*.yaml` from the folder;
 * fixture files beside the rules are not configs.
 */
export function rulePackDir(): string {
  return path.resolve(import.meta.dirname, "..", "..", "rules", "opengrep");
}
