import { createGeminiStatus } from "./gemini-status.mjs";
import { handleClassicStatelessRpc } from "./classic-rpc.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { deleteProject, getProject, listProjects, loadProjectsConfig, upsertProject } from "./registry.mjs";
import { pullSnapshot } from "./snapshot.mjs";
import { applyPatch, backupPage, cleanupBackups, getRecoveryPoint, listBackups, rollbackBackup } from "./patch.mjs";
import { createToolQueue } from "./tool-queue.mjs";
import { execVerify, listGlobalSdkCatalog, listSdks } from "./sdk-loader.mjs";
import { prepareDataRoot, resolveDataRoot, resolveProjectsConfigPath } from "./data-root.mjs";
import { loadSettings, saveSettings } from "./settings.mjs";
import { checkEnvironment, createTunnelManager } from "./tunnel.mjs";
import { createTreeManager, PROTOCOL_VERSION } from "./tree.mjs";
import { loadIdentity } from "./identity.mjs";
import { createRemoteManager } from "./remote.mjs";
import { createOAuthServer } from "./oauth.mjs";
import { hardenSecretFiles, writeSecretFile } from "./secure-file.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = path.join(__dirname, "ui.html");

const SUPPORTED_MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const DEFAULT_MCP_VERSION = "2025-03-26";
const { name, version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const SERVER_INFO = { name, version };
const ADMIN_WINDOW_MS = 10 * 60 * 1000;
const ADMIN_FAIL_LIMIT = 10;
const PUBLIC_UI_HEADERS = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store"
};

const SERVER_INSTRUCTIONS = [
  "Astra Gemini is a multi-node local and subtree codebase bridge.",
  "1. Call list_projects first to discover local aliases and online '<nodeId>/<project>' subtree projects.",
  "2. Call pull_snapshot to inspect files (use paths globs or includeContent=false first on unfamiliar repos; pass knownHashes=[{path,hash}] on repeat pulls to skip unchanged files).",
  "3. Call apply_patch with a standard unified diff ('--- a/path', '+++ b/path') and optional expectedHashes=[{path,hash,exists}] optimistic locking. Automatic rollback backups are created before patching.",
  "4. Call list_sdks to inspect enabled verification SDKs, then use exec_verify only for direct projects with enabled SDKs to run git/test/build/fs_read checks in a sandboxed process. Every sdk.<name>.<fn>(...) call returns a Promise and MUST be awaited."
].join("\n");

