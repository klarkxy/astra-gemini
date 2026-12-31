import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

const SENSITIVE_KEYS = [
  "ASTRA_TOKEN",
  "KIMI_BRIDGE_TOKEN",
  "ASTRA_ADMIN_KEY",
  "ASTRA_JOIN_TOKEN",
  "ASTRA_MCP_PATH_TOKEN",
  "ASTRA_UPSTREAM_TOKEN",
  "ASTRA_RENDEZVOUS_TOKEN",
  "ASTRA_LAUNCH_ID",
  "TUNNEL_TOKEN"
];

function parseFakeFlags(argv) {
  let dialect = "cap";
  let version = "doro 0.1.0-fake";
  let logFile = "";
  let failVersion = false;
  const rest = [];
  for (const arg of argv) {
    if (arg.startsWith("--fake-dialect=")) {
      dialect = arg.slice("--fake-dialect=".length);
    } else if (arg.startsWith("--fake-version=")) {
      version = arg.slice("--fake-version=".length);
    } else if (arg.startsWith("--fake-log=")) {
      logFile = arg.slice("--fake-log=".length);
    } else if (arg === "--fake-fail-version") {
      failVersion = true;
    } else {
      rest.push(arg);
    }
  }
  return { dialect, version, logFile, failVersion, rest };
}

function appendLog(logFile, record) {
  if (!logFile) return;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, JSON.stringify(record) + "\n", "utf8");
  } catch {
    // ignore log errors in test helper
  }
}

const { dialect, version, logFile, failVersion, rest } = parseFakeFlags(process.argv.slice(2));

if (rest[0] === "--version" || rest[0] === "version") {
  appendLog(logFile, { event: "probe-version", pid: process.pid, argv: rest });
  if (failVersion) {
    process.stderr.write("fake doro version error\n");
    process.exit(1);
  }
  process.stdout.write(`${version}\n`);
  process.exit(0);
}

if (rest[0] === "mcp" && (rest.includes("--help") || rest.includes("-h"))) {
  if (dialect === "cap") {
    process.stdout.write(
      "Usage: doro mcp [flags]\n  --config string\n  --cap string\n  --trust-mode\n  --timeout duration\n"
    );
  } else if (dialect === "preset") {
    process.stderr.write(
      "Usage of doro mcp:\n  -config string\n  -preset string\n  -trust-mode\n  -timeout duration\n"
    );
  } else {
    process.stdout.write("Usage: doro mcp\n");
  }
  process.exit(0);
}

if (rest[0] !== "mcp") {
  process.stderr.write(`Unknown subcommand: ${rest[0] || ""}\n`);
  process.exit(2);
}

let configPath = "";
for (let i = 1; i < rest.length; i++) {
  if ((rest[i] === "--config" || rest[i] === "-config") && rest[i + 1]) {
    configPath = rest[i + 1];
    break;
  }
}

let config = null;
if (configPath && fs.existsSync(configPath)) {
  try {
    config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    config = null;
  }
}

const leakedSensitiveEnv = {};
for (const key of SENSITIVE_KEYS) {
  if (Object.hasOwn(process.env, key)) {
    leakedSensitiveEnv[key] = process.env[key];
  }
}

appendLog(logFile, {
  event: "start",
  pid: process.pid,
  dialect,
  cwd: process.cwd(),
  argv: rest,
  configPath,
  config,
  leakedSensitiveEnv
});

const sessions = new Map();
let callCount = 0;

const server = new Server(
  { name: "fake-doro", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "run_code",
      description: "Fake doro run_code tool for tests",
      inputSchema: {
        type: "object",
        required: ["code"],
        properties: {
          code: { type: "string" },
          inputs: { type: "object", properties: {} },
          session: { type: "string" },
          timeout_ms: { type: "number" }
        }
      }
    }
  ]
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name !== "run_code") {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: `Unknown tool: ${request.params.name}` }) }]
    };
  }

  const args = request.params.arguments || {};
  const code = String(args.code || "");
  const inputs = args.inputs && typeof args.inputs === "object" ? args.inputs : {};
  const requestedSession = typeof args.session === "string" && args.session.trim() ? args.session.trim() : "";
  const sessionKey = requestedSession === "new" ? `s-${Date.now()}-${++callCount}` : requestedSession;
  if (sessionKey && !sessions.has(sessionKey)) {
    sessions.set(sessionKey, {});
  }
  const sessionStore = sessionKey ? sessions.get(sessionKey) : {};
  const timeoutMs = Number.isInteger(args.timeout_ms) && args.timeout_ms > 0 ? args.timeout_ms : 0;

  callCount += 1;
  appendLog(logFile, {
    event: "call",
    pid: process.pid,
    callCount,
    session: sessionKey || null,
    inputs,
    timeout_ms: args.timeout_ms ?? null
  });

  const crash = () => {
    process.exit(1);
  };

  try {
    const fn = new AsyncFunction(
      "inputs",
      "session",
      "fs",
      "path",
      "delay",
      "cwd",
      "pid",
      "config",
      "configPath",
      "leakedSensitiveEnv",
      "crash",
      code
    );
    const execPromise = fn(
      inputs,
      sessionStore,
      fs,
      path,
      delay,
      process.cwd(),
      process.pid,
      config,
      configPath,
      leakedSensitiveEnv,
      crash
    );

    let result;
    if (timeoutMs > 0) {
      let timer;
      try {
        result = await Promise.race([
          execPromise,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              const err = new Error(`Execution timed out after ${timeoutMs}ms`);
              err.timedOut = true;
              reject(err);
            }, timeoutMs);
          })
        ]);
      } finally {
        clearTimeout(timer);
      }
    } else {
      result = await execPromise;
    }

    const payload = {
      ok: true,
      pid: process.pid,
      dialect,
      ...(sessionKey ? { session: sessionKey } : {}),
      result: result === undefined ? null : result
    };
    return {
      isError: false,
      structuredContent: payload,
      content: [{ type: "text", text: JSON.stringify(payload) }]
    };
  } catch (err) {
    const payload = {
      ok: false,
      pid: process.pid,
      ...(err?.timedOut ? { timedOut: true } : {}),
      error: err?.message || String(err)
    };
    return {
      isError: true,
      structuredContent: payload,
      content: [{ type: "text", text: JSON.stringify(payload) }]
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
