import { spawn } from "node:child_process";
import path from "node:path";
import { log } from "../../log.js";
import { findBrowser } from "./browser.js";
import type { DashboardMode } from "../server/http.js";

/**
 * The App window: Edge or Chrome started detached in app mode with its own
 * profile folder, so it gets its own taskbar entry with no tabs and no
 * address bar. Starting the browser never fails a tool call, and closing
 * the window never stops Hades: it is detached and unref'd.
 */

export type Launcher = (browser: string, args: string[]) => Promise<boolean> | boolean;

export function defaultLauncher(browser: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(browser, args, { detached: true, stdio: "ignore", shell: false });
    } catch (error) {
      log("error", `dashboard browser failed to start: ${error instanceof Error ? error.message : String(error)}`);
      resolve(false);
      return;
    }
    child.on("error", (error: Error) => {
      if (settled) return;
      settled = true;
      log("error", `dashboard browser failed to start: ${error.message}`);
      resolve(false);
    });
    // Resolved on spawn, never on exit: the window outlives the tool call.
    child.on("spawn", () => {
      if (settled) return;
      settled = true;
      resolve(true);
    });
    child.unref();
  });
}

function windowArgs(url: string, profileDir: string): string[] {
  return [`--app=${url}`, `--user-data-dir=${profileDir}`, "--no-first-run", "--no-default-browser-check"];
}

export interface DashboardControls {
  /** The Dashboard URL, or `undefined` when the server never started. */
  readonly url: string | undefined;
  /** False when `off` or the server failed to start. */
  readonly available: boolean;
  /** Why the dashboard is unavailable (for the `hades_dashboard` text). */
  readonly unavailableReason: string | undefined;
  /**
   * Open the window once for the Session (only in `auto`). Returns the note
   * line for the tool summary when no browser was found, else `undefined`.
   */
  onFirstCall(): Promise<string | undefined>;
  /** Open the window now (used by `hades_dashboard` in `auto` and `manual`). */
  open(): Promise<{ started: boolean; note: string }>;
}

export interface AppWindowOptions {
  mode: DashboardMode;
  url: string | undefined;
  hadesHome: string;
  env?: NodeJS.ProcessEnv;
  unavailableReason?: string;
  launcher?: Launcher;
  findBrowser?: () => string | undefined;
}

export function noBrowserNote(url: string): string {
  return `Hades dashboard: ${url} (no Edge or Chrome found to open it)`;
}

export class AppWindow implements DashboardControls {
  readonly url: string | undefined;
  readonly available: boolean;
  readonly unavailableReason: string | undefined;
  private readonly mode: DashboardMode;
  private readonly profileDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly launcher: Launcher;
  private readonly findBrowserFn: () => string | undefined;
  private opened = false;

  constructor(opts: AppWindowOptions) {
    this.mode = opts.mode;
    this.url = opts.url;
    this.available = opts.url !== undefined;
    this.unavailableReason = opts.unavailableReason;
    this.profileDir = path.join(opts.hadesHome, "dashboard-profile");
    this.env = opts.env ?? process.env;
    this.launcher = opts.launcher ?? defaultLauncher;
    const env = this.env;
    this.findBrowserFn = opts.findBrowser ?? (() => findBrowser(env));
  }

  async onFirstCall(): Promise<string | undefined> {
    if (this.mode !== "auto" || this.opened) return undefined;
    this.opened = true;
    const result = await this.open();
    return result.note === "" ? undefined : result.note;
  }

  async open(): Promise<{ started: boolean; note: string }> {
    if (this.url === undefined) return { started: false, note: "" };
    // An explicit open also consumes the auto first-call state, so a first
    // call that is itself `hades_dashboard` launches only once.
    this.opened = true;
    const browser = this.findBrowserFn();
    if (browser === undefined) return { started: false, note: noBrowserNote(this.url) };
    try {
      const started = await this.launcher(browser, windowArgs(this.url, this.profileDir));
      if (!started) {
        return { started: false, note: `Hades dashboard: ${this.url} (the browser window could not be started)` };
      }
    } catch (error) {
      log("error", `dashboard browser failed to start: ${error instanceof Error ? error.message : String(error)}`);
      return { started: false, note: `Hades dashboard: ${this.url} (the browser window could not be started)` };
    }
    return { started: true, note: "" };
  }
}
