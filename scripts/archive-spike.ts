// Kiro hook and steering spike for the Archive (spec: archive-cerberus, task 1.1, requirement 1.1).
//
//   npm run archive-spike
//
// Makes a throwaway git repo `hades-archive-spike-*` in the OS temp directory with two source
// files, a fileMatch steering file and a v1 hook file holding three spike hooks, then prints the
// repo path, the exact sample warning text and the prompts to send in Kiro IDE (task 1.2).
// It writes nothing outside that folder and never touches ~/.hades. Delete the folder in task 1.4.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Every character of the Requirement 10.5 safe set: letters, digits, space, `.`, `,`, `:`, `/`, `_`, `-`. */
export const SAMPLE_WARNING =
  "Hades Archive spike: src/spike_a.js has 3 fixes, 1 revert - fix 9f8e7d6. Tell the user before changing it.";

const SAFE = /^[A-Za-z0-9 .,:\/_-]+$/;
if (!SAFE.test(SAMPLE_WARNING)) throw new Error("sample warning leaves the safe set");

const MARKER = "hades-archive:v1 hook";

// Hook A (Pre Tool Use on the `write` category). The command must survive cmd, PowerShell and sh
// inside double quotes, so the script uses no `$`, `%`, `!`, backtick or double quote. It prints
// the start of the raw event JSON (to learn the path form), the tool name and any path field.
const NODE_PRE_TOOL =
  "node -e \"let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{let j={};try{j=JSON.parse(d)}catch(e){}" +
  "let i=j.tool_input||{};console.log('HADES-SPIKE-A pre tool use: tool='+j.tool_name+' path='+(i.path||i.file_path||i.filePath||i.target_file||''));" +
  "console.log('HADES-SPIKE-A event: '+d.slice(0,1200))});setTimeout(()=>process.exit(0),3000)\"";

// Hook C (File Save, node). Prints the sample text plus the start of the event JSON.
const NODE_FILE_SAVE =
  "node -e \"let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{console.log('HADES-SPIKE-C " +
  SAMPLE_WARNING +
  "');console.log('HADES-SPIKE-C event: '+d.slice(0,1200))});setTimeout(()=>process.exit(0),3000)\"";

const hookFile = {
  version: "v1",
  hooks: [
    {
      name: "Hades spike A: pre tool use",
      description: MARKER,
      trigger: "PreToolUse",
      matcher: "write",
      action: { type: "command", command: NODE_PRE_TOOL },
      timeout: 5,
      enabled: true,
    },
    {
      name: "Hades spike B: file save echo",
      description: MARKER,
      trigger: "PostFileSave",
      // Matches on the file name only, so it fires whatever form (relative, absolute, / or \) the path has.
      matcher: "spike_a\\.js$",
      action: { type: "command", command: `echo HADES-SPIKE-B ${SAMPLE_WARNING}` },
      timeout: 5,
      enabled: true,
    },
    {
      name: "Hades spike C: file save node",
      description: MARKER,
      trigger: "PostFileSave",
      matcher: "spike_a\\.js$",
      action: { type: "command", command: NODE_FILE_SAVE },
      timeout: 5,
      enabled: true,
    },
  ],
};

const steering = [
  "---",
  "inclusion: fileMatch",
  'fileMatchPattern: ["src/spike_a.js"]',
  "---",
  "<!-- hades-archive:v1 steering -->",
  "# Hades Archive spike",
  "",
  "This is a throwaway spike repo. When this steering file is loaded, end your reply with the",
  "line HADES-SPIKE-STEERING-LOADED so the spike can see that it was loaded.",
  "",
].join("\n");

function git(repo: string, args: string[]): void {
  // GIT_* location overrides of the calling shell must never leak into the
  // spike repo commands (same list as the test repo helper).
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
  ] as const) {
    delete env[name];
  }
  execFileSync("git", ["-C", repo, ...args], { stdio: ["ignore", "ignore", "pipe"], env });
}

const repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hades-archive-spike-")));
mkdirSync(path.join(repo, "src"));
mkdirSync(path.join(repo, ".kiro", "steering"), { recursive: true });
mkdirSync(path.join(repo, ".kiro", "hooks"), { recursive: true });
writeFileSync(path.join(repo, "src", "spike_a.js"), "export function a(x) {\n  return x + 1;\n}\n");
writeFileSync(path.join(repo, "src", "spike_b.js"), "export function b(x) {\n  return x * 2;\n}\n");
writeFileSync(path.join(repo, ".kiro", "steering", "hades-archive.md"), steering);
writeFileSync(path.join(repo, ".kiro", "hooks", "hades-archive.json"), `${JSON.stringify(hookFile, null, 2)}\n`);

git(repo, ["init", "-q"]);
git(repo, ["add", "src"]);
git(repo, ["-c", "user.name=Hades spike", "-c", "user.email=spike@example.invalid", "commit", "-q", "-m", "spike files"]);

const out = [
  `Spike repo: ${repo}`,
  "",
  "Sample warning text (hooks B and C should print it exactly, after their HADES-SPIKE-B / HADES-SPIKE-C prefix):",
  SAMPLE_WARNING,
  "",
  "Open the repo folder in Kiro IDE, then:",
  "  1. Prompt: Edit src/spike_a.js: add one comment line at the top.",
  "  2. No prompt: edit src/spike_a.js yourself in the editor and save it with Ctrl+S.",
  "  3. Prompt: Edit src/spike_b.js: add one comment line at the top.",
  "Then add an unknown top-level field to .kiro/hooks/hades-archive.json and check that Kiro still lists the hooks.",
  "",
];
process.stdout.write(out.join("\n"));
