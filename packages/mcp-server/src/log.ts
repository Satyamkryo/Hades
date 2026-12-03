import { makeSecretRedactor } from "@hades/engine";

/** The only stdout path is the MCP transport; all logs go to stderr, redacted. */
export function log(level: string, message: string): void {
  const out = makeSecretRedactor(process.env).text(message);
  process.stderr.write(`[hades] ${level} ${out}\n`);
}