const TOOLS = [
  {
    name: "list_projects",
    description: "List all registered local projects and online subtree projects across connected Astra Gemini nodes.",
    annotations: { title: "List Projects", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "pull_snapshot",
    description: "Pull a filtered text code snapshot with bundleSha256 and optional incremental deduplication via knownHashes.",
    annotations: { title: "Pull Code Snapshot", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["project"],
      properties: {
        project: { type: "string", description: "Project alias (or '<childNode>/<project>' for subtree nodes)." },
        paths: { type: "array", items: { type: "string" }, description: "Optional glob/path filters for incremental pull." },
        knownHashes: {
          type: "array",
          description: "Optional cached file hashes; unchanged files are omitted from `files` and deleted files are listed in `deleted`.",
          items: {
            type: "object",
            required: ["path", "hash"],
            properties: {
              path: { type: "string", description: "Project-relative file path." },
              hash: { type: "string", description: "SHA-256 or MD5 hex digest." }
            }
          }
        },
        includeContent: { type: "boolean", description: "Include file contents (default true; set false to list paths and hashes only)." },
        maxFiles: { type: "number", description: "Max files to scan (default 200)." },
        maxTotalBytes: { type: "number", description: "Max total UTF-8 bytes to return (default 2000000)." }
      }
    }
  },
  {
    name: "apply_patch",
    description: "Validate (optional patchSha256 + expectedHashes optimistic lock + git apply --check), auto-backup, apply a unified diff patch, and return postHashes.",
    annotations: { title: "Apply Unified Diff Patch", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["project", "patch"],
      properties: {
        project: { type: "string", description: "Project alias (or '<childNode>/<project>' for subtree nodes)." },
        patch: { type: "string", description: "Unified diff patch content." },
        patchSha256: { type: "string", description: "Optional SHA-256 (or MD5) hex checksum of the patch text." },
        expectedHashes: {
          type: "array",
          description: "Optional optimistic lock entries; rejects patch if local files diverged. Omit to skip locking; invalid values fail closed.",
          items: {
            type: "object",
            required: ["path"],
            properties: {
              path: { type: "string", description: "Project-relative file path." },
              hash: { type: "string", description: "Expected non-empty SHA-256 or MD5 hex digest before patching (required unless `exists` is false)." },
              exists: { type: "boolean", description: "Set false to assert a newly created file does not exist yet (default true; when not false, `hash` is required)." }
            }
          }
        },
        dryRun: { type: "boolean", description: "If true, validate without modifying files on disk." }
      }
    }
  },
  {
    name: "list_sdks",
    description: "Hot-reload and list all verification SDKs currently enabled for a local or subtree project.",
    annotations: { title: "List Verification SDKs", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["project"],
      properties: {
        project: { type: "string", description: "Project alias (or '<childNode>/<project>' for subtree nodes)." }
      }
    }
  },
  {
    name: "exec_verify",
    description: "Requires direct mode and an enabled SDK. Execute a short async JS verification script in a permission-sandboxed process on the target node with ONLY its enabled `sdk` namespace. Every `sdk.*` call crosses IPC and MUST be awaited.",
    annotations: { title: "Execute Verification Script", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: "object",
      required: ["project", "script"],
      properties: {
        project: { type: "string", description: "Project alias (or '<childNode>/<project>' for subtree nodes)." },
        script: { type: "string", description: "Async JS body using `await sdk.<name>.<fn>(...)` and returning a compact JSON-serializable summary." },
        timeoutMs: { type: "number", description: "Execution timeout in ms (default 30000, max 120000)." },
        maxOutputBytes: { type: "number", description: "Output/log cap in bytes (default 8192)." }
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

function extractSafeMcpSessionId(headers) {
  const raw = headers?.["mcp-session-id"];
  const sid = String(Array.isArray(raw) ? raw[0] : raw || "").trim();
  if (!sid || sid.length > 128 || /[^\x21-\x7E]/.test(sid)) return "";
  return sid;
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

async function executeLocalTool(bridgeRoot, projectsConfigPath, name, args = {}) {
  if (name === "list_projects") {
    return listProjects(projectsConfigPath);
  }
  const projectCfg = getProject(projectsConfigPath, args.project);
  switch (name) {
    case "pull_snapshot":
      return pullSnapshot(projectCfg, args);
    case "apply_patch":
      loadSettings(bridgeRoot);
      return applyPatch(bridgeRoot, projectCfg, args);
    case "list_sdks":
      return listSdks(bridgeRoot, projectCfg);
    case "exec_verify":
      return execVerify(bridgeRoot, projectCfg, args);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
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

  function mcpOriginAllowed(req) {
    const origin = req?.headers?.origin;
    if (origin === undefined) return true;
    const allowed = new Set([
      "https://gemini.google.com",
      "https://aistudio.google.com",
      "https://developers.google.com"
    ]);
    for (const candidate of [configuredPublicUrl(), effectivePublicUrl()]) {
      if (candidate && URL.canParse(candidate)) {
        allowed.add(new URL(candidate).origin);
      }
    }
    const extraOrigins = Array.isArray(options.mcpAllowedOrigins)
      ? options.mcpAllowedOrigins
      : String(process.env.ASTRA_MCP_ALLOWED_ORIGINS || "").split(",");
    for (const entry of extraOrigins) {
      const normalized = String(entry).trim().replace(/\/+$/, "");
      if (normalized) allowed.add(normalized);
    }
    return allowed.has(String(origin));
  }

  function mcpHostAllowed(req) {
    const host = req.headers.host?.toLowerCase();
    if (!host) return false;
    for (const local of ["localhost", "127.0.0.1", "[::1]"]) {
      if (host === local || host === local + ":" + req.socket.localPort) return true;
    }
    return [configuredPublicUrl(), tunnel.status().publicUrl].some(base => {
      if (!base || !URL.canParse(base)) return false;
      const url = new URL(base);
      return host === url.host || (!url.port && host === url.host + (url.protocol === "https:" ? ":443" : ":80"));
    });
  }

  function mcpCorsHeaders(req, privatePath) {
    const headers = {
      "Access-Control-Allow-Methods": privatePath ? "GET, HEAD, POST, OPTIONS" : "HEAD, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, X-Secret-Key",
      "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
      "Access-Control-Max-Age": "86400",
      Vary: privatePath && (req.method === "GET" || req.method === "HEAD") ? "Origin, Accept" : "Origin",
      "Cache-Control": "no-store"
    };
    if (req?.headers?.origin !== undefined && mcpOriginAllowed(req)) {
      headers["Access-Control-Allow-Origin"] = String(req.headers.origin);
    }
    return headers;
  }

  // 公网控制台：options 优先，settings.publicConsole 次之，最后回退 ASTRA_PUBLIC_CONSOLE=1；
  // 同时需已显式配置固定公网地址（不随临时隧道自动开放）。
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

  // 仅当密钥来自 bridgeRoot 下的文件（docker entrypoint / tray.ps1 注入）时才允许轮换；
  // 由环境变量直接固定的值须改环境变量后重启。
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

  function tokenEqual(expected, actual) {
    const a = Buffer.from(String(expected ?? ""), "utf8");
    const b = Buffer.from(String(actual ?? ""), "utf8");
    return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
  }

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

  const schedule = createToolQueue();
  const tree = createTreeManager({
    getNodeId: () => fixedNodeId || loadSettings(bridgeRoot).nodeId,
    getLocalProjects: (opts) => listProjects(projectsConfigPath, opts),
    executeLocalTool: (tool, args, signal) => schedule(
      tool === "pull_snapshot" || tool === "list_sdks",
      () => executeLocalTool(bridgeRoot, projectsConfigPath, tool, args),
      signal
    ),
    getNodeSecret: () => loadSettings(bridgeRoot).nodeSecret,
    isDirectEnabled: () => (options.directEnabled ?? loadSettings(bridgeRoot).directEnabled) !== false,
    nodeStore,
    protocolVersion: options.protocolVersion ?? PROTOCOL_VERSION,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 25_000,
    directTimeoutMs: options.directTimeoutMs ?? 1500,
    directRetryCooldownMs: options.directRetryCooldownMs ?? 60_000,
    relayBaseTimeoutMs: options.relayBaseTimeoutMs ?? 60_000,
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
    const sessionId = extractSafeMcpSessionId(headers);
    const sessionEchoHeaders = method !== "initialize" && sessionId ? { "Mcp-Session-Id": sessionId } : {};
    const mcpProtocolVersion = headers["mcp-protocol-version"];
    if (method !== "initialize" && mcpProtocolVersion !== undefined && !SUPPORTED_MCP_VERSIONS.includes(mcpProtocolVersion)) {
      return respond(
        400,
        {
          jsonrpc: "2.0",
          id,
          error: { code: -32600, message: `Unsupported MCP-Protocol-Version: ${mcpProtocolVersion}` }
        },
        sessionEchoHeaders
      );
    }
    const isClientResponse =
      !Object.hasOwn(msg, "method") && (Object.hasOwn(msg, "result") || Object.hasOwn(msg, "error"));
    if (isClientResponse) {
      return { status: 202, headers: sessionEchoHeaders, bodyText: "" };
    }
    if (typeof method !== "string" || !method) {
      return respond(400, { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } }, sessionEchoHeaders);
    }
    try {
      const requested = params?.protocolVersion;
      const reply = await handleClassicStatelessRpc(msg, {
        protocolVersion: SUPPORTED_MCP_VERSIONS.includes(requested) ? requested : DEFAULT_MCP_VERSION,
        serverInfo: SERVER_INFO,
        getInstructions: () => SERVER_INSTRUCTIONS,
        descriptorsFor: () => TOOLS,
        async callTool(name, args) {
          try {
            const data = await tree.routeToolCall(name, args, { signal, remoteRequest });
            const structured = data !== null && typeof data === "object" && !Array.isArray(data);
            return {
              content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
              ...(structured ? { structuredContent: data } : {}),
              isError: data?.ok === false
            };
          } catch (err) {
            return {
              content: [{ type: "text", text: JSON.stringify({ ok: false, error: err.message }) }],
              isError: true
            };
          }
        }
      });
      if (!reply) return { status: 202, headers: sessionEchoHeaders, bodyText: "" };
      // Gemini-Bridge service.py _observe_result (MIT, pinned in NOTICE).
      if (!reply.error && reply.result && !reply.result.isError) {
        if (method === "initialize") {
          observation.version = reply.result.protocolVersion;
          observation.stage = "initialized";
        } else if (method === "tools/list") observation.stage = "discovered";
        else if (method === "tools/call") observation.stage = "called";
      }
      return respond(200, reply, sessionEchoHeaders);
    } catch (err) {
      return respond(
        500,
        {
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: err.message }
        },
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
        if (!res.headersSent) sendJson(req, res, 500, { error: "server_error" });
      }
      if (!handled && !res.headersSent) sendJson(req, res, 404, { error: "Not found." });
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/health") {
      if (options.launchId && req.method === "HEAD" && isDirectLocalhost(req) &&
          req.headers.host === "127.0.0.1:" + req.socket.localPort && req.headers["x-astra-ready"] === "1") {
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
        for (const h of ["authorization", "content-type", "accept", "mcp-protocol-version"]) {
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
          const catalog = await listGlobalSdkCatalog(bridgeRoot);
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
            sdks: catalog.sdks || [],
            backups: listBackups(bridgeRoot),
            tunnel: { ...tunnel.status(), hasToken: Boolean(settings.tunnel?.token) },
            tree: tree.getTreeStatus(),
            logs: recentLogs
          });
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
          recordLog("密钥轮换", kind);
          sendJson(req, res, 200, { ok: true, kind, value });
          return;
        }

        if (req.method === "GET" && url.pathname === "/api/env") {
          sendJson(req, res, 200, { ok: true, env: checkEnvironment() });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/sdks/toggle") {
          const body = JSON.parse(await readBody(req));
          const { name, enabled } = body || {};
          if (!name || typeof enabled !== "boolean") {
            sendJson(req, res, 400, { ok: false, error: "需要 name 和 enabled(boolean)。" });
            return;
          }
          const updated = saveSettings(bridgeRoot, { globalSdkEnabled: { [name]: enabled } });
          recordLog("SDK 开关", `${name} -> ${enabled ? "已开启" : "已关闭"}`);
          sendJson(req, res, 200, { ok: true, settings: updated });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/projects") {
          const body = JSON.parse(await readBody(req));
          const saved = upsertProject(projectsConfigPath, body?.project, body);
          recordLog("保存项目", `${body.project} (${saved.mode})`);
          tree.pushRegistrationToUpstream();
          sendJson(req, res, 200, { ok: true, project: body.project, entry: saved });
          return;
        }

        if (req.method === "DELETE" && url.pathname.startsWith("/api/projects/")) {
          const pid = decodeURIComponent(url.pathname.slice("/api/projects/".length));
          const removed = deleteProject(projectsConfigPath, pid);
          recordLog("移除项目", pid);
          tree.pushRegistrationToUpstream();
          sendJson(req, res, 200, { ok: true, removed });
          return;
        }

        if (req.method === "GET" && url.pathname === "/api/backups") {
          sendJson(req, res, 200, { ok: true, ...backupPage(bridgeRoot, url.searchParams.get("page"), url.searchParams.get("reserve") === "1") });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/backups/cleanup") {
          const body = JSON.parse(await readBody(req));
          checkConfiguration();
          sendJson(req, res, 200, { ok: true, ...cleanupBackups(bridgeRoot, body.revision, body.reserve === true) });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/backups/recovery") {
          const body = JSON.parse(await readBody(req));
          try {
            const cfg = getProject(projectsConfigPath, body.project);
            sendJson(req, res, 200, { ok: true, point: getRecoveryPoint(bridgeRoot, cfg, body.backupId) });
          } catch {
            sendJson(req, res, 404, { ok: false, error: "恢复点不存在、已损坏或无权访问" });
          }
          return;
        }
        if (req.method === "POST" && url.pathname === "/api/backups/rollback") {
          const body = JSON.parse(await readBody(req));
          const projectCfg = getProject(projectsConfigPath, body.project);
          checkConfiguration();
          const result = rollbackBackup(bridgeRoot, projectCfg, body.backupId, body.confirmation);
          recordLog(result.ok ? "一键还原" : "还原未完成", `${body.project} <- ${body.backupId}`);
          sendJson(req, res, 200, result);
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
          const patch = {};
          if (typeof body.directEnabled === "boolean") patch.directEnabled = body.directEnabled;
          if (typeof body.advertiseLan === "boolean") patch.advertiseLan = body.advertiseLan;
          if (typeof body.publicUrl === "string") patch.publicUrl = body.publicUrl.trim();
          if (typeof body.publicConsole === "boolean") patch.publicConsole = body.publicConsole;
          if (typeof body.mcpPathEnabled === "boolean") patch.mcpPathEnabled = body.mcpPathEnabled;
          if (body.p2p && typeof body.p2p === "object") {
            const p2p = { ...(loadSettings(bridgeRoot).p2p || {}) };
            if (typeof body.p2p.enabled === "boolean") p2p.enabled = body.p2p.enabled;
            if (typeof body.p2p.upnp === "boolean") p2p.upnp = body.p2p.upnp;
            patch.p2p = p2p;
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
        const { stage, method, version, error } = observation;
        if (stages && stage && res.statusCode === 200 && !error) stages[stage] = true;
        const protocol = version || req.headers["mcp-protocol-version"];
        const safeVersion = SUPPORTED_MCP_VERSIONS.includes(protocol) ? protocol : "-";
        const verb = ["GET", "HEAD", "OPTIONS", "POST"].includes(req.method) ? req.method : "other";
        recordLog(stages ? "MCP 私密路径" : "MCP", [verb, method || "probe", category, res.statusCode, safeVersion, error || "-"].join(" "));
      });
    }
    if (!isBearerMcp && !isPathSecretMcp) {
      sendJson(req, res, 404, { error: "Not found. Use POST /mcp, WS /ws/tree, WS /ws/direct, GET /health, or open /ui on localhost." });
      return;
    }

    if (!mcpOriginAllowed(req) || (isPathSecretMcp && !mcpHostAllowed(req))) {
      sendJson(req, res, 403, { error: "Forbidden origin or host." });
      return;
    }

    const cors = mcpCorsHeaders(req, isPathSecretMcp);
    const Allow = cors["Access-Control-Allow-Methods"];
    if (req.method === "OPTIONS") {
      res.writeHead(204, { Allow, ...cors });
      res.end();
      return;
    }

    const presentedMcpSecret = isBearerMcp
      ? (url.searchParams.get("secret-key") ??
        url.searchParams.get("key") ??
        (typeof req.headers["x-secret-key"] === "string" ? req.headers["x-secret-key"].trim() : null))
      : null;
    const isQuerySecretAuthorized =
      presentedMcpSecret !== null && mcpSecretActive && tokenEqual(mcpPathToken, presentedMcpSecret);
    const hasExplicitWrongQuerySecret =
      presentedMcpSecret !== null && !isQuerySecretAuthorized && !bearerToken(req);
    const preAuthorized = isPathSecretMcp || isQuerySecretAuthorized;

    if (hasExplicitWrongQuerySecret || (!preAuthorized && !isClientAuthorized(req))) {
      sendJson(req, res, 401, { error: "Unauthorized" }, {
        "WWW-Authenticate": oauthChallenge(req),
        ...cors
      });
      return;
    }

    // Gemini-Bridge service.py dispatch (MIT, see NOTICE). Keep SSE on the unsupported transport.
    if (isPathSecretMcp && req.method === "GET" && !/text\/event-stream/i.test(req.headers.accept || "")) {
      gemini.acknowledge(req.headers["x-astra-probe"]);
      sendRaw(req, res, 200, "ready", { ...cors, "Content-Type": "text/plain; charset=utf-8" });
      return;
    }
    if (req.method === "HEAD") {
      res.writeHead(
        200,
        mergeHeadersWithVary(
          {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Accel-Buffering": "no",
            "Content-Length": 0
          },
          cors
        )
      );
      res.end();
      return;
    }

    if (req.method !== "POST") {
      sendJson(req, res, 405, { error: "Method not allowed. Use POST." }, {
        Allow,
        ...cors
      });
      return;
    }

    if (!isJsonContentType(req.headers["content-type"])) {
      sendJson(
        req,
        res,
        415,
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: Content-Type must be application/json." } },
        cors
      );
      return;
    }

    let mcpBody;
    try {
      mcpBody = await readBody(req);
    } catch (err) {
      sendJson(req, res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: err.message } }, cors);
      return;
    }
    const disconnect = new AbortController();
    res.once("close", () => disconnect.abort());
    const mcpRes = await handleMcp({
      signal: disconnect.signal,
      headers: req.headers,
      bodyText: mcpBody,
      observation,
      preAuthorized
    });
    const mcpTransportHeaders = mergeHeadersWithVary(
      {
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
        ...cors
      },
      mcpRes.headers
    );
    sendRaw(req, res, mcpRes.status, mcpRes.bodyText, mcpTransportHeaders);
  });

  serverRef = server;
  server.keepAliveTimeout = options.keepAliveTimeoutMs ?? 65_000;
  server.headersTimeout = options.headersTimeoutMs ?? 66_000;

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
    tunnel.stop();
    tree.shutdown();
    const res = origClose(...args);
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    return res;
  };

  server.tree = tree;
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
