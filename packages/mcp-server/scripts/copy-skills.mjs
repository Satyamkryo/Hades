import { cpSync, existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, "..");
const repoRoot = path.resolve(pkgDir, "..", "..");
const src = path.join(repoRoot, "skills");
const dst = path.join(pkgDir, "dist", "skills");

rmSync(dst, { recursive: true, force: true });
if (!existsSync(src)) {
  mkdirSync(dst, { recursive: true });
  process.exit(0);
}
cpSync(src, dst, {
  recursive: true,
  dereference: false,
  filter: (p) => {
    try {
      return !lstatSync(p).isSymbolicLink();
    } catch {
      return true;
    }
  },
});
