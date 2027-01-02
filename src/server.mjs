import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { createGeminiStatus } from "./gemini-status.mjs";
import { createDoroRunner } from "./doro-runner.mjs";
import {
  buildMcpSessionEchoHeaders,
  corsHeaders,
  createStatelessMcpServer,
  extractMcpSessionId,
  handleClassicStatelessRpc,
  handleModernRpc,
  loadStreamableHttpTransport,
  readRpcBody,
  sendJson as sendMcpJson
} from "./mcp-protocol.mjs";
import { deleteProject, getProject, listProjects, loadProjectsConfig, upsertProject } from "./registry.mjs";
import { createToolQueue } from "./tool-queue.mjs";
import { prepareDataRoot, resolveDataRoot, resolveProjectsConfigPath } from "./data-root.mjs";
import { loadSettings, saveSettings } from "./settings.mjs";
import { checkEnvironmentAsync, createTunnelManager } from "./tunnel.mjs";
import { createTreeManager, PROTOCOL_VERSION } from "./tree.mjs";
import { loadIdentity } from "./identity.mjs";
import { createRemoteManager } from "./remote.mjs";
import { createOAuthServer } from "./oauth.mjs";
import { hardenSecretFiles, writeSecretFile } from "./secure-file.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = path.join(__dirname, "ui.html");

const DEFAULT_MCP_VERSION = "2025-11-25";
const { name, version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const SERVER_INFO = { name, version };
const MCP_STATE = { serverName: name, version };
const ADMIN_WINDOW_MS = 10 * 60 * 1000;
const ADMIN_FAIL_LIMIT = 10;
const SSE_KEEPALIVE_MS = 25_000;
const PUBLIC_UI_HEADERS = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store"
};

const SERVER_INSTRUCTIONS = [
  "Astra Gemini is a multi-node local and subtree codebase bridge powered by Doro Mode.",
  "1. Call list_projects first to discover local aliases and online '<nodeId>/<project>' subtree projects.",
  "2. Call run_code on projects with mode='direct' to execute JavaScript in a persistent doro window confined to the project root (pass session to keep state across turns, or omit for ephemeral runs).",
  "3. Projects with mode='readonly' block run_code until switched to direct mode in the Astra Gemini console."
].join("\n");

const TOOLS = [
  {
    name: "list_projects",
    description: "List all registered local projects and online subtree projects across connected Astra Gemini nodes.",
    annotations: { title: "List Projects", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "run_code",
    description: "Execute JavaScript in a persistent doro MCP window confined to a direct-mode project root (blocked for readonly projects).",
    annotations: { title: "Run Code (Doro Mode)", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: "object",
      required: ["project", "code"],
      properties: {
        project: { type: "string", description: "Project alias (or '<childNode>/<project>' for subtree nodes)." },
        code: { type: "string", description: "JavaScript source code to evaluate inside the project's persistent doro window." },
        inputs: {
          type: "object",
          description: "Optional JSON object exposed to the script as per-turn inputs.",
          properties: {},
          additionalProperties: true
        },
        session: { type: "string", description: "Optional named session to persist variables across calls; pass \"new\" for a unique session, or omit for ephemeral." },
        timeout_ms: { type: "number", description: "Optional per-call execution timeout in milliseconds (1000-600000; omit or pass 0 to use server default)." }
      }
    }
  }
];

function mergeHeadersWithVary(baseHeaders = {}, extraHeaders = {}) {
  const merged = {};
  const varyTokens = [];
  const seenVary = new Set();
  const addVary = (raw) => {
    if (raw === undefined || raw === null) return;
    const parts = Array.isArray(raw) ? raw : [raw];
    for (const part of parts) {
      for (const token of String(part).split(",")) {
        const trimmed = token.trim();
        if (!trimmed) continue;
        if (trimmed === "*") {
          varyTokens.length = 0;
          varyTokens.push("*");
          seenVary.clear();
          seenVary.add("*");
          return;
        }
        const lower = trimmed.toLowerCase();
        if (!seenVary.has("*") && !seenVary.has(lower)) {
          seenVary.add(lower);
          varyTokens.push(trimmed);
        }
      }
    }
  };
  for (const [k, v] of Object.entries(baseHeaders)) {
    if (v === undefined) continue;
    if (k.toLowerCase() === "vary") addVary(v);
    else merged[k] = v;
  }
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v === undefined) continue;
    if (k.toLowerCase() === "vary") addVary(v);
    else merged[k] = v;
  }
  if (varyTokens.length > 0) {
    merged.Vary = varyTokens.join(", ");
  }
  return merged;
}

function isJsonContentType(headerVal) {
  if (typeof headerVal !== "string") return false;
  const mediaType = headerVal.split(";")[0].trim().toLowerCase();
  return mediaType === "application/json" || (mediaType.startsWith("application/") && mediaType.endsWith("+json"));
}

function sendJson(req, res, status, obj, extraHeaders = {}) {
  const rawBuf = Buffer.from(JSON.stringify(obj), "utf8");
  const acceptEnc = String(req?.headers?.["accept-encoding"] || "");
  const isHead = req?.method === "HEAD";
  if (rawBuf.length > 1024 && /\bgzip\b/i.test(acceptEnc)) {
    const gz = zlib.gzipSync(rawBuf, { level: 6 });
    res.writeHead(
      status,
      mergeHeadersWithVary(
        {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Encoding": "gzip",
          Vary: "Accept-Encoding",
          "Content-Length": gz.length
        },
        extraHeaders
      )
    );
    if (isHead) res.end();
    else res.end(gz);
    return;
  }
  res.writeHead(
    status,
    mergeHeadersWithVary(
      {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": rawBuf.length
      },
      extraHeaders
    )
  );
  if (isHead) res.end();
  else res.end(rawBuf);
}

function sendRaw(req, res, status, bodyText, extraHeaders = {}) {
  if (!bodyText) {
    res.writeHead(status, mergeHeadersWithVary({ "Content-Length": 0 }, extraHeaders));
    res.end();
    return;
  }
  const rawBuf = Buffer.from(String(bodyText), "utf8");
  const acceptEnc = String(req?.headers?.["accept-encoding"] || "");
  const isHead = req?.method === "HEAD";
  if (rawBuf.length > 1024 && /\bgzip\b/i.test(acceptEnc)) {
    const gz = zlib.gzipSync(rawBuf, { level: 6 });
    res.writeHead(
      status,
      mergeHeadersWithVary(
        {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Encoding": "gzip",
          Vary: "Accept-Encoding",
          "Content-Length": gz.length
        },
        extraHeaders
      )
    );
    if (isHead) res.end();
    else res.end(gz);
    return;
  }
  res.writeHead(
    status,
    mergeHeadersWithVary(
      {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": rawBuf.length
      },
      extraHeaders
    )
  );
  if (isHead) res.end();
  else res.end(rawBuf);
}

async function readBody(req, maxBytes = 10 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error("Request body too large.");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks);
  if (/gzip/i.test(String(req.headers["content-encoding"] || ""))) {
    return zlib.gunzipSync(raw).toString("utf8");
  }
  return raw.toString("utf8");
}

