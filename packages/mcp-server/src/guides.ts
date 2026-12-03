import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const GUIDES = {
  judgment: "judgment/SKILL.md",
  "explain-line": "explain-line/SKILL.md",
  "history-question": "history-question/SKILL.md",
  "summon-and-guard": "summon-and-guard/SKILL.md",
  warding: "warding/SKILL.md",
  archive: "archive/SKILL.md",
  cerberus: "cerberus/SKILL.md",
} as const;

export type GuideName = keyof typeof GUIDES;

export const KNOWN_GUIDES: GuideName[] = Object.keys(GUIDES) as GuideName[];

/** Default skills copy next to the built output (`dist/skills/`). */
export function defaultSkillsDir(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "skills");
}

/** True only for one of the four known guide names. Never builds a path from input. */
export function isKnownGuide(name: string): name is GuideName {
  return Object.hasOwn(GUIDES, name);
}

/** Shown when a known guide has no file yet. */
export const GUIDE_NOT_WRITTEN = "This guide has not been written yet; continue without it.";

export interface GuideResult {
  name: string;
  available: boolean;
  text?: string;
  known: GuideName[];
}

/** Read a guide from the package skills copy. Unknown names never touch the file system. */
export async function readGuide(name: string, skillsDir: string): Promise<GuideResult> {
  if (!isKnownGuide(name)) {
    return { name, available: false, known: KNOWN_GUIDES };
  }
  const file = path.join(skillsDir, GUIDES[name]);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { name, available: false, text: GUIDE_NOT_WRITTEN, known: KNOWN_GUIDES };
    }
    throw error;
  }
  return { name, available: true, text, known: KNOWN_GUIDES };
}
