// Usage: node verify.mjs <mcpUrl> <token> <project>
// e.g.   node verify.mjs http://127.0.0.1:3939/mcp $ASTRA_TOKEN demo

import { readFileSync } from "node:fs";

const readOnly = process.argv[2] === "--read-only";
const [mcpUrl, token, project] = readOnly
  ? ["http://127.0.0.1:3939/mcp", readFileSync("/data/token.txt", "utf8").trim(), "demo"]
  : process.argv.slice(2);

if (readOnly) {
  const response = await fetch(mcpUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  });
  if (response.status !== 401) throw new Error("Expected HTTP 401 without credentials");
}
if (!mcpUrl || !token || !project) {
  console.error("usage: node verify.mjs <mcpUrl> <token> <project>");
  process.exit(2);
}

let nextId = 0;
let mcpSessionId = "";

async function rpc(method, params) {
  const id = ++nextId;
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`
  };
  if (mcpSessionId) headers["Mcp-Session-Id"] = mcpSessionId;
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
  });
  const sid = res.headers.get("mcp-session-id");
  if (sid) mcpSessionId = sid;
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${method} failed: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  const msg = JSON.parse(text);
  if (msg.error) {
    throw new Error(`${method} failed: ${msg.error.message || JSON.stringify(msg.error)}`);
  }
  return msg.result;
}

async function callToolRaw(name, args) {
  return rpc("tools/call", { name, arguments: args });
}

function unwrapTool(result) {
  if (result?.structuredContent !== undefined) return result.structuredContent;
  const text = result?.content?.find((c) => c.type === "text")?.text;
  if (text) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return result;
}

const init = await rpc("initialize", {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "astra-docker-verify", version: "0.1.0" }
});
console.log(`initialize ok: ${init?.serverInfo?.name} ${init?.serverInfo?.version}`);

await fetch(mcpUrl, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
    ...(mcpSessionId ? { "Mcp-Session-Id": mcpSessionId } : {})
  },
  body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
});

const tools = await rpc("tools/list");
const toolNames = (tools?.tools || []).map((t) => t.name);
console.log(`tools/list ok: ${toolNames.join(", ")}`);
if (JSON.stringify(toolNames) !== JSON.stringify(["list_projects", "run_code"])) {
  throw new Error(`Expected tools [list_projects, run_code], got [${toolNames.join(", ")}]`);
}

const projects = unwrapTool(await callToolRaw("list_projects", {}));
const names = (Array.isArray(projects) ? projects : []).map((p) => p.project);
console.log(`list_projects: ${names.join(", ") || "(empty)"}`);
if (!names.includes(project)) {
  console.error(`FAIL: project "${project}" not in list_projects`);
  process.exit(1);
}

const selected = projects.find((p) => p.project === project);
if (readOnly || selected.mode === "readonly") {
  if (readOnly && selected.mode !== "readonly") {
    throw new Error("Expected the default demo project to be in readonly mode");
  }
  const blocked = await callToolRaw("run_code", { project, code: "return 1 + 1;" });
  const blockedData = unwrapTool(blocked);
  if (!blocked?.isError && blockedData?.ok !== false) {
    throw new Error("Expected run_code to be blocked for readonly project");
  }
  console.log("Read-only verification passed (run_code blocked as expected)");
  process.exit(0);
}

const runRes = await callToolRaw("run_code", {
  project,
  code: "return { sum: 1 + 2, cwd: typeof pwd === 'function' ? pwd() : '' };",
  timeout_ms: 30000
});
const payload = unwrapTool(runRes);
if (runRes?.isError || payload?.ok === false) {
  console.error(`FAIL: run_code error: ${payload?.error || JSON.stringify(payload)}`);
  process.exit(1);
}
if (payload?.result?.sum !== 3) {
  console.error(`FAIL: unexpected run_code result: ${JSON.stringify(payload)}`);
  process.exit(1);
}
console.log(`run_code ok: ${JSON.stringify(payload.result)}`);
console.log("VERIFY PASS");
