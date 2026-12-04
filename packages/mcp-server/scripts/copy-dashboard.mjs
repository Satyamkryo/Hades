import { cpSync, existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, "..");
const repoRoot = path.resolve(pkgDir, "..", "..");

function copyTree(src, dst) {
  rmSync(dst, { recursive: true, force: true });
  if (!existsSync(src)) {
    mkdirSync(dst, { recursive: true });
    return;
  }
  mkdirSync(path.dirname(dst), { recursive: true });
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
}

// The pages, unchanged in look: the build's copy is what the server serves.
copyTree(path.join(pkgDir, "src", "dashboard", "ui"), path.join(pkgDir, "dist", "dashboard", "ui"));

// The images and icons the pages reference, kept in the same layout.
const assets = path.join(pkgDir, "dist", "dashboard", "assets");
copyTree(path.join(repoRoot, "assets", "hiro"), path.join(assets, "hiro"));
copyTree(path.join(repoRoot, "assets", "dashboard"), path.join(assets, "dashboard"));
copyTree(path.join(repoRoot, "assets", "icons", "dashboard"), path.join(assets, "icons", "dashboard"));
copyTree(path.join(repoRoot, "assets", "icons", "hades.ico"), path.join(assets, "icons", "hades.ico"));
