// OAuth 2.1 + MCP Session Registry adapted from LocalMCP (src/core/auth.js, Apache-2.0, see NOTICE).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { corsHeaders } from "./mcp-protocol.mjs";
import { writeSecretFile } from "./secure-file.mjs";

const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_LIMIT = 10;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const REGISTER_LIMIT = 30;
const TOKEN_WINDOW_MS = 60 * 1000;
const TOKEN_LIMIT = 60;
const MAX_CLIENTS = 200;
const MAX_FAMILIES_PER_CLIENT = 8;
const MAX_ACTIVE_TOKENS = 512;
const MAX_USED_REFRESH_TOKENS = 1024;
const MAX_CONSUMED_CODES = 512;
const MAX_REVOKED_FAMILIES = 512;
const MAX_IP_BUCKETS = 1024;
const MAX_REDIRECT_URIS = 20;
const MAX_CODES = 512;
const MAX_REDIRECT_URI_LENGTH = 2048;
const MAX_STATE_LENGTH = 4096;
const MAX_MCP_SESSIONS = 512;
const MCP_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const SCOPE = "mcp";

function sha256hex(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

function timingSafeEqualStr(a, b) {
  const left = Buffer.from(String(a ?? ""), "utf8");
  const right = Buffer.from(String(b ?? ""), "utf8");
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function extractCredentialFromInput(rawInput) {
  const trimmed = String(rawInput ?? "").trim();
  if (!trimmed) return "";
  if (
    /^https?:\/\//i.test(trimmed) ||
    /(?:^|[?&#])(?:secret-key|secret_key|key|k|token)=/i.test(trimmed)
  ) {
    try {
      const parsed = new URL(
        /^https?:\/\//i.test(trimmed) ? trimmed : `https://local.invalid/${trimmed.replace(/^\/+/, "")}`
      );
      const fromQuery =
        parsed.searchParams.get("secret-key") ||
        parsed.searchParams.get("secret_key") ||
        parsed.searchParams.get("key") ||
        parsed.searchParams.get("token");
      if (fromQuery && fromQuery.trim()) return fromQuery.trim();
      const hashBody = parsed.hash.replace(/^#/, "");
      if (hashBody) {
        const hashParams = new URLSearchParams(hashBody);
        const fromHash =
          hashParams.get("k") ||
          hashParams.get("secret-key") ||
          hashParams.get("key") ||
          hashParams.get("token");
        if (fromHash && fromHash.trim()) return fromHash.trim();
      }
      const pathMatch = /^\/mcp\/([^/]+)\/?$/.exec(parsed.pathname);
      if (pathMatch && pathMatch[1]) {
        return decodeURIComponent(pathMatch[1]).trim();
      }
    } catch {
      const m = trimmed.match(/(?:^|[?&#])(?:secret-key|secret_key|key|k|token)=([^&#\s]+)/i);
      if (m && m[1]) {
        try {
          return decodeURIComponent(m[1]).trim();
        } catch {
          return m[1].trim();
        }
      }
    }
  }
  return trimmed;
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[c]));
}

function stripTrailingSlash(s) {
  return String(s || "").replace(/\/+$/, "");
}

function isLoopbackHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

function normalizeIp(raw) {
  let s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  if (s.startsWith("[")) {
    const close = s.indexOf("]");
    if (close > 1) s = s.slice(1, close);
  } else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(s)) {
    s = s.slice(0, s.lastIndexOf(":"));
  }
  return s.startsWith("::ffff:") ? s.slice(7) : s;
}

function isLoopbackIp(ip) {
  return ip === "127.0.0.1" || ip === "::1";
}

function clientIp(req) {
  const socketIp = normalizeIp(req?.socket?.remoteAddress) || "unknown";
  if (!isLoopbackIp(socketIp)) return socketIp;
  const xff = String(req?.headers?.["x-forwarded-for"] || "");
  if (xff) {
    const parts = xff.split(",").map((p) => normalizeIp(p)).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  const cfIp = normalizeIp(req?.headers?.["cf-connecting-ip"]);
  if (cfIp) return cfIp;
  return socketIp;
}

function isAllowedRedirectUri(uri) {
  if (typeof uri !== "string" || !uri || uri.length > MAX_REDIRECT_URI_LENGTH || uri.trim() !== uri) return false;
  let u;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && isLoopbackHost(u.hostname);
}

function hostOf(uri) {
  try {
    return new URL(uri).host;
  } catch {
    return uri;
  }
}

function originOf(value) {
  try {
    const u = new URL(String(value));
    if (u.protocol === "http:" || u.protocol === "https:") return u.origin;
  } catch {
    // ignore
  }
  return "";
}

function wantsJson(req) {
  const accept = String(req?.headers?.accept || "");
  return accept.includes("application/json") && !accept.includes("text/html");
}

function sendJson(req, res, status, obj, extraHeaders = {}) {
  const buf = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(status, {
    ...corsHeaders(),
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": buf.length,
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders
  });
  if (req?.method === "HEAD") res.end();
  else res.end(buf);
}

const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "frame-ancestors 'none'; default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
  "Cache-Control": "no-store",
  Pragma: "no-cache"
};

function sendHtml(req, res, status, html, extraHeaders = {}) {
  const buf = Buffer.from(html, "utf8");
  res.writeHead(status, { ...corsHeaders(), ...PAGE_HEADERS, "Content-Length": buf.length, ...extraHeaders });
  if (req?.method === "HEAD") res.end();
  else res.end(buf);
}

function renderErrorPage(title, detail = "") {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${escapeHtml(title)}</title>
<style>body{font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:#f6f7fb;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}.card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:28px;max-width:420px;width:90%}h1{font-size:18px;margin:0 0 8px}.sub{font-size:13px;color:#64748b;margin:0;word-break:break-word}</style></head>
<body><div class="card"><h1>${escapeHtml(title)}</h1><p class="sub">${escapeHtml(detail)}</p></div></body></html>`;
}

function renderAuthorizePage({ clientName, redirectHost, hidden, csrf, error = "" }) {
  const fields = Object.entries(hidden)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}" />`)
    .join("\n");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Astra Gemini 授权</title>
<style>body{font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:#f6f7fb;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}.card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:28px;max-width:420px;width:90%}h1{font-size:18px;margin:0 0 6px;word-break:break-word}.sub{font-size:13px;color:#64748b;margin:0 0 18px;word-break:break-word}input[type=password]{width:100%;padding:9px 11px;border:1px solid #e2e8f0;border-radius:8px;font-size:14px;box-sizing:border-box}button{margin-top:14px;width:100%;padding:10px;background:#4f46e5;color:#fff;border:0;border-radius:8px;font-size:14px;cursor:pointer}.err{color:#dc2626;font-size:13px;margin:10px 0 0}</style></head>
<body><form class="card" method="post" action="/oauth/authorize" autocomplete="off">
<h1>授权 ${escapeHtml(clientName)}</h1>
<p class="sub">该客户端请求访问你的 Astra Gemini 代码桥（回调地址：${escapeHtml(redirectHost)}）。请输入客户端 Token 以确认授权。</p>
${fields}
<input type="hidden" name="approve" value="1" />
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}" />
<input type="password" name="password" placeholder="客户端 Token (ASTRA_TOKEN)" autocomplete="off" required autofocus />
<button type="submit">授权并继续</button>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
</form></body></html>`;
}

async function readBody(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error("Request body too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseBodyParams(req, raw) {
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  if (contentType.includes("application/json")) {
    const parsed = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid JSON body.");
    }
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(parsed)) {
      if (v !== undefined && v !== null) params.set(k, String(v));
    }
    return params;
  }
  return new URLSearchParams(raw);
}

function getWindowBucket(map, ip, now, windowMs) {
  let list = map.get(ip);
  if (list) {
    while (list.length && list[0] <= now - windowMs) list.shift();
    if (list.length === 0) {
      map.delete(ip);
      list = null;
    } else {
      map.delete(ip);
      map.set(ip, list);
    }
  }
  if (!list) {
    if (map.size >= MAX_IP_BUCKETS) {
      for (const [k, arr] of map) {
        while (arr.length && arr[0] <= now - windowMs) arr.shift();
        if (arr.length === 0) map.delete(k);
      }
      if (map.size >= MAX_IP_BUCKETS) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) map.delete(oldestKey);
      }
    }
    list = [];
    map.set(ip, list);
  }
  return list;
}

function retryAfterSeconds(oldestTs, now, windowMs) {
  return String(Math.max(1, Math.ceil((oldestTs + windowMs - now) / 1000)));
}

export function createOAuthServer({
  getIssuer,
  hasExplicitIssuer = () => false,
  isDirectLocalRequest = () => false,
  statePath,
  verifyPassword,
  getAuthFingerprint = () => "static",
  onLog = () => {},
  maxClients = MAX_CLIENTS,
  maxTokensPerClient = MAX_FAMILIES_PER_CLIENT,
  registerLimit = REGISTER_LIMIT,
  registerWindowMs = REGISTER_WINDOW_MS,
  failLimit = FAIL_LIMIT,
  failWindowMs = FAIL_WINDOW_MS,
  tokenLimit = TOKEN_LIMIT,
  tokenWindowMs = TOKEN_WINDOW_MS,
  codeTtlMs = CODE_TTL_MS,
  accessTokenTtlMs = ACCESS_TOKEN_TTL_MS,
  refreshTokenTtlMs = REFRESH_TOKEN_TTL_MS
} = {}) {
  const codes = new Map();
  const consumedCodes = new Map();
  const mcpSessions = new Map();
  const authFailuresByIp = new Map();
  const registerValidByIp = new Map();
  const registerBadByIp = new Map();
  const tokenRequestsByIp = new Map();
  const csrfKey = crypto.randomBytes(32);

  function currentFingerprint() {
    return String(getAuthFingerprint() || "static");
  }

  function signingKey(kind) {
    const fp = currentFingerprint();
    return crypto.createHash("sha256").update(`astra-oauth-hmac-${kind}:${fp}`, "utf8").digest();
  }

  function signStatelessCode({ clientId, redirectUri, codeChallenge, codeChallengeMethod, scope, resource, expiresAt }) {
    const payload = Buffer.from(
      JSON.stringify({
        k: "ac",
        c: String(clientId || ""),
        r: String(redirectUri || ""),
        h: String(codeChallenge || ""),
        m: String(codeChallengeMethod || "S256"),
        s: String(scope || SCOPE),
        res: String(resource || ""),
        e: Number(expiresAt),
        fp: currentFingerprint().slice(0, 16),
        n: crypto.randomBytes(8).toString("base64url")
      }),
      "utf8"
    ).toString("base64url");
    const sig = crypto.createHmac("sha256", signingKey("code")).update(payload).digest("base64url");
    return `astra_ac_${payload}.${sig}`;
  }

  function verifyStatelessCode(code) {
    const prefix = "astra_ac_";
    if (typeof code !== "string" || !code.startsWith(prefix)) return null;
    const body = code.slice(prefix.length);
    const dotIdx = body.indexOf(".");
    if (dotIdx <= 0 || body.indexOf(".", dotIdx + 1) !== -1) return null;
    const payloadB64 = body.slice(0, dotIdx);
    const sig = body.slice(dotIdx + 1);
    const expected = crypto.createHmac("sha256", signingKey("code")).update(payloadB64).digest("base64url");
    if (!timingSafeEqualStr(sig, expected)) return null;
    try {
      const decoded = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
      if (decoded?.k !== "ac") return null;
      if (decoded?.fp !== currentFingerprint().slice(0, 16)) return null;
      const expiresAt = Number(decoded?.e || 0);
      if (!expiresAt || expiresAt <= Date.now()) return null;
      return {
        clientId: String(decoded.c || ""),
        redirectUri: String(decoded.r || ""),
        codeChallenge: String(decoded.h || ""),
        codeChallengeMethod: String(decoded.m || "S256"),
        scope: String(decoded.s || SCOPE),
        resource: String(decoded.res || ""),
        expiresAt,
        fp: currentFingerprint()
      };
    } catch {
      return null;
    }
  }

  function signStatelessToken(kind, { clientId, scope, family, expiresAt }) {
    const tag = kind === "refresh" ? "rt" : "at";
    const payload = Buffer.from(
      JSON.stringify({
        k: tag,
        c: String(clientId || ""),
        s: String(scope || SCOPE),
        f: String(family || ""),
        e: Number(expiresAt),
        fp: currentFingerprint().slice(0, 16),
        n: crypto.randomBytes(8).toString("base64url")
      }),
      "utf8"
    ).toString("base64url");
    const sig = crypto.createHmac("sha256", signingKey(kind)).update(payload).digest("base64url");
    return `astra_${tag}_${payload}.${sig}`;
  }

  function verifyStatelessToken(token, expectedKind = "access") {
    const tag = expectedKind === "refresh" ? "rt" : "at";
    const prefix = `astra_${tag}_`;
    if (typeof token !== "string" || !token.startsWith(prefix)) return null;
    const body = token.slice(prefix.length);
    const dotIdx = body.indexOf(".");
    if (dotIdx <= 0 || body.indexOf(".", dotIdx + 1) !== -1) return null;
    const payloadB64 = body.slice(0, dotIdx);
    const sig = body.slice(dotIdx + 1);
    const expected = crypto.createHmac("sha256", signingKey(expectedKind)).update(payloadB64).digest("base64url");
    if (!timingSafeEqualStr(sig, expected)) return null;
    try {
      const decoded = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
      if (decoded?.k !== tag) return null;
      if (decoded?.fp !== currentFingerprint().slice(0, 16)) return null;
      const expiresAt = Number(decoded?.e || 0);
      if (!expiresAt || expiresAt <= Date.now()) return null;
      return {
        clientId: String(decoded.c || ""),
        scope: String(decoded.s || SCOPE),
        family: String(decoded.f || ""),
        expiresAt,
        fp: currentFingerprint()
      };
    } catch {
      return null;
    }
  }

  function isCodeConsumed(codeHash) {
    const now = Date.now();
    for (const [k, exp] of consumedCodes) {
      if (exp <= now) consumedCodes.delete(k);
    }
    const exp = consumedCodes.get(codeHash);
    return Boolean(exp && exp > now);
  }

  function markCodeConsumed(codeHash, expiresAt) {
    const now = Date.now();
    for (const [k, exp] of consumedCodes) {
      if (exp <= now) consumedCodes.delete(k);
    }
    while (consumedCodes.size >= MAX_CONSUMED_CODES) {
      const oldest = consumedCodes.keys().next().value;
      if (oldest === undefined) break;
      consumedCodes.delete(oldest);
    }
    consumedCodes.set(codeHash, Math.max(now + 1000, Number(expiresAt) || now + codeTtlMs));
  }

  function pruneMcpSessions(now = Date.now()) {
    const fp = currentFingerprint();
    for (const [sid, entry] of mcpSessions) {
      if (!entry || entry.expiresAt <= now || entry.fp !== fp) {
        mcpSessions.delete(sid);
      }
    }
    while (mcpSessions.size >= MAX_MCP_SESSIONS) {
      const oldest = mcpSessions.keys().next().value;
      if (oldest === undefined) break;
      mcpSessions.delete(oldest);
    }
  }

  function lookupMcpSession(sessionId) {
    const sid = String(sessionId || "").trim();
    if (!sid) return null;
    const entry = mcpSessions.get(sid);
    if (!entry) return null;
    const now = Date.now();
    if (entry.expiresAt <= now || entry.fp !== currentFingerprint()) {
      mcpSessions.delete(sid);
      return null;
    }
    mcpSessions.delete(sid);
    entry.lastSeenAt = now;
    entry.expiresAt = now + MCP_SESSION_TTL_MS;
    mcpSessions.set(sid, entry);
    return entry;
  }

  function registerMcpSession(clientInfo = {}, { req } = {}) {
    const now = Date.now();
    const existingRaw = req?.headers?.["mcp-session-id"];
    const existingSid = String(Array.isArray(existingRaw) ? existingRaw[0] : existingRaw || "").trim();
    const validExisting = existingSid && lookupMcpSession(existingSid) ? existingSid : "";
    const sid = validExisting || `astra_sid_${crypto.randomBytes(16).toString("base64url")}`;
    if (!mcpSessions.has(sid)) {
      pruneMcpSessions(now);
    } else {
      mcpSessions.delete(sid);
    }
    mcpSessions.set(sid, {
      sessionId: sid,
      clientName: String(clientInfo?.name || "").trim().slice(0, 80),
      clientVersion: String(clientInfo?.version || "").trim().slice(0, 40),
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + MCP_SESSION_TTL_MS,
      fp: currentFingerprint()
    });
    return sid;
  }

  function clearMcpSessions() {
    mcpSessions.clear();
  }

  function normalizeClientRecord(item) {
    if (!item || typeof item !== "object") return null;
    const clientId = String(item.client_id || "").trim();
    if (!clientId) return null;
    const rawUris = Array.isArray(item.redirect_uris) ? item.redirect_uris : [];
    const redirectUris = Array.from(new Set(rawUris.filter((u) => isAllowedRedirectUri(u)))).slice(0, MAX_REDIRECT_URIS);
    if (redirectUris.length === 0) return null;
    const method = item.token_endpoint_auth_method || "none";
    if (method !== "none") return null;
    return {
      client_id: clientId,
      client_name: typeof item.client_name === "string" ? item.client_name.slice(0, 120) : "MCP Client",
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      created_at: Number(item.created_at) || Date.now()
    };
  }

  function pruneTokenMap(map, now, fp, maxEntries = MAX_ACTIVE_TOKENS) {
    if (!map || typeof map !== "object" || Array.isArray(map)) return {};
    const entries = [];
    for (const [hash, entry] of Object.entries(map)) {
      if (!/^[0-9a-f]{64}$/.test(hash) || !entry || typeof entry !== "object") continue;
      const clientId = String(entry.client_id || "");
      if (!clientId) continue;
      const exp = Number(entry.exp) || 0;
      if (exp <= now) continue;
      if (entry.fp !== fp) continue;
      const family = typeof entry.family === "string" && entry.family ? entry.family : hash.slice(0, 24);
      entries.push([
        hash,
        {
          client_id: clientId,
          exp,
          scope: String(entry.scope || SCOPE),
          fp,
          family
        }
      ]);
    }
    if (entries.length > maxEntries) {
      entries.sort((a, b) => a[1].exp - b[1].exp);
      entries.splice(0, entries.length - maxEntries);
    }
    return Object.fromEntries(entries);
  }

  function pruneUsedRefreshMap(map, now, fp, maxEntries = MAX_USED_REFRESH_TOKENS) {
    if (!map || typeof map !== "object" || Array.isArray(map)) return {};
    const entries = [];
    for (const [hash, entry] of Object.entries(map)) {
      if (!/^[0-9a-f]{64}$/.test(hash) || !entry || typeof entry !== "object") continue;
      const clientId = String(entry.client_id || "");
      const family = typeof entry.family === "string" ? entry.family : "";
      if (!clientId || !family) continue;
      const exp = Number(entry.exp) || 0;
      if (exp <= now) continue;
      if (entry.fp !== fp) continue;
      entries.push([hash, { client_id: clientId, family, exp, fp }]);
    }
    if (entries.length > maxEntries) {
      entries.sort((a, b) => a[1].exp - b[1].exp);
      entries.splice(0, entries.length - maxEntries);
    }
    return Object.fromEntries(entries);
  }

  function pruneRevokedFamilies(map, now, fp, maxEntries = MAX_REVOKED_FAMILIES) {
    if (!map || typeof map !== "object" || Array.isArray(map)) return {};
    const entries = [];
    for (const [family, entry] of Object.entries(map)) {
      if (!family || !entry || typeof entry !== "object") continue;
      const exp = Number(entry.exp) || 0;
      if (exp <= now || entry.fp !== fp) continue;
      entries.push([family, { exp, fp }]);
    }
    if (entries.length > maxEntries) {
      entries.sort((a, b) => a[1].exp - b[1].exp);
      entries.splice(0, entries.length - maxEntries);
    }
    return Object.fromEntries(entries);
  }

  function pruneCodes(now = Date.now()) {
    const fp = currentFingerprint();
    for (const [code, entry] of codes) {
      if (!entry || entry.expiresAt <= now || entry.fp !== fp) codes.delete(code);
    }
    while (codes.size >= MAX_CODES) {
      const oldest = codes.keys().next().value;
      if (!oldest) break;
      codes.delete(oldest);
    }
  }

  function pruneState() {
    const now = Date.now();
    const fp = currentFingerprint();
    state.accessTokens = pruneTokenMap(state.accessTokens, now, fp);
    state.refreshTokens = pruneTokenMap(state.refreshTokens, now, fp);
    state.usedRefreshTokens = pruneUsedRefreshMap(state.usedRefreshTokens, now, fp);
    state.revokedFamilies = pruneRevokedFamilies(state.revokedFamilies, now, fp);
    pruneCodes(now);
  }

  function loadState() {
    const empty = { clients: [], accessTokens: {}, refreshTokens: {}, usedRefreshTokens: {}, revokedFamilies: {} };
    if (!statePath) return empty;
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
      const clients = [];
      const seen = new Set();
      for (const item of Array.isArray(raw?.clients) ? raw.clients : []) {
        const normalized = normalizeClientRecord(item);
        if (!normalized || seen.has(normalized.client_id)) continue;
        seen.add(normalized.client_id);
        clients.push(normalized);
      }
      const now = Date.now();
      const fp = currentFingerprint();
      return {
        clients: clients.slice(-Math.max(1, maxClients)),
        accessTokens: pruneTokenMap(raw?.accessTokens, now, fp),
        refreshTokens: pruneTokenMap(raw?.refreshTokens, now, fp),
        usedRefreshTokens: pruneUsedRefreshMap(raw?.usedRefreshTokens, now, fp),
        revokedFamilies: pruneRevokedFamilies(raw?.revokedFamilies, now, fp)
      };
    } catch {
      return empty;
    }
  }

  let state = loadState();

  function snapshotState() {
    return JSON.parse(JSON.stringify(state));
  }

  function save() {
    pruneState();
    if (!statePath) return;
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      writeSecretFile(statePath, JSON.stringify(state, null, 2) + "\n");
    } catch (err) {
      const code = err && typeof err.code === "string" ? err.code : "ERR_WRITE";
      onLog("OAuth 状态持久化失败", `${path.basename(statePath)} (${code})`);
      throw err;
    }
  }

  function revokeFamilyAccessTokens(family) {
    if (!family) return;
    for (const [hash, entry] of Object.entries(state.accessTokens)) {
      if (entry && entry.family === family) delete state.accessTokens[hash];
    }
  }

  function revokeFamily(family) {
    if (!family) return;
    revokeFamilyAccessTokens(family);
    for (const [hash, entry] of Object.entries(state.refreshTokens)) {
      if (entry && entry.family === family) delete state.refreshTokens[hash];
    }
    for (const [hash, entry] of Object.entries(state.usedRefreshTokens)) {
      if (entry && entry.family === family) delete state.usedRefreshTokens[hash];
    }
    state.revokedFamilies[family] = {
      exp: Date.now() + Math.max(accessTokenTtlMs, refreshTokenTtlMs),
      fp: currentFingerprint()
    };
  }

  function isFamilyRevoked(family) {
    if (!family) return false;
    const entry = state.revokedFamilies?.[family];
    if (!entry) return false;
    if (entry.exp <= Date.now() || entry.fp !== currentFingerprint()) {
      delete state.revokedFamilies[family];
      return false;
    }
    return true;
  }

  function enforceClientFamilyCap(clientId, now = Date.now()) {
    const cap = Math.max(1, maxTokensPerClient);
    const fp = currentFingerprint();
    const familyExpiry = new Map();
    for (const map of [state.accessTokens, state.refreshTokens]) {
      for (const entry of Object.values(map)) {
        if (!entry || entry.client_id !== clientId || entry.exp <= now || entry.fp !== fp) continue;
        const prev = familyExpiry.get(entry.family) || 0;
        if (entry.exp > prev) familyExpiry.set(entry.family, entry.exp);
      }
    }
    if (familyExpiry.size < cap) return;
    const sorted = Array.from(familyExpiry.entries()).sort((a, b) => a[1] - b[1]);
    while (sorted.length >= cap) {
      const [victimFamily] = sorted.shift();
      revokeFamily(victimFamily);
    }
  }

  function isAccessTokenValid(token) {
    if (typeof token !== "string" || !token) return false;
    const hash = sha256hex(token);
    const entry = state.accessTokens[hash];
    if (entry) {
      if (entry.exp <= Date.now() || entry.fp !== currentFingerprint() || isFamilyRevoked(entry.family)) {
        delete state.accessTokens[hash];
        return false;
      }
      return true;
    }
    const stateless = verifyStatelessToken(token, "access");
    if (!stateless) return false;
    if (stateless.family && isFamilyRevoked(stateless.family)) return false;
    return true;
  }

  function findClient(clientId) {
    if (!clientId) return null;
    return state.clients.find((c) => c.client_id === clientId) || null;
  }

  function clientHasActiveTokens(clientId, now = Date.now()) {
    const fp = currentFingerprint();
    return (
      Object.values(state.accessTokens).some((t) => t && t.client_id === clientId && t.exp > now && t.fp === fp) ||
      Object.values(state.refreshTokens).some((t) => t && t.client_id === clientId && t.exp > now && t.fp === fp)
    );
  }

  function issueTokens(clientId, scope = SCOPE, existingFamily = "") {
    const before = snapshotState();
    try {
      const now = Date.now();
      const fp = currentFingerprint();
      let family = existingFamily;
      if (family) {
        revokeFamilyAccessTokens(family);
      } else {
        enforceClientFamilyCap(clientId, now);
        family = crypto.randomBytes(16).toString("base64url");
      }
      const accessExp = now + accessTokenTtlMs;
      const refreshExp = now + refreshTokenTtlMs;
      const access = signStatelessToken("access", { clientId, scope, family, expiresAt: accessExp });
      const refresh = signStatelessToken("refresh", { clientId, scope, family, expiresAt: refreshExp });
      state.accessTokens[sha256hex(access)] = { client_id: clientId, exp: accessExp, scope, fp, family };
      state.refreshTokens[sha256hex(refresh)] = { client_id: clientId, exp: refreshExp, scope, fp, family };
      save();
      return {
        access_token: access,
        token_type: "Bearer",
        expires_in: Math.max(1, Math.floor(accessTokenTtlMs / 1000)),
        refresh_token: refresh,
        scope
      };
    } catch (err) {
      state = before;
      throw err;
    }
  }

  function protectedResourceMetadata(req) {
    const issuer = stripTrailingSlash(getIssuer(req));
    return {
      resource: `${issuer}/mcp`,
      authorization_servers: [issuer],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ["header"]
    };
  }

  function oauthMetadata(req) {
    const issuer = stripTrailingSlash(getIssuer(req));
    return {
      issuer,
      authorization_response_iss_parameter_supported: true,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [SCOPE]
    };
  }

  function sendRegisterError(req, res, status, error, description, extraHeaders = {}) {
    sendJson(req, res, status, { error, ...(description ? { error_description: description } : {}) }, extraHeaders);
  }

  async function handleRegister(req, res) {
    const now = Date.now();
    const ip = clientIp(req);
    const validBucket = getWindowBucket(registerValidByIp, ip, now, registerWindowMs);
    if (validBucket.length >= registerLimit) {
      sendRegisterError(req, res, 429, "temporarily_unavailable", "Too many registration requests, please try again later.", {
        "Retry-After": retryAfterSeconds(validBucket[0], now, registerWindowMs)
      });
      return;
    }
    const badLimit = Math.max(10, registerLimit * 3);
    const badBucket = getWindowBucket(registerBadByIp, ip, now, registerWindowMs);
    if (badBucket.length >= badLimit) {
      sendRegisterError(req, res, 429, "temporarily_unavailable", "Too many invalid registration requests, please try again later.", {
        "Retry-After": retryAfterSeconds(badBucket[0], now, registerWindowMs)
      });
      return;
    }

    const rejectBad = (error, description) => {
      badBucket.push(now);
      sendRegisterError(req, res, 400, error, description);
    };

    let body;
    try {
      const raw = await readBody(req);
      body = JSON.parse(raw || "{}");
    } catch {
      rejectBad("invalid_client_metadata", "Invalid JSON body.");
      return;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      rejectBad("invalid_client_metadata", "Client metadata must be a JSON object.");
      return;
    }
    const rawUris = body.redirect_uris;
    if (!Array.isArray(rawUris) || rawUris.length === 0) {
      rejectBad("invalid_redirect_uri", "redirect_uris is required.");
      return;
    }
    if (rawUris.length > MAX_REDIRECT_URIS) {
      rejectBad("invalid_redirect_uri", `At most ${MAX_REDIRECT_URIS} redirect_uris are allowed.`);
      return;
    }
    if (rawUris.some((uri) => typeof uri !== "string" || !uri || uri.trim() !== uri)) {
      rejectBad("invalid_redirect_uri", "Each redirect_uri must be a non-empty trimmed string.");
      return;
    }
    const redirectUris = Array.from(new Set(rawUris));
    if (redirectUris.some((uri) => !isAllowedRedirectUri(uri))) {
      rejectBad("invalid_redirect_uri", "redirect_uris must use https:// or http://localhost|127.0.0.1 (no fragments or credentials).");
      return;
    }
    const requestedAuthMethod = body.token_endpoint_auth_method;
    if (requestedAuthMethod !== undefined && requestedAuthMethod !== "none") {
      rejectBad("invalid_client_metadata", "Only public clients (token_endpoint_auth_method=none) are supported.");
      return;
    }
    let victimIdx = -1;
    if (state.clients.length >= Math.max(1, maxClients)) {
      victimIdx = state.clients.findIndex((c) => !clientHasActiveTokens(c.client_id, now));
      if (victimIdx === -1) {
        sendRegisterError(req, res, 429, "temporarily_unavailable", "Client registry is full and all clients hold active tokens.");
        return;
      }
    }

    const clientName = typeof body.client_name === "string" && body.client_name.trim()
      ? body.client_name.trim().slice(0, 120)
      : "MCP Client";
    const clientId = `astra_${crypto.randomBytes(16).toString("base64url")}`;
    const client = {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      created_at: now
    };
    const before = snapshotState();
    try {
      if (victimIdx !== -1) state.clients.splice(victimIdx, 1);
      state.clients.push(client);
      save();
    } catch {
      state = before;
      onLog("OAuth 状态保存失败", "客户端注册");
      sendRegisterError(req, res, 500, "server_error", "Failed to persist OAuth client registration.");
      return;
    }
    validBucket.push(now);
    onLog("OAuth 客户端注册", clientId);
    sendJson(req, res, 201, {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: client.grant_types,
      response_types: client.response_types,
      client_id_issued_at: Math.floor(now / 1000)
    });
  }

  function computeCsrf(fields) {
    const canonical = JSON.stringify([
      fields.clientId,
      fields.redirectUri,
      fields.state,
      fields.codeChallenge,
      fields.codeChallengeMethod,
      fields.scope,
      fields.resource
    ]);
    return crypto.createHmac("sha256", csrfKey).update(canonical, "utf8").digest("base64url");
  }

  function hiddenParams(fields) {
    const hidden = {};
    if (fields.clientId) hidden.client_id = fields.clientId;
    if (fields.redirectUri) hidden.redirect_uri = fields.redirectUri;
    if (fields.state) hidden.state = fields.state;
    if (fields.codeChallenge) hidden.code_challenge = fields.codeChallenge;
    if (fields.codeChallengeMethod) hidden.code_challenge_method = fields.codeChallengeMethod;
    if (fields.scope) hidden.scope = fields.scope;
    if (fields.resource) hidden.resource = fields.resource;
    if (fields.responseType) hidden.response_type = fields.responseType;
    return hidden;
  }

  function parseAuthorizeFields(params, { defaultResponseType = "" } = {}) {
    const codeChallenge = String(params.get("code_challenge") || "");
    const codeChallengeMethod = String(params.get("code_challenge_method") || "S256");
    return {
      clientId: String(params.get("client_id") || ""),
      redirectUri: String(params.get("redirect_uri") || ""),
      responseType: String(params.get("response_type") || defaultResponseType),
      state: String(params.get("state") || ""),
      codeChallenge,
      codeChallengeMethod,
      scope: SCOPE,
      resource: String(params.get("resource") || "")
    };
  }

  function validateAuthorizeFields(req, fields) {
    const client = findClient(fields.clientId);
    if (!client) {
      return { error: { status: 400, error: "invalid_client", description: "Unknown client_id." } };
    }
    if (!fields.redirectUri || !client.redirect_uris.includes(fields.redirectUri)) {
      return { error: { status: 400, error: "invalid_request", description: "redirect_uri is not registered for this client." } };
    }
    if (fields.responseType !== "code") {
      return { error: { status: 400, error: "unsupported_response_type", description: "Only response_type=code is supported." } };
    }
    if (fields.codeChallengeMethod !== "S256") {
      return { error: { status: 400, error: "invalid_request", description: "PKCE code_challenge_method must be S256." } };
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(fields.codeChallenge)) {
      return { error: { status: 400, error: "invalid_request", description: "A valid PKCE S256 code_challenge is required." } };
    }
    if (fields.state.length > MAX_STATE_LENGTH) {
      return { error: { status: 400, error: "invalid_request", description: "state is too long." } };
    }
    if (fields.resource) {
      const issuer = stripTrailingSlash(getIssuer(req));
      const expected = `${issuer}/mcp`;
      const provided = stripTrailingSlash(fields.resource);
      if (provided !== expected) {
        return { error: { status: 400, error: "invalid_target", description: "resource does not match this MCP server." } };
      }
    }
    return { client };
  }

  function sendAuthorizeError(req, res, status, error, description, extraHeaders = {}) {
    if (wantsJson(req)) {
      sendJson(req, res, status, { error, error_description: description }, extraHeaders);
      return;
    }
    const title = status === 429 ? "请求过于频繁" : "授权失败";
    sendHtml(req, res, status, renderErrorPage(title, description), extraHeaders);
  }

  function requestOriginAllowed(req) {
    const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
    if (secFetchSite === "cross-site") return false;
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    const allowed = new Set();
    const issuerOrigin = originOf(getIssuer(req));
    if (issuerOrigin) allowed.add(issuerOrigin);
    if (!hasExplicitIssuer(req)) {
      const host = String(req.headers.host || "").trim();
      if (host) {
        const fwd = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
        let proto = fwd === "http" || fwd === "https" ? fwd : null;
        if (!proto && (req.headers["cf-ray"] || req.headers["cf-visitor"])) proto = "https";
        if (!proto) proto = "http";
        const reqOrigin = originOf(`${proto}://${host}`);
        if (reqOrigin) allowed.add(reqOrigin);
      }
    } else if (isDirectLocalRequest(req)) {
      const host = String(req.headers.host || "").trim();
      const reqOrigin = originOf(`http://${host}`);
      if (reqOrigin && isLoopbackHost(new URL(reqOrigin).hostname)) {
        allowed.add(reqOrigin);
      }
    }
    return allowed.has(String(origin));
  }

  function getAuthFailureEntry(ip, now) {
    let entry = authFailuresByIp.get(ip);
    if (entry) {
      while (entry.failures.length && entry.failures[0] <= now - failWindowMs) entry.failures.shift();
      if (entry.lockoutUntil <= now && entry.failures.length === 0) {
        authFailuresByIp.delete(ip);
        entry = null;
      } else {
        authFailuresByIp.delete(ip);
        authFailuresByIp.set(ip, entry);
      }
    }
    if (!entry) {
      if (authFailuresByIp.size >= MAX_IP_BUCKETS) {
        for (const [k, v] of authFailuresByIp) {
          while (v.failures.length && v.failures[0] <= now - failWindowMs) v.failures.shift();
          if (v.lockoutUntil <= now && v.failures.length === 0) authFailuresByIp.delete(k);
        }
        if (authFailuresByIp.size >= MAX_IP_BUCKETS) {
          const oldestKey = authFailuresByIp.keys().next().value;
          if (oldestKey !== undefined) authFailuresByIp.delete(oldestKey);
        }
      }
      entry = { failures: [], lockoutUntil: 0 };
      authFailuresByIp.set(ip, entry);
    }
    return entry;
  }

  async function handleAuthorizeGet(req, res, url) {
    const fields = parseAuthorizeFields(url.searchParams);
    const validated = validateAuthorizeFields(req, fields);
    if (validated.error) {
      sendAuthorizeError(req, res, validated.error.status, validated.error.error, validated.error.description);
      return;
    }
    const csrf = computeCsrf(fields);
    sendHtml(
      req,
      res,
      200,
      renderAuthorizePage({
        clientName: validated.client.client_name,
        redirectHost: hostOf(fields.redirectUri),
        hidden: hiddenParams(fields),
        csrf
      })
    );
  }

  async function handleAuthorizePost(req, res) {
    if (!requestOriginAllowed(req)) {
      sendAuthorizeError(req, res, 403, "access_denied", "Cross-site request blocked.");
      return;
    }
    let params;
    try {
      params = parseBodyParams(req, await readBody(req));
    } catch (err) {
      sendAuthorizeError(req, res, 400, "invalid_request", err.message);
      return;
    }
    const approveFlag = params.get("approve") === "1";
    const fields = parseAuthorizeFields(params, {
      defaultResponseType: approveFlag ? "code" : ""
    });
    const validated = validateAuthorizeFields(req, fields);
    if (validated.error) {
      sendAuthorizeError(req, res, validated.error.status, validated.error.error, validated.error.description);
      return;
    }
    const csrf = computeCsrf(fields);
    const providedCsrf = params.get("csrf");
    if (providedCsrf !== null && providedCsrf !== "") {
      if (!timingSafeEqualStr(providedCsrf, csrf)) {
        sendAuthorizeError(req, res, 403, "access_denied", "Invalid CSRF token.");
        return;
      }
    } else if (!approveFlag) {
      sendAuthorizeError(req, res, 403, "access_denied", "Missing CSRF token.");
      return;
    }

    const now = Date.now();
    const ip = clientIp(req);
    const failureEntry = getAuthFailureEntry(ip, now);
    if (now < failureEntry.lockoutUntil) {
      sendAuthorizeError(
        req,
        res,
        429,
        "temporarily_unavailable",
        "Too many failed authorization attempts, please try again later.",
        { "Retry-After": String(Math.max(1, Math.ceil((failureEntry.lockoutUntil - now) / 1000))) }
      );
      return;
    }

    const rawCredential =
      params.get("password") ||
      params.get("pin") ||
      params.get("token") ||
      "";
    const credential = extractCredentialFromInput(rawCredential);
    if (!verifyPassword(credential)) {
      failureEntry.failures.push(now);
      if (failureEntry.failures.length >= Math.max(1, failLimit)) {
        failureEntry.failures.length = 0;
        failureEntry.lockoutUntil = now + failWindowMs;
        sendAuthorizeError(
          req,
          res,
          429,
          "temporarily_unavailable",
          "Too many failed authorization attempts, please try again later.",
          { "Retry-After": String(Math.max(1, Math.ceil(failWindowMs / 1000))) }
        );
        return;
      }
      if (wantsJson(req)) {
        sendJson(req, res, 401, { error: "access_denied", error_description: "Invalid client token." });
        return;
      }
      sendHtml(
        req,
        res,
        401,
        renderAuthorizePage({
          clientName: validated.client.client_name,
          redirectHost: hostOf(fields.redirectUri),
          hidden: hiddenParams(fields),
          csrf,
          error: "客户端 Token 不正确，请重试。"
        })
      );
      return;
    }

    authFailuresByIp.delete(ip);
    pruneCodes(now);
    const expiresAt = now + codeTtlMs;
    const code = signStatelessCode({
      clientId: validated.client.client_id,
      redirectUri: fields.redirectUri,
      codeChallenge: fields.codeChallenge,
      codeChallengeMethod: fields.codeChallengeMethod,
      scope: SCOPE,
      resource: fields.resource,
      expiresAt
    });
    codes.set(code, {
      clientId: validated.client.client_id,
      redirectUri: fields.redirectUri,
      codeChallenge: fields.codeChallenge,
      codeChallengeMethod: fields.codeChallengeMethod,
      scope: SCOPE,
      resource: fields.resource,
      expiresAt,
      fp: currentFingerprint()
    });
    const issuer = stripTrailingSlash(getIssuer(req));
    const dest = new URL(fields.redirectUri);
    dest.searchParams.set("code", code);
    dest.searchParams.set("iss", issuer);
    if (fields.state) dest.searchParams.set("state", fields.state);
    onLog("OAuth 授权", validated.client.client_id);
    res.writeHead(302, {
      ...corsHeaders(),
      Location: dest.toString(),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer"
    });
    res.end();
  }

  async function handleToken(req, res) {
    const now = Date.now();
    const ip = clientIp(req);
    const tokenBucket = getWindowBucket(tokenRequestsByIp, ip, now, tokenWindowMs);
    if (tokenBucket.length >= Math.max(1, tokenLimit)) {
      sendJson(
        req,
        res,
        429,
        { error: "temporarily_unavailable", error_description: "Too many token requests, please try again later." },
        { "Retry-After": retryAfterSeconds(tokenBucket[0], now, tokenWindowMs) }
      );
      return;
    }
    tokenBucket.push(now);

    let params;
    try {
      params = parseBodyParams(req, await readBody(req));
    } catch (err) {
      sendJson(req, res, 400, { error: "invalid_request", error_description: err.message });
      return;
    }
    const grantType = String(params.get("grant_type") || "");

    if (grantType === "authorization_code") {
      const clientId = String(params.get("client_id") || "");
      const code = String(params.get("code") || "");
      const redirectUri = String(params.get("redirect_uri") || "");
      const codeVerifier = String(params.get("code_verifier") || "");
      const codeHash = code ? sha256hex(code) : "";
      let record = code ? codes.get(code) : undefined;
      if (record) {
        codes.delete(code);
        markCodeConsumed(codeHash, record.expiresAt);
      } else if (code && !isCodeConsumed(codeHash)) {
        const stateless = verifyStatelessCode(code);
        if (stateless) {
          markCodeConsumed(codeHash, stateless.expiresAt);
          record = stateless;
        }
      }
      if (!record) {
        sendJson(req, res, 400, { error: "invalid_grant", error_description: "Authorization code is invalid or expired." });
        return;
      }
      if (record.expiresAt <= Date.now() || record.fp !== currentFingerprint()) {
        sendJson(req, res, 400, { error: "invalid_grant", error_description: "Authorization code is invalid or expired." });
        return;
      }
      if (!clientId || record.clientId !== clientId) {
        sendJson(req, res, 400, { error: "invalid_grant", error_description: "Client mismatch." });
        return;
      }
      if (record.redirectUri !== redirectUri) {
        sendJson(req, res, 400, { error: "invalid_grant", error_description: "redirect_uri mismatch." });
        return;
      }
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) {
        sendJson(req, res, 400, { error: "invalid_grant", error_description: "PKCE verification failed." });
        return;
      }
      const computedChallenge = crypto.createHash("sha256").update(codeVerifier, "utf8").digest("base64url");
      if (!timingSafeEqualStr(computedChallenge, record.codeChallenge)) {
        sendJson(req, res, 400, { error: "invalid_grant", error_description: "PKCE verification failed." });
        return;
      }
      let tokens;
      try {
        tokens = issueTokens(record.clientId, record.scope || SCOPE);
      } catch {
        codes.set(code, record);
        consumedCodes.delete(codeHash);
        onLog("OAuth 状态保存失败", "令牌签发");
        sendJson(req, res, 500, { error: "server_error", error_description: "Failed to persist OAuth token state." });
        return;
      }
      onLog("OAuth 令牌签发", record.clientId);
      sendJson(req, res, 200, tokens);
      return;
    }

    if (grantType === "refresh_token") {
      const clientId = String(params.get("client_id") || "");
      const refreshToken = String(params.get("refresh_token") || "");
      const hash = refreshToken ? sha256hex(refreshToken) : "";
      const fp = currentFingerprint();
      const used = hash ? state.usedRefreshTokens[hash] : undefined;
      if (used) {
        if (used.exp > Date.now() && used.fp === fp) {
          revokeFamily(used.family);
          try {
            save();
          } catch {
            state.usedRefreshTokens[hash] = used;
            onLog("OAuth 状态保存失败", "刷新重放吊销");
            sendJson(req, res, 500, { error: "server_error", error_description: "Failed to persist OAuth token state." });
            return;
          }
          onLog("OAuth 刷新重放吊销", used.client_id);
          sendJson(req, res, 400, {
            error: "invalid_grant",
            error_description: "Refresh token replay detected; token family revoked."
          });
          return;
        }
        delete state.usedRefreshTokens[hash];
      }
      let entry = hash ? state.refreshTokens[hash] : undefined;
      if (!entry) {
        const stateless = verifyStatelessToken(refreshToken, "refresh");
        if (stateless && (!stateless.family || !isFamilyRevoked(stateless.family))) {
          entry = {
            client_id: stateless.clientId,
            scope: stateless.scope,
            family: stateless.family || hash.slice(0, 24),
            exp: stateless.expiresAt,
            fp
          };
        }
      }
      if (!entry || entry.exp <= Date.now() || entry.fp !== fp || isFamilyRevoked(entry.family)) {
        if (hash && state.refreshTokens[hash]) {
          const before = snapshotState();
          try {
            delete state.refreshTokens[hash];
            save();
          } catch {
            state = before;
            onLog("OAuth 状态保存失败", "刷新令牌清理");
            sendJson(req, res, 500, { error: "server_error", error_description: "Failed to persist OAuth token state." });
            return;
          }
        }
        sendJson(req, res, 400, { error: "invalid_grant", error_description: "Invalid or expired refresh_token." });
        return;
      }
      if (!clientId || entry.client_id !== clientId || !findClient(clientId)) {
        sendJson(req, res, 400, { error: "invalid_grant", error_description: "Client mismatch." });
        return;
      }
      const before = snapshotState();
      let tokens;
      try {
        delete state.refreshTokens[hash];
        state.usedRefreshTokens[hash] = {
          client_id: clientId,
          family: entry.family,
          exp: entry.exp,
          fp: entry.fp
        };
        tokens = issueTokens(clientId, entry.scope || SCOPE, entry.family);
      } catch {
        state = before;
        onLog("OAuth 状态保存失败", "令牌刷新");
        sendJson(req, res, 500, { error: "server_error", error_description: "Failed to persist OAuth token state." });
        return;
      }
      onLog("OAuth 令牌刷新", clientId);
      sendJson(req, res, 200, tokens);
      return;
    }

    sendJson(req, res, 400, {
      error: "unsupported_grant_type",
      error_description: grantType ? `Unsupported grant_type: ${grantType}` : "Missing grant_type."
    });
  }

  async function handleRequest(req, res, url) {
    const p = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method || "GET";
    const isRead = method === "GET" || method === "HEAD";

    if (
      p === "/.well-known/oauth-protected-resource" ||
      p === "/.well-known/oauth-protected-resource/mcp"
    ) {
      if (method === "OPTIONS") {
        res.writeHead(204, { ...corsHeaders(), Allow: "GET, HEAD, OPTIONS" }).end();
        return true;
      }
      if (!isRead) {
        sendJson(req, res, 405, { error: "invalid_request" }, { Allow: "GET, HEAD, OPTIONS" });
        return true;
      }
      sendJson(req, res, 200, protectedResourceMetadata(req));
      return true;
    }

    if (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/openid-configuration") {
      if (method === "OPTIONS") {
        res.writeHead(204, { ...corsHeaders(), Allow: "GET, HEAD, OPTIONS" }).end();
        return true;
      }
      if (!isRead) {
        sendJson(req, res, 405, { error: "invalid_request" }, { Allow: "GET, HEAD, OPTIONS" });
        return true;
      }
      sendJson(req, res, 200, oauthMetadata(req));
      return true;
    }

    if (p === "/oauth/register") {
      if (method === "OPTIONS") {
        res.writeHead(204, { ...corsHeaders(), Allow: "POST, OPTIONS" }).end();
        return true;
      }
      if (method !== "POST") {
        sendJson(req, res, 405, { error: "invalid_request" }, { Allow: "POST, OPTIONS" });
        return true;
      }
      await handleRegister(req, res);
      return true;
    }

    if (p === "/oauth/authorize") {
      if (method === "OPTIONS") {
        res.writeHead(204, { ...corsHeaders(), Allow: "GET, HEAD, POST, OPTIONS" }).end();
        return true;
      }
      if (method === "GET" || method === "HEAD") {
        await handleAuthorizeGet(req, res, url);
        return true;
      }
      if (method === "POST") {
        await handleAuthorizePost(req, res);
        return true;
      }
      sendJson(req, res, 405, { error: "invalid_request" }, { Allow: "GET, HEAD, POST, OPTIONS" });
      return true;
    }

    if (p === "/oauth/token") {
      if (method === "OPTIONS") {
        res.writeHead(204, { ...corsHeaders(), Allow: "POST, OPTIONS" }).end();
        return true;
      }
      if (method !== "POST") {
        sendJson(req, res, 405, { error: "invalid_request" }, { Allow: "POST, OPTIONS" });
        return true;
      }
      await handleToken(req, res);
      return true;
    }

    return false;
  }

  return {
    handleRequest,
    isAccessTokenValid,
    protectedResourceMetadata,
    oauthMetadata,
    registerMcpSession,
    lookupMcpSession,
    clearMcpSessions
  };
}
