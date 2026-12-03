import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Locate the Hades Opengrep rule pack (`packages/engine/rules/opengrep`).
 *
 * Resolves `../../rules/opengrep` from `src/runners/` and from
 * `dist/runners/` (same depth), so it works under Vitest and in the build
 * without a copy step. Opengrep loads only `*.yaml` from the folder;
 * fixture files beside the rules are not configs.
 */
export function rulePackDir(): string {
  // `import.meta.dirname` needs Node 20.11+; `fileURLToPath` works on the
  // whole declared `>=20` range.
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "rules", "opengrep");
}
