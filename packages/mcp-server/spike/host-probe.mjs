// Throwaway spike probe (task 1.3). Plain JS, not shipped, no build needed.
// Run by Kiro CLI / Kiro IDE as an MCP stdio server to measure:
//  - whether a tool call has a time limit and whether progress resets it,
//  - which ${VAR} reference syntax Kiro expands in mcp.json `env`.
// probe_env NEVER returns values, only the statuses expanded|literal|empty|missing.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

const PROBE_LOG = "E:/Hades-spike/probe.log";

const stamp = () => new Date().toISOString();
// Every timestamped line goes to stderr AND is appended to PROBE_LOG
// (folder created if missing; append only, never overwrite; statuses only, never values).
const log = (msg) => {
  const line = `[hades-probe] ${stamp()} ${msg}\n`;
  process.stderr.write(line);
  try {
    mkdirSync(dirname(PROBE_LOG), { recursive: true });
    appendFileSync(PROBE_LOG, line, "utf8");
  } catch (err) {
    process.stderr.write(
      `[hades-probe] ${stamp()} log-file write failed: ${String(err?.message ?? err)}\n`,
    );
  }
};

const server = new McpServer({ name: "hades-probe", version: "0.0.0" });

server.registerTool(
  "probe_wait",
  {
    description:
      "Spike probe: wait N seconds, sending a progress notification every 10s when progress is true.",
    inputSchema: {
      seconds: z.number().int().min(1).max(900),
      progress: z.boolean().default(false),
    },
    outputSchema: {
      seconds: z.number(),
      ticks: z.number(),
      aborted: z.boolean(),
    },
  },
  async ({ seconds, progress }, extra) => {
    const token = extra._meta?.progressToken;
    const start = Date.now();
    log(`probe_wait start seconds=${seconds} progress=${progress} token=${String(token)}`);
    let ticks = 0;
    let aborted = false;
    let nextTickAt = 10;
    while (Date.now() - start < seconds * 1000) {
      if (extra.signal.aborted) {
        aborted = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const elapsed = Math.floor((Date.now() - start) / 1000);
      if (progress && token !== undefined && elapsed >= nextTickAt) {
        ticks += 1;
        log(`probe_wait tick elapsed=${elapsed}s of ${seconds}s`);
        await extra.sendNotification({
          method: "notifications/progress",
          params: {
            progressToken: token,
            progress: elapsed,
            total: seconds,
            message: `probe_wait ${elapsed}/${seconds}s`,
          },
        });
        nextTickAt += 10;
      }
    }
    if (extra.signal.aborted) aborted = true;
    log(`probe_wait finish seconds=${seconds} ticks=${ticks} aborted=${aborted}`);
    return {
      content: [
        {
          type: "text",
          text: `waited ${seconds}s, sent ${ticks} progress ticks, aborted=${aborted}`,
        },
      ],
      structuredContent: { seconds, ticks, aborted },
    };
  },
);

const PROBE_NAMES = ["HADES_PROBE_VAR", "HADES_PROBE_UNSET", "HADES_PROBE_INHERIT"];

function classify(name) {
  const value = process.env[name];
  if (value === undefined) return "missing";
  if (value === "") return "empty";
  if (/^\$\{[^}]+\}$/.test(value)) return "literal";
  return "expanded";
}

server.registerTool(
  "probe_env",
  {
    description:
      "Spike probe: report for each probe variable only whether it arrived expanded, literal (still ${...}), empty or missing. Never returns values.",
    inputSchema: {},
    outputSchema: {
      HADES_PROBE_VAR: z.enum(["expanded", "literal", "empty", "missing"]),
      HADES_PROBE_UNSET: z.enum(["expanded", "literal", "empty", "missing"]),
      HADES_PROBE_INHERIT: z.enum(["expanded", "literal", "empty", "missing"]),
    },
  },
  async () => {
    const statuses = Object.fromEntries(PROBE_NAMES.map((n) => [n, classify(n)]));
    log(`probe_env ${PROBE_NAMES.map((n) => `${n}=${statuses[n]}`).join(" ")}`);
    return {
      content: [
        {
          type: "text",
          text: PROBE_NAMES.map((n) => `${n}: ${statuses[n]}`).join("\n"),
        },
      ],
      structuredContent: statuses,
    };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
log("ready (pid " + process.pid + ")");