function readSecretFileIfPresent(dir, name) {
  try {
    return fs.readFileSync(path.join(dir, name), "utf8").trim();
  } catch {
    return "";
  }
}

function readConsolePage() {
  try {
    if (!fs.statSync(UI_HTML_PATH).isFile()) return null;
    return fs.readFileSync(UI_HTML_PATH);
  } catch {
    return null;
  }
}

function isDirectLocalhost(req) {
  if (req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.headers["cf-ray"]) {
    return false;
  }
  const addr = req.socket?.remoteAddress || "";
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function adminHostName(hostHeader) {
  const host = String(hostHeader || "").trim();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end === -1 ? "" : host.slice(1, end);
  }
  if (host.indexOf(":") !== host.lastIndexOf(":")) return host;
  return host.split(":")[0];
}

export function createBridgeServer(options = {}) {
  const root = options.bridgeRoot;
  const projectsConfigPath = resolveProjectsConfigPath(resolveDataRoot({ root }), options.projectsConfigPath);
  const bridgeRoot = prepareDataRoot({ root, projectsConfigPath });
  function checkConfiguration() {
    loadProjectsConfig(projectsConfigPath);
    loadSettings(bridgeRoot);
  }
  checkConfiguration();
  const port = Number(options.port || process.env.PORT || 3939);
  const authMode = options.authMode ?? process.env.AUTH_MODE ?? "bearer";
  let authToken = options.authToken ?? process.env.ASTRA_TOKEN ?? process.env.KIMI_BRIDGE_TOKEN ?? "";
  let joinToken = options.joinToken ?? process.env.ASTRA_JOIN_TOKEN ?? "";
  let adminKey = options.adminKey ?? process.env.ASTRA_ADMIN_KEY ?? "";
  let mcpPathToken = options.mcpPathToken ?? process.env.ASTRA_MCP_PATH_TOKEN;
  if (mcpPathToken === undefined) {
    mcpPathToken = readSecretFileIfPresent(bridgeRoot, "mcp-path.txt");
  }
  mcpPathToken = String(mcpPathToken || "").trim();
  const fixedNodeId = options.nodeId || null;
  hardenSecretFiles(bridgeRoot, projectsConfigPath);
  const startedAt = Date.now();
  const recentLogs = [];
  const adminFailures = [];
  let adminLockUntil = 0;
  let serverRef = null;
  let warnedNoJoinToken = false;
  let warnedPublicBaseFallback = false;

  const mcpSseClients = new Set();
  let mcpSseKeepAliveTimer = null;

  function stopMcpSseKeepAlive() {
    if (mcpSseKeepAliveTimer) {
      clearInterval(mcpSseKeepAliveTimer);
      mcpSseKeepAliveTimer = null;
    }
  }

  function ensureMcpSseKeepAlive() {
    if (mcpSseKeepAliveTimer) return;
    mcpSseKeepAliveTimer = setInterval(() => {
      for (const client of mcpSseClients) {
        if (client.res.writableEnded || client.res.destroyed) {
          mcpSseClients.delete(client);
          continue;
        }
        try {
          client.res.write(": ping\n\n");
        } catch {
          mcpSseClients.delete(client);
        }
      }
      if (mcpSseClients.size === 0) stopMcpSseKeepAlive();
    }, SSE_KEEPALIVE_MS);
    mcpSseKeepAliveTimer.unref?.();
  }

  function closeAllMcpSseClients() {
    stopMcpSseKeepAlive();
    for (const client of mcpSseClients) {
      mcpSseClients.delete(client);
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
  }

  if (authMode === "bearer" && !authToken) {
    throw new Error("AUTH_MODE=bearer requires ASTRA_TOKEN (or KIMI_BRIDGE_TOKEN) to be set.");
  }

  function recordLog(event, detail = "") {
    recentLogs.unshift({
      time: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
      event,
      detail: String(detail).slice(0, 200)
    });
    if (recentLogs.length > 60) recentLogs.length = 60;
  }

  const doroRunner = createDoroRunner({
    bridgeRoot,
    getSettings: () => loadSettings(bridgeRoot),
    doroBin: options.doroBin || "",
    onLog: recordLog
  });

  const tunnel = createTunnelManager(
    () => serverRef?.address?.()?.port || port,
    () => loadSettings(bridgeRoot).tunnel,
    { onLog: recordLog, ...(options.tunnelDeps || {}) }
  );

  const nodesFilePath = path.join(bridgeRoot, "nodes.json");
  function loadNodeBindings() {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(nodesFilePath, "utf8"));
    } catch {
      return {};
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out = {};
    let migrated = false;
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string") {
        out[k] = { secretHash: v };
        migrated = true;
      } else if (v && typeof v === "object" && typeof v.secretHash === "string") {
        out[k] = { secretHash: v.secretHash };
      }
    }
    if (migrated) {
      try {
        writeSecretFile(nodesFilePath, JSON.stringify(out, null, 2) + "\n");
      } catch {
        // ignore
      }
    }
    return out;
  }
  function saveNodeBindings(all) {
    writeSecretFile(nodesFilePath, JSON.stringify(all, null, 2) + "\n");
  }
  const nodeStore = {
    get(nodeId) {
      return loadNodeBindings()[nodeId] || null;
    },
    set(nodeId, hash) {
      const all = loadNodeBindings();
      all[nodeId] = { secretHash: hash };
      saveNodeBindings(all);
    },
    delete(nodeId) {
      const all = loadNodeBindings();
      if (Object.hasOwn(all, nodeId)) {
        delete all[nodeId];
        saveNodeBindings(all);
      }
    }
  };

  function configuredPublicUrl() {
    const s = loadSettings(bridgeRoot);
    const configured =
      options.publicUrl ||
      s.publicUrl ||
      process.env.ASTRA_PUBLIC_URL ||
      (s.tunnel && s.tunnel.mode === "named" ? s.tunnel.publicUrl : "") ||
      "";
    return configured ? configured.replace(/\/+$/, "") : "";
  }

  function effectivePublicUrl() {
    const configured = configuredPublicUrl();
    if (configured) return configured;
    const tUrl = tunnel.status().publicUrl;
    return tUrl ? String(tUrl).replace(/\/+$/, "") : "";
  }

  const gemini = createGeminiStatus(options.geminiFetch);
  function geminiWindow() {
    return gemini.windowFor(effectivePublicUrl(), mcpPathToken, loadSettings(bridgeRoot).mcpPathEnabled !== false);
  }

  function publicConsoleUrl() {
    const s = loadSettings(bridgeRoot);
    const enabled =
      options.publicConsole ??
      (typeof s.publicConsole === "boolean" ? s.publicConsole : process.env.ASTRA_PUBLIC_CONSOLE === "1");
    if (!enabled || authMode === "none") return null;
    const pub = configuredPublicUrl();
    if (!pub) return null;
    try {
      return new URL(pub);
    } catch {
      return null;
    }
  }

  function effectiveAdminKey() {
    return adminKey || (authMode === "bearer" ? authToken : "");
  }

  const SECRET_ROTATION = {
    client: { file: "token.txt", needsBearer: true, current: () => authToken, set: (v) => { authToken = v; } },
    join: { file: "join-token.txt", needsBearer: false, current: () => joinToken, set: (v) => { joinToken = v; } },
    admin: { file: "admin-key.txt", needsBearer: true, current: () => effectiveAdminKey(), set: (v) => { adminKey = v; } },
    mcpPath: { file: "mcp-path.txt", needsBearer: true, current: () => mcpPathToken, set: (v) => { mcpPathToken = v; } }
  };

  function secretRotatable(kind) {
    const spec = SECRET_ROTATION[kind];
    if (!spec) return false;
    if (spec.needsBearer && authMode !== "bearer") return false;
    try {
      return fs.readFileSync(path.join(bridgeRoot, spec.file), "utf8").trim() === spec.current();
    } catch {
      return false;
    }
  }

  function getPublicBase(req) {
    const activePub = effectivePublicUrl();
    if (activePub) return activePub;
    const host = String(req?.headers?.host || "localhost");
    const fwd = String(req?.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
    let proto = fwd === "http" || fwd === "https" ? fwd : null;
    if (!proto && (req?.headers?.["cf-ray"] || req?.headers?.["cf-visitor"])) {
      proto = "https";
    }
    if (!proto) proto = "http";
    const hostName = adminHostName(host).toLowerCase();
    if (!warnedPublicBaseFallback && !["127.0.0.1", "localhost", "::1"].includes(hostName)) {
      warnedPublicBaseFallback = true;
      recordLog("未配置 publicUrl", "对外地址由请求 Host 推断，请在设置中配置公网地址");
    }
    return `${proto}://${host}`;
  }

  function oauthChallenge(source) {
    const reqLike = source && source.headers ? source : { headers: source || {} };
    return `Bearer resource_metadata="${getPublicBase(reqLike)}/.well-known/oauth-protected-resource/mcp"`;
  }

  function tokenEqual(expected, actual) {
    const a = Buffer.from(String(expected ?? ""), "utf8");
    const b = Buffer.from(String(actual ?? ""), "utf8");
    return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  const oauth = createOAuthServer({
    getIssuer: (req) => getPublicBase(req),
    hasExplicitIssuer: () => Boolean(effectivePublicUrl()),
    isDirectLocalRequest: (req) => isDirectLocalhost(req),
    statePath: path.join(bridgeRoot, "oauth-state.json"),
    verifyPassword: (pw) => tokenEqual(authToken, pw),
    getAuthFingerprint: () => crypto.createHash("sha256").update(`astra-oauth-v1\0${authToken}`, "utf8").digest("hex"),
    onLog: recordLog,
    maxClients: options.oauthMaxClients,
    maxTokensPerClient: options.oauthMaxTokensPerClient,
    registerLimit: options.oauthRegisterLimit,
    registerWindowMs: options.oauthRegisterWindowMs,
    failLimit: options.oauthFailLimit,
    failWindowMs: options.oauthFailWindowMs,
    tokenLimit: options.oauthTokenLimit,
    tokenWindowMs: options.oauthTokenWindowMs,
    codeTtlMs: options.oauthCodeTtlMs,
    accessTokenTtlMs: options.oauthAccessTokenTtlMs,
    refreshTokenTtlMs: options.oauthRefreshTokenTtlMs
  });

  function bearerToken(req) {
    const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
    return match ? match[1] : null;
  }

  function isClientAuthorized(req) {
    if (authMode === "none") return true;
    const token = bearerToken(req);
    if (!token) return false;
    return tokenEqual(authToken, token) || oauth.isAccessTokenValid(token);
  }

  function isJoinAuthorized(req) {
    if (authMode === "none") return true;
    const token = bearerToken(req);
    if (!token || !joinToken) return false;
    return tokenEqual(joinToken, token);
  }

  async function executeLocalTool(toolName, args = {}, signal) {
    if (toolName === "list_projects") {
      return listProjects(projectsConfigPath);
    }
    if (toolName === "run_code") {
      const projectCfg = getProject(projectsConfigPath, args.project);
      return doroRunner.runCode(projectCfg, args, { signal });
    }
    throw new Error(`Unknown tool: ${toolName}`);
  }

  const schedule = createToolQueue();
  const tree = createTreeManager({
    getNodeId: () => fixedNodeId || loadSettings(bridgeRoot).nodeId,
    getLocalProjects: (opts) => listProjects(projectsConfigPath, opts),
    executeLocalTool: (tool, args, runSignal, queueSignal = runSignal) => schedule(
      tool === "list_projects",
      () => executeLocalTool(tool, args, runSignal),
      queueSignal
    ),
    getNodeSecret: () => loadSettings(bridgeRoot).nodeSecret,
    isDirectEnabled: () => (options.directEnabled ?? loadSettings(bridgeRoot).directEnabled) !== false,
    nodeStore,
    protocolVersion: options.protocolVersion ?? PROTOCOL_VERSION,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 25_000,
    directTimeoutMs: options.directTimeoutMs ?? 1500,
    directRetryCooldownMs: options.directRetryCooldownMs ?? 60_000,
    relayBaseTimeoutMs: options.relayBaseTimeoutMs ?? 60_000,
    ...(options.remoteQueueDeadlineMs !== undefined ? { remoteQueueDeadlineMs: options.remoteQueueDeadlineMs } : {}),
    getDirectCandidates: () => {
      if (Array.isArray(options.directCandidates)) return options.directCandidates;
      const list = [];
      const actualPort = serverRef?.address?.()?.port || port;
      const tStatus = tunnel.status();
      if (tStatus.publicUrl) {
        list.push(tStatus.publicUrl.replace(/^https:\/\//i, "wss://") + "/ws/direct");
      }
      if ((options.advertiseLan ?? loadSettings(bridgeRoot).advertiseLan) !== false) {
        list.push(...tree.listLocalLanCandidates(actualPort));
      }
      return list;
    },
    onLog: recordLog
  });

  const initialUpstream = options.upstream || loadSettings(bridgeRoot).upstream;
  if (initialUpstream?.enabled && initialUpstream?.url) {
    tree.connectUpstream(initialUpstream);
  }

  function createMcpRegistry({ signal, remoteRequest = false, observation = {} } = {}) {
    return {
      descriptors: TOOLS,
      descriptorsFor: () => TOOLS,
      getInstructions: () => SERVER_INSTRUCTIONS,
      async callTool(request) {
        const toolName = request?.params?.name;
        const toolArgs = request?.params?.arguments || {};
        try {
          const data = await tree.routeToolCall(toolName, toolArgs, { signal, remoteRequest });
          const structured = data !== null && typeof data === "object" && !Array.isArray(data);
          const isError = data?.ok === false;
          if (isError) observation.error = "tool_error";
          else observation.stage = "called";
          return {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
            ...(structured ? { structuredContent: data } : {}),
            isError
          };
        } catch (err) {
          observation.error = "tool_error";
          return {
            content: [{ type: "text", text: JSON.stringify({ ok: false, error: err.message }) }],
            isError: true
          };
        }
      }
    };
  }

  // In-process MCP handler used by createRemoteManager (P2P remote proxy).
  async function handleMcp({ headers = {}, bodyText = "", preAuthorized = false, signal, remoteRequest = false, observation = {} } = {}) {
    const respond = (status, obj, extraHeaders = {}) => {
      observation.error = obj.error?.code || (obj.result?.isError ? "tool_error" : null);
      return { status, headers: extraHeaders, bodyText: JSON.stringify(obj) };
    };
    if (!preAuthorized && !isClientAuthorized({ headers })) {
      return respond(401, { error: "Unauthorized" }, {
        "WWW-Authenticate": oauthChallenge(headers)
      });
    }
    let msg;
    try {
      msg = JSON.parse(bodyText);
    } catch (err) {
      return respond(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: err.message } });
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return respond(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    }
    const hasId = Object.hasOwn(msg, "id");
    const validId = !hasId || typeof msg.id === "string" || typeof msg.id === "number" || msg.id === null;
    if (!validId) {
      return respond(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    }
    const id = hasId ? msg.id : null;
    const { method, params } = msg;
    observation.method = ["initialize", "notifications/initialized", "ping", "tools/list", "tools/call"].includes(method) ? method : "other";
    const sessionId = extractMcpSessionId({ headers });
    const sessionEchoHeaders = method !== "initialize" && sessionId ? { "Mcp-Session-Id": sessionId } : {};

    const isClientResponse =
      !Object.hasOwn(msg, "method") && (Object.hasOwn(msg, "result") || Object.hasOwn(msg, "error"));
    if (isClientResponse) {
      return { status: 202, headers: sessionEchoHeaders, bodyText: "" };
    }
    if (typeof method !== "string" || !method) {
      return respond(400, { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } }, sessionEchoHeaders);
    }
    if (!hasId && method.startsWith("notifications/")) {
      return { status: 202, headers: sessionEchoHeaders, bodyText: "" };
    }

    const registry = createMcpRegistry({ signal, remoteRequest, observation });
    try {
      if (method === "initialize") {
        const requested = String(params?.protocolVersion || "").trim();
        const protocolVersion = requested || DEFAULT_MCP_VERSION;
        const nextSessionId = oauth.registerMcpSession(params?.clientInfo || {}, { req: { headers } });
        observation.version = protocolVersion;
        observation.stage = "initialized";
        return respond(
          200,
          {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion,
              capabilities: { tools: { listChanged: true } },
              serverInfo: SERVER_INFO,
              instructions: SERVER_INSTRUCTIONS
            }
          },
          nextSessionId ? { "Mcp-Session-Id": nextSessionId } : {}
        );
      }
      if (method === "ping") {
        return respond(200, { jsonrpc: "2.0", id, result: {} }, sessionEchoHeaders);
      }
      if (method === "tools/list") {
        observation.stage = "discovered";
        return respond(200, { jsonrpc: "2.0", id, result: { tools: TOOLS } }, sessionEchoHeaders);
      }
      if (method === "tools/call") {
        const result = await registry.callTool(msg);
        return respond(200, { jsonrpc: "2.0", id, result }, sessionEchoHeaders);
      }
      return respond(
        200,
        { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } },
        sessionEchoHeaders
      );
    } catch (err) {
      return respond(
        500,
        { jsonrpc: "2.0", id, error: { code: -32603, message: err.message } },
        sessionEchoHeaders
      );
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      checkConfiguration();
    } catch (err) {
      sendJson(req, res, 503, { ok: false, error: err.code === "CONFIG_INVALID" ? err.message : "配置不可用，请检查磁盘后重启" });
      return;
    }
    let url;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    } catch {
      url = new URL(req.url || "/", "http://localhost");
    }

    if (url.pathname.startsWith("/.well-known/") || url.pathname.startsWith("/oauth/")) {
      let handled = false;
      try {
        handled = await oauth.handleRequest(req, res, url);
      } catch {
        if (!res.headersSent) sendMcpJson(res, 500, { error: "server_error" }, {}, req);
      }
      if (!handled && !res.headersSent) sendMcpJson(res, 404, { error: "Not found." }, {}, req);
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/health") {
      if (
        options.launchId &&
        req.method === "HEAD" &&
        isDirectLocalhost(req) &&
        req.headers.host === "127.0.0.1:" + req.socket.localPort &&
        req.headers["x-astra-ready"] === "1"
      ) {
        if (readConsolePage() === null) {
          res.writeHead(503).end();
          return;
        }
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Astra-Instance", options.launchId);
      }
      gemini.acknowledge(req.headers["x-astra-probe"]);
      sendJson(req, res, 200, {
        ok: true,
        ...SERVER_INFO,
        nodeId: fixedNodeId || loadSettings(bridgeRoot).nodeId,
        authMode,
        protocolVersion: options.protocolVersion ?? PROTOCOL_VERSION,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000)
      });
      return;
    }

    if (
      url.pathname === "/" ||
      url.pathname === "/ui" ||
      url.pathname.startsWith("/api/") ||
      url.pathname.startsWith("/remote/")
    ) {
      const localReq = isDirectLocalhost(req);
      const isPublicReq = !localReq;
      if (isPublicReq) {
        const pubUrl = publicConsoleUrl();
        const allowed =
          pubUrl !== null &&
          !url.pathname.startsWith("/remote/") &&
          String(req.headers.host || "").toLowerCase() === pubUrl.host.toLowerCase() &&
          (req.headers.origin === undefined || String(req.headers.origin) === pubUrl.origin) &&
          req.headers["sec-fetch-site"] !== "cross-site";
        if (!allowed) {
          sendJson(req, res, 403, { error: "管理控制台仅允许本机 (127.0.0.1) 访问，已拦截外部隧道请求。" });
          return;
        }
      } else {
        const hostHeader = String(req.headers.host || "");
        const hostName = adminHostName(hostHeader).toLowerCase();
        if (!["127.0.0.1", "localhost", "::1"].includes(hostName)) {
          sendJson(req, res, 403, { error: "管理控制台仅允许本机 (127.0.0.1) 访问，已拦截非法 Host 请求。" });
          return;
        }
        if (req.headers.origin !== undefined && req.headers.origin !== `http://${hostHeader}`) {
          sendJson(req, res, 403, { error: "管理控制台已拦截跨站请求 (Origin 校验失败)。" });
          return;
        }
        if (req.headers["sec-fetch-site"] === "cross-site") {
          sendJson(req, res, 403, { error: "管理控制台已拦截跨站请求 (Sec-Fetch-Site: cross-site)。" });
          return;
        }
      }

      if (url.pathname.startsWith("/remote/")) {
        if (req.method !== "POST") {
          sendJson(req, res, 405, { error: "Method not allowed. Use POST /remote/<target>/mcp." });
          return;
        }
        const targetMatch = /^\/remote\/([^/]+)\/mcp\/?$/.exec(url.pathname);
        if (!targetMatch) {
          sendJson(req, res, 404, { error: "Not found. Use POST /remote/<target>/mcp." });
          return;
        }
        let remoteBody;
        try {
          remoteBody = await readBody(req);
        } catch (err) {
          sendJson(req, res, 400, { error: err.message });
          return;
        }
        const fwdHeaders = {};
        for (const h of ["authorization", "content-type", "accept", "mcp-protocol-version", "mcp-session-id"]) {
          if (req.headers[h] !== undefined) fwdHeaders[h] = req.headers[h];
        }
        const disconnect = new AbortController();
        res.once("close", () => disconnect.abort());
        const remoteRes = await remote.proxyRequest(decodeURIComponent(targetMatch[1]), fwdHeaders, remoteBody, disconnect.signal);
        sendRaw(req, res, remoteRes.status, remoteRes.bodyText, remoteRes.headers);
        return;
      }

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/ui")) {
        const page = readConsolePage();
        if (page === null) {
          sendJson(req, res, 503, { error: "UI page unavailable." });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          ...(isPublicReq ? PUBLIC_UI_HEADERS : {})
        });
        res.end(page);
        return;
      }

      if (authMode !== "none") {
        if (isPublicReq && Date.now() < adminLockUntil) {
          sendJson(req, res, 429, {
            ok: false,
            code: "admin_locked",
            error: "管理密钥错误次数过多，请 10 分钟后再试。"
          });
          return;
        }
        if (!tokenEqual(effectiveAdminKey(), req.headers["x-astra-admin"])) {
          if (isPublicReq && req.headers["x-astra-admin"] !== undefined) {
            const now = Date.now();
            adminFailures.push(now);
            while (adminFailures.length && adminFailures[0] < now - ADMIN_WINDOW_MS) adminFailures.shift();
            if (adminFailures.length > ADMIN_FAIL_LIMIT) {
              adminFailures.length = 0;
              adminLockUntil = now + ADMIN_WINDOW_MS;
            }
          }
          sendJson(req, res, 401, {
            ok: false,
            code: "admin_auth_required",
            error: "需要管理密钥：粘贴 admin-key.txt 中的密钥（Docker 部署在 /data/admin-key.txt）。"
          });
          return;
        }
      }

      try {
        if (req.method === "GET" && url.pathname === "/api/status") {
          const settings = loadSettings(bridgeRoot);
          const safeSettings = {
            ...settings,
            nodeSecret: undefined,
            tunnel: {
              mode: settings.tunnel?.mode || "quick",
              publicUrl: settings.tunnel?.publicUrl || "",
              hasToken: Boolean(settings.tunnel?.token)
            }
          };
          const configuredPub = configuredPublicUrl();
          sendJson(req, res, 200, {
            ok: true,
            server: SERVER_INFO,
            localMcpUrl: `http://127.0.0.1:${port}/mcp`,
            localWsUrl: `ws://127.0.0.1:${port}/ws/tree`,
            authMode,
            authToken,
            joinToken,
            hasJoinToken: Boolean(joinToken) || authMode === "none",
            publicUrl: getPublicBase(req),
            publicMcpUrl: configuredPub ? `${configuredPub}/mcp` : null,
            mcpPathToken,
            mcpPathEnabled: safeSettings.mcpPathEnabled !== false,
            ...gemini.status(geminiWindow(), tunnel.status()),
            publicConsole: Boolean(publicConsoleUrl()),
            rotatable: {
              client: secretRotatable("client"),
              join: secretRotatable("join"),
              admin: secretRotatable("admin"),
              mcpPath: secretRotatable("mcpPath")
            },
            uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
            settings: safeSettings,
            projects: listProjects(projectsConfigPath, { includeRoot: true }),
            doro: await doroRunner.getStatusAsync(),
            tunnel: { ...tunnel.status(), hasToken: Boolean(settings.tunnel?.token) },
            tree: tree.getTreeStatus(),
            logs: recentLogs
          });
          return;
        }

        if (req.method === "GET" && url.pathname === "/api/doro/status") {
          sendJson(req, res, 200, { ok: true, ...(await doroRunner.getStatusAsync()) });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/doro/probe") {
          const status = await doroRunner.getStatusAsync({ forceProbe: true });
          recordLog("Doro 探测", status.probe.available ? `${status.probe.version} (${status.probe.dialect})` : (status.probe.error || "unavailable"));
          sendJson(req, res, 200, { ok: true, ...status });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/doro/reset") {
          const raw = await readBody(req);
          const body = raw.trim() ? JSON.parse(raw) : {};
          const projectId = typeof body?.project === "string" ? body.project.trim() : "";
          const result = await doroRunner.reset(projectId);
          sendJson(req, res, 200, { ok: true, ...result });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/secrets/rotate") {
          const body = JSON.parse(await readBody(req));
          const kind = String(body?.kind || "");
          const spec = SECRET_ROTATION[kind];
          if (!spec) {
            sendJson(req, res, 400, { ok: false, error: "未知密钥类型，应为 client/join/admin/mcpPath。" });
            return;
          }
          if (!secretRotatable(kind)) {
            sendJson(req, res, 409, { ok: false, error: "该值由环境变量固定，请修改环境变量后重启。" });
            return;
          }
          const value = crypto.randomBytes(32).toString("hex");
          writeSecretFile(path.join(bridgeRoot, spec.file), value);
          spec.set(value);
          if (kind === "mcpPath") gemini.reset();
          if (kind === "client") {
            oauth.clearMcpSessions();
            closeAllMcpSseClients();
          }
          recordLog("密钥轮换", kind);
          sendJson(req, res, 200, { ok: true, kind, value });
          return;
        }

        if (req.method === "GET" && url.pathname === "/api/env") {
          const currentDoroBin = options.doroBin || loadSettings(bridgeRoot).doro?.binPath || "";
          sendJson(req, res, 200, { ok: true, env: await checkEnvironmentAsync({ doroBin: currentDoroBin }) });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/projects") {
          const body = JSON.parse(await readBody(req));
          const saved = upsertProject(projectsConfigPath, body?.project, body);
          if (saved.mode !== "direct") {
            await doroRunner.reset(body.project);
          }
          recordLog("保存项目", `${body.project} (${saved.mode})`);
          tree.pushRegistrationToUpstream();
          sendJson(req, res, 200, { ok: true, project: body.project, entry: saved });
          return;
        }

        if (req.method === "DELETE" && url.pathname.startsWith("/api/projects/")) {
          const pid = decodeURIComponent(url.pathname.slice("/api/projects/".length));
          const removed = deleteProject(projectsConfigPath, pid);
          await doroRunner.reset(pid);
          recordLog("移除项目", pid);
          tree.pushRegistrationToUpstream();
          sendJson(req, res, 200, { ok: true, removed });
          return;
        }

        if (req.method === "DELETE" && url.pathname.startsWith("/api/tree/children/")) {
          const nid = decodeURIComponent(url.pathname.slice("/api/tree/children/".length));
          const removed = tree.removeChild(nid);
          recordLog("移除子节点", nid);
          sendJson(req, res, 200, { ok: true, removed });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/tunnel/config") {
          const body = JSON.parse(await readBody(req));
          const mode = body.mode === "named" ? "named" : "quick";
          const prevTunnel = loadSettings(bridgeRoot).tunnel || {};
          const tunnelCfg = {
            mode,
            token: typeof body.token === "string" ? body.token.trim() : prevTunnel.token || "",
            publicUrl: typeof body.publicUrl === "string" ? body.publicUrl.trim() : prevTunnel.publicUrl || ""
          };
          saveSettings(bridgeRoot, { tunnel: tunnelCfg });
          tunnel.invalidateConfig();
          geminiWindow();
          recordLog("隧道配置", `模式=${mode}${tunnelCfg.publicUrl ? ` (${tunnelCfg.publicUrl})` : ""}`);
          sendJson(req, res, 200, {
            ok: true,
            tunnel: { mode, publicUrl: tunnelCfg.publicUrl, hasToken: Boolean(tunnelCfg.token) }
          });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/settings") {
          const body = JSON.parse(await readBody(req));
          const current = loadSettings(bridgeRoot);
          const patch = {};
          if (typeof body.directEnabled === "boolean") patch.directEnabled = body.directEnabled;
          if (typeof body.advertiseLan === "boolean") patch.advertiseLan = body.advertiseLan;
          if (typeof body.publicUrl === "string") patch.publicUrl = body.publicUrl.trim();
          if (typeof body.publicConsole === "boolean") patch.publicConsole = body.publicConsole;
          if (typeof body.mcpPathEnabled === "boolean") patch.mcpPathEnabled = body.mcpPathEnabled;
          if (body.p2p && typeof body.p2p === "object") {
            const p2p = { ...(current.p2p || {}) };
            if (typeof body.p2p.enabled === "boolean") p2p.enabled = body.p2p.enabled;
            if (typeof body.p2p.upnp === "boolean") p2p.upnp = body.p2p.upnp;
            patch.p2p = p2p;
          }
          if (body.doro && typeof body.doro === "object" && !Array.isArray(body.doro)) {
            const doroPatch = { ...(current.doro || {}) };
            if (typeof body.doro.binPath === "string") doroPatch.binPath = body.doro.binPath.trim();
            if (typeof body.doro.modulesDir === "string") doroPatch.modulesDir = body.doro.modulesDir.trim();
            if (body.doro.timeoutMs !== undefined) doroPatch.timeoutMs = Number(body.doro.timeoutMs);
            if (body.doro.maxResultBytes !== undefined) doroPatch.maxResultBytes = Number(body.doro.maxResultBytes);
            if (body.doro.idleTtlMs !== undefined) doroPatch.idleTtlMs = Number(body.doro.idleTtlMs);
            patch.doro = doroPatch;
          }
          if (Object.keys(patch).length) {
            saveSettings(bridgeRoot, patch);
            geminiWindow();
            recordLog("设置更新", Object.keys(patch).join(", "));
          }
          sendJson(req, res, 200, { ok: true });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/tree/upstream") {
          const body = JSON.parse(await readBody(req));
          const nextNodeId = typeof body.nodeId === "string" && body.nodeId.trim()
            ? body.nodeId.trim()
            : loadSettings(bridgeRoot).nodeId;
          if (!/^[a-zA-Z0-9_-]{1,48}$/.test(nextNodeId)) {
            sendJson(req, res, 400, { ok: false, error: "节点名只能包含字母、数字、短横线或下划线。" });
            return;
          }
          const upstream = {
            enabled: Boolean(body.enabled),
            url: typeof body.url === "string" ? body.url.trim() : "",
            token: typeof body.token === "string" ? body.token.trim() : ""
          };
          saveSettings(bridgeRoot, { nodeId: nextNodeId, upstream });
          if (upstream.enabled && upstream.url) {
            tree.connectUpstream(upstream);
            recordLog("连接上游", `${nextNodeId} -> ${upstream.url}`);
          } else {
            tree.disconnectUpstream();
            recordLog("断开上游", "已转为独立节点");
          }
          sendJson(req, res, 200, { ok: true, tree: tree.getTreeStatus() });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/tunnel/start") {
          const resStart = await tunnel.start();
          recordLog("隧道启动", resStart.ok ? "正在拉起 cloudflared" : resStart.error);
          sendJson(req, res, 200, resStart);
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/tunnel/stop") {
          const resStop = tunnel.stop();
          gemini.reset();
          recordLog("隧道停止", "已关闭 cloudflared");
          sendJson(req, res, 200, { ok: true, ...resStop });
          return;
        }

        if (req.method === "GET" && url.pathname === "/api/remote") {
          sendJson(req, res, 200, remote.getStatus());
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/rendezvous") {
          const body = JSON.parse(await readBody(req));
          const current = loadSettings(bridgeRoot).rendezvous || {};
          const rendezvous = {
            enabled: Boolean(body.enabled),
            url: typeof body.url === "string" ? body.url.trim() : current.url,
            token: typeof body.token === "string" ? body.token.trim() : current.token
          };
          saveSettings(bridgeRoot, { rendezvous });
          remote.reconnectRendezvous();
          recordLog("牵线服务", rendezvous.enabled && rendezvous.url ? `已连接配置 ${rendezvous.url}` : "已停用");
          sendJson(req, res, 200, { ok: true, hasToken: !!rendezvous.token, remote: remote.getStatus().rendezvous });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/remote/aliases") {
          const body = JSON.parse(await readBody(req));
          const alias = String(body.alias || "").trim();
          if (!/^[a-zA-Z0-9_-]{1,48}$/.test(alias)) {
            sendJson(req, res, 400, { ok: false, error: "别名只能包含字母、数字、短横线或下划线（1-48 字符）。" });
            return;
          }
          const remotes = { ...(loadSettings(bridgeRoot).remotes || {}) };
          if (body.address == null || body.address === "") {
            delete remotes[alias];
          } else {
            const addr = String(body.address).trim();
            if (!/^ag1-[a-z2-7]{32}$/.test(addr)) {
              sendJson(req, res, 400, { ok: false, error: "节点地址格式应为 ag1- 开头的 32 位 base32。" });
              return;
            }
            remotes[alias] = addr;
          }
          saveSettings(bridgeRoot, { remotes });
          sendJson(req, res, 200, { ok: true, remotes });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/remote/allow") {
          const body = JSON.parse(await readBody(req));
          const list = Array.isArray(body.addresses) ? body.addresses.map(String) : null;
          if (!list || list.some((a) => !/^ag1-[a-z2-7]{32}$/.test(a))) {
            sendJson(req, res, 400, { ok: false, error: "地址列表每项都应为 ag1- 节点地址。" });
            return;
          }
          saveSettings(bridgeRoot, { remoteAllowFrom: list });
          sendJson(req, res, 200, { ok: true, remoteAllowFrom: list });
          return;
        }

        sendJson(req, res, 404, { ok: false, error: "Unknown admin API route." });
      } catch (err) {
        sendJson(req, res, 400, { ok: false, error: err.message });
      }
      return;
    }

    // MCP Transport Layer (aligned with LocalMCP src/server.js L770-935).
    const trimmedPath = url.pathname.replace(/\/+$/, "") || "/";
    const isBearerMcp = trimmedPath === "/mcp";
    const mcpSecretActive = loadSettings(bridgeRoot).mcpPathEnabled !== false && mcpPathToken.length >= 32;
    let isPathSecretMcp = false;

    if (!isBearerMcp && trimmedPath.startsWith("/mcp/")) {
      const seg = trimmedPath.slice("/mcp/".length);
      if (seg && !seg.includes("/")) {
        let decoded = "";
        try {
          decoded = decodeURIComponent(seg);
        } catch {
          decoded = "";
        }
        if (mcpSecretActive && tokenEqual(mcpPathToken, decoded)) {
          isPathSecretMcp = true;
        }
      }
    }

    const observation = {};
    if (isBearerMcp || trimmedPath.startsWith("/mcp/")) {
      const accept = req.headers.accept || "";
      const category = /text\/event-stream/i.test(accept) ? "stream" : /json/i.test(accept) ? "json" : /html/i.test(accept) ? "html" : "other";
      const stages = isPathSecretMcp ? geminiWindow().stages : null;
      res.once("finish", () => {
        const { stage, method, version: obsVer, error } = observation;
        if (stages && stage && res.statusCode === 200 && !error) stages[stage] = true;
        const protocol = obsVer || req.headers["mcp-protocol-version"] || "-";
        const safeVersion = typeof protocol === "string" && /^\d{4}-\d{2}-\d{2}$/.test(protocol) ? protocol : "-";
        const verb = ["GET", "HEAD", "OPTIONS", "POST", "DELETE"].includes(req.method) ? req.method : "other";
        recordLog(stages ? "MCP 私密路径" : "MCP", [verb, method || "probe", category, res.statusCode, safeVersion, error || "-"].join(" "));
      });
    }

    if (!isBearerMcp && !isPathSecretMcp) {
      sendJson(req, res, 404, { error: "Not found. Use POST /mcp, WS /ws/tree, WS /ws/direct, GET /health, or open /ui on localhost." });
      return;
    }

    function isLoopbackHost(hostname) {
      const h = String(hostname || "").toLowerCase();
      return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
    }

    function normalizedPort(urlObj) {
      if (urlObj.port) return urlObj.port;
      return urlObj.protocol === "https:" ? "443" : "80";
    }

    function isAllowedNoAuthOrigin(request) {
      if (String(request.headers["sec-fetch-site"] || "").trim().toLowerCase() === "cross-site") {
        return false;
      }
      const origin = request.headers.origin;
      if (origin === undefined) return true;
      let parsed;
      try {
        parsed = new URL(String(origin).trim());
      } catch {
        return false;
      }
      const pub = configuredPublicUrl();
      if (pub) {
        try {
          if (parsed.origin === new URL(pub).origin) return true;
        } catch {
          // ignore malformed configured publicUrl
        }
      }
      if (parsed.protocol !== "http:" || !isLoopbackHost(parsed.hostname)) return false;
      const originPort = normalizedPort(parsed);
      const localPort = request.socket?.localPort ? String(request.socket.localPort) : "";
      if (localPort && originPort === localPort) return true;
      const hostHeader = String(request.headers.host || "").trim();
      if (hostHeader) {
        try {
          const reqUrl = new URL(`http://${hostHeader}`);
          if (isLoopbackHost(reqUrl.hostname) && originPort === normalizedPort(reqUrl)) {
            return true;
          }
        } catch {
          // ignore malformed Host header
        }
      }
      return false;
    }

    if (authMode === "none" && !isAllowedNoAuthOrigin(req)) {
      sendJson(
        req,
        res,
        403,
        { error: "Cross-origin requests are blocked when AUTH_MODE=none." },
        { Vary: "Origin", "Cache-Control": "no-store" }
      );
      return;
    }

    function mcpCorsForRequest(request) {
      if (authMode !== "none") return corsHeaders();
      const headers = {
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, x-secret-key, X-Astra-Probe",
        "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
        Vary: "Origin"
      };
      if (request.headers.origin !== undefined && isAllowedNoAuthOrigin(request)) {
        headers["Access-Control-Allow-Origin"] = String(request.headers.origin).trim();
      }
      return headers;
    }

    const cors = mcpCorsForRequest(req);
    const mcpState = { ...MCP_STATE, getCorsHeaders: mcpCorsForRequest };

    if (req.method === "OPTIONS") {
      res.writeHead(204, { ...cors, Allow: "GET, HEAD, POST, DELETE, OPTIONS" });
      res.end();
      return;
    }

    const querySecret = isBearerMcp
      ? (url.searchParams.get("secret-key") ?? url.searchParams.get("key"))
      : null;
    const headerSecret = isBearerMcp && typeof req.headers["x-secret-key"] === "string"
      ? req.headers["x-secret-key"].trim()
      : null;
    const isQuerySecretAuthorized =
      querySecret !== null && mcpSecretActive && tokenEqual(mcpPathToken, querySecret);
    const isHeaderSecretAuthorized =
      headerSecret !== null &&
      ((mcpSecretActive && tokenEqual(mcpPathToken, headerSecret)) ||
        (authMode === "bearer" && tokenEqual(authToken, headerSecret)));
    const hasExplicitWrongSecret =
      ((querySecret !== null && !isQuerySecretAuthorized) ||
        (headerSecret !== null && !isHeaderSecretAuthorized)) &&
      !isQuerySecretAuthorized &&
      !isHeaderSecretAuthorized &&
      !bearerToken(req);
    const preAuthorized = isPathSecretMcp || isQuerySecretAuthorized || isHeaderSecretAuthorized;

    if (hasExplicitWrongSecret || (!preAuthorized && !isClientAuthorized(req))) {
      sendMcpJson(
        res,
        401,
        { error: "Authorization required (valid secret-key or OAuth Bearer token)." },
        { "WWW-Authenticate": oauthChallenge(req) },
        req,
        { cors }
      );
      return;
    }

    const authContext = {
      kind: isPathSecretMcp
        ? "path-secret"
        : (isQuerySecretAuthorized || isHeaderSecretAuthorized)
          ? "secret-key"
          : authMode === "none"
            ? "local"
            : "bearer"
    };

    if (req.method === "HEAD") {
      res.writeHead(200, {
        ...cors,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
        "Content-Length": 0
      });
      res.end();
      return;
    }

    if (req.method === "GET") {
      const mcpSessionId = extractMcpSessionId(req);
      const acceptHeader = String(req.headers.accept || "").toLowerCase();
      const sessionEntry = mcpSessionId ? oauth.lookupMcpSession(mcpSessionId) : null;
      if (sessionEntry && acceptHeader.includes("text/event-stream")) {
        res.writeHead(200, {
          ...cors,
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
          "x-accel-buffering": "no",
          "Mcp-Session-Id": mcpSessionId
        });
        res.write(": connected\n\n");
        const clientEntry = { res, sessionId: mcpSessionId, authContext };
        mcpSseClients.add(clientEntry);
        ensureMcpSseKeepAlive();
        const cleanup = () => {
          mcpSseClients.delete(clientEntry);
          if (mcpSseClients.size === 0) stopMcpSseKeepAlive();
        };
        req.on("close", cleanup);
        res.on("close", cleanup);
        return;
      }

      if (isPathSecretMcp && !acceptHeader.includes("text/event-stream")) {
        gemini.acknowledge(req.headers["x-astra-probe"]);
        sendRaw(req, res, 200, "ready", { ...cors, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        return;
      }

      sendMcpJson(
        res,
        405,
        {
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message:
              "Method Not Allowed: provide a valid Mcp-Session-Id with Accept: text/event-stream for SSE notifications, or use stateless POST."
          },
          id: null
        },
        { Allow: "POST, DELETE, OPTIONS" },
        req,
        { cors }
      );
      return;
    }

    if (req.method === "DELETE") {
      const mcpSessionId = extractMcpSessionId(req);
      if (mcpSessionId) {
        oauth.deleteMcpSession(mcpSessionId);
        for (const client of mcpSseClients) {
          if (client.sessionId === mcpSessionId) {
            mcpSseClients.delete(client);
            try {
              client.res.end();
            } catch {
              // ignore
            }
          }
        }
        if (mcpSseClients.size === 0) stopMcpSseKeepAlive();
      }
      sendMcpJson(res, 200, { ok: true }, {}, req, { cors });
      return;
    }

    if (req.method !== "POST") {
      sendMcpJson(res, 405, { error: "Method not allowed." }, { Allow: "GET, HEAD, POST, DELETE, OPTIONS" }, req, { cors });
      return;
    }

    if (!isJsonContentType(req.headers["content-type"])) {
      sendMcpJson(res, 415, { error: "Expected JSON" }, {}, req, { cors });
      return;
    }

    let body;
    try {
      body = await readRpcBody(req);
    } catch (error) {
      sendMcpJson(
        res,
        error instanceof RangeError ? 413 : 400,
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid request body" } },
        {},
        req,
        { cors }
      );
      return;
    }

    const bodyMethod = !Array.isArray(body) && body && typeof body === "object" ? body.method : undefined;
    observation.method = ["initialize", "notifications/initialized", "ping", "tools/list", "tools/call", "server/discover"].includes(bodyMethod)
      ? bodyMethod
      : "other";
    if (bodyMethod === "initialize") {
      observation.version = String(body?.params?.protocolVersion || DEFAULT_MCP_VERSION);
      observation.stage = "initialized";
    } else if (bodyMethod === "tools/list") {
      observation.stage = "discovered";
    }

    const disconnect = new AbortController();
    res.once("close", () => disconnect.abort());
    const registry = createMcpRegistry({ signal: disconnect.signal, observation });

    for (const [k, v] of Object.entries(cors)) {
      res.setHeader(k, v);
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Accel-Buffering", "no");

    if (await handleModernRpc(req, res, body, registry, authContext, mcpState)) return;
    if (await handleClassicStatelessRpc(req, res, body, registry, authContext, mcpState, oauth)) return;

    const isInitializeRequest = Array.isArray(body)
      ? body.some((item) => item?.method === "initialize")
      : body?.method === "initialize";
    if (!isInitializeRequest) {
      const echoHeaders = buildMcpSessionEchoHeaders(req, res);
      if (echoHeaders["Mcp-Session-Id"]) {
        res.setHeader("Mcp-Session-Id", echoHeaders["Mcp-Session-Id"]);
      }
    }

    const [mcpServer, StreamableHTTPServerTransport] = await Promise.all([
      createStatelessMcpServer(registry, authContext, mcpState, { includeInstructions: isInitializeRequest }),
      loadStreamableHttpTransport()
    ]);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });

    res.on("close", () => {
      transport.close().catch(() => {});
      mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch {
      if (!res.headersSent) {
        sendMcpJson(res, 500, { error: "Internal server error" }, {}, req, { cors });
      }
    }
  });

  serverRef = server;
  server.keepAliveTimeout = options.keepAliveTimeoutMs ?? 120_000;
  server.headersTimeout = options.headersTimeoutMs ?? 125_000;

  const remote = createRemoteManager({
    identity: loadIdentity(bridgeRoot),
    handleMcp,
    onLog: recordLog,
    getRendezvous: () => loadSettings(bridgeRoot).rendezvous,
    getP2p: () => loadSettings(bridgeRoot).p2p,
    getRemotes: () => loadSettings(bridgeRoot).remotes || {},
    getRemoteAllowFrom: () => loadSettings(bridgeRoot).remoteAllowFrom || [],
    getAuthMode: () => authMode,
    p2pPort: options.p2pPort ?? null,
    p2pCandidates: options.p2pCandidates ?? null,
    upnp: options.upnp ?? true,
    p2pDirectWindowMs: options.p2pDirectWindowMs ?? 2000,
    channelIdleMs: options.channelIdleMs ?? 300_000,
    channelPingMs: options.channelPingMs ?? null,
    idleSweepMs: options.idleSweepMs ?? 60_000,
    rendezvous: options.rendezvous ?? null
  });
  server.on("close", () => remote.shutdown());
  server.on("close", gemini.reset);

  server.on("upgrade", (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url || "/", "http://localhost");
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    if (url.pathname === "/ws/direct") {
      tree.handleDirectUpgrade(req, socket, head);
      return;
    }
    if (url.pathname !== "/ws/tree") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!isJoinAuthorized(req)) {
      if (!joinToken && authMode !== "none" && !warnedNoJoinToken) {
        warnedNoJoinToken = true;
        recordLog("入网关闭", "未配置 ASTRA_JOIN_TOKEN，/ws/tree 已拒绝全部连接");
      }
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    tree.handleChildUpgrade(req, socket, head);
  });

  const origClose = server.close.bind(server);
  server.close = (...args) => {
    const cb = typeof args[args.length - 1] === "function" ? args.pop() : null;
    closeAllMcpSseClients();
    const doroDone = doroRunner.shutdown().catch(() => {});
    tunnel.stop();
    tree.shutdown();
    const res = origClose((err) => {
      if (cb) doroDone.finally(() => cb(err));
    });
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    return res;
  };

  server.tree = tree;
  server.doro = doroRunner;
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || 3939);
  const launchId = process.env.ASTRA_LAUNCH_ID;
  delete process.env.ASTRA_LAUNCH_ID;
  const server = createBridgeServer({ port, launchId });
  server.listen(port, host, () => {
    console.log(`[astra-gemini] MCP: http://${host}:${port}/mcp | WS Tree: ws://${host}:${port}/ws/tree | GUI: http://${host}:${port}/ui`);
  });
}
