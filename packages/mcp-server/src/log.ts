import { redact } from "@hades/engine";
import { secrets } from "./env.js";

/** The only stdout path is the MCP transport; all logs go to stderr, redacted. */
export function log(level: string, message: string): void {
  let out = message;
  for (const secret of secrets()) {
    out = redact(out, secret);
  }
  process.stderr.write(`[hades] ${level} ${out}\n`);
}
