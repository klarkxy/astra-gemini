import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeSecretFile } from "./secure-file.mjs";

const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_LIMIT = 10;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const REGISTER_LIMIT = 30;
const MAX_CLIENTS = 200;
const MAX_REDIRECT_URIS = 20;
const MAX_CODES = 512;
const MAX_REDIRECT_URI_LENGTH = 2048;
const MAX_STATE_LENGTH = 4096;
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

function sendHtml(req, res, status, html) {
  const buf = Buffer.from(html, "utf8");
  res.writeHead(status, { ...PAGE_HEADERS, "Content-Length": buf.length });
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

export function createOAuthServer({
  getIssuer,
  statePath,
  verifyPassword,
  getAuthFingerprint = () => "static",
  onLog = () => {},
  maxClients = MAX_CLIENTS,
  registerLimit = REGISTER_LIMIT,
  registerWindowMs = REGISTER_WINDOW_MS,
  codeTtlMs = CODE_TTL_MS,
  accessTokenTtlMs = ACCESS_TOKEN_TTL_MS,
  refreshTokenTtlMs = REFRESH_TOKEN_TTL_MS
} = {}) {
  const codes = new Map();
  const authFailures = [];
  const registerAttempts = [];
  const csrfKey = crypto.randomBytes(32);
  let lockoutUntil = 0;

  function currentFingerprint() {
    return String(getAuthFingerprint() || "static");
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

  function pruneTokenMap(map, now, fp) {
    if (!map || typeof map !== "object" || Array.isArray(map)) return {};
    const out = {};
    for (const [hash, entry] of Object.entries(map)) {
      if (!/^[0-9a-f]{64}$/.test(hash) || !entry || typeof entry !== "object") continue;
      const exp = Number(entry.exp) || 0;
      if (exp <= now) continue;
      if (entry.fp !== fp) continue;
      out[hash] = {
        client_id: String(entry.client_id || ""),
        exp,
        scope: String(entry.scope || SCOPE),
        fp
      };
    }
    return out;
  }

  function pruneCodes(now = Date.now()) {
    for (const [code, entry] of codes) {
      if (!entry || entry.expiresAt <= now || entry.fp !== currentFingerprint()) codes.delete(code);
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
    pruneCodes(now);
  }

  function loadState() {
    const empty = { clients: [], accessTokens: {}, refreshTokens: {} };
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
        refreshTokens: pruneTokenMap(raw?.refreshTokens, now, fp)
      };
    } catch {
      return empty;
    }
  }

  let state = loadState();

  function save() {
    pruneState();
    if (!statePath) return;
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      writeSecretFile(statePath, JSON.stringify(state, null, 2) + "\n");
    } catch {
      // persistence failure must not break token issuance in memory
    }
  }

  function isAccessTokenValid(token) {
    if (typeof token !== "string" || !token) return false;
    const entry = state.accessTokens[sha256hex(token)];
    if (!entry) return false;
    if (entry.exp <= Date.now() || entry.fp !== currentFingerprint()) {
      delete state.accessTokens[sha256hex(token)];
      return false;
    }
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

  function issueTokens(clientId, scope = SCOPE) {
    const access = `astra_at_${crypto.randomBytes(32).toString("base64url")}`;
    const refresh = `astra_rt_${crypto.randomBytes(32).toString("base64url")}`;
    const now = Date.now();
    const fp = currentFingerprint();
    state.accessTokens[sha256hex(access)] = { client_id: clientId, exp: now + accessTokenTtlMs, scope, fp };
    state.refreshTokens[sha256hex(refresh)] = { client_id: clientId, exp: now + refreshTokenTtlMs, scope, fp };
    save();
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.max(1, Math.floor(accessTokenTtlMs / 1000)),
      refresh_token: refresh,
      scope
    };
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

  function sendRegisterError(req, res, status, error, description) {
    sendJson(req, res, status, { error, ...(description ? { error_description: description } : {}) });
  }

  async function handleRegister(req, res) {
    const now = Date.now();
    while (registerAttempts.length && registerAttempts[0] <= now - registerWindowMs) registerAttempts.shift();
    if (registerAttempts.length >= registerLimit) {
      sendRegisterError(req, res, 429, "temporarily_unavailable", "Too many registration requests, please try again later.");
      return;
    }
    registerAttempts.push(now);

    let body;
    try {
      const raw = await readBody(req);
      body = JSON.parse(raw || "{}");
    } catch {
      sendRegisterError(req, res, 400, "invalid_client_metadata", "Invalid JSON body.");
      return;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendRegisterError(req, res, 400, "invalid_client_metadata", "Client metadata must be a JSON object.");
      return;
    }
    const rawUris = body.redirect_uris;
    if (!Array.isArray(rawUris) || rawUris.length === 0) {
      sendRegisterError(req, res, 400, "invalid_redirect_uri", "redirect_uris is required.");
      return;
    }
    if (rawUris.length > MAX_REDIRECT_URIS) {
      sendRegisterError(req, res, 400, "invalid_redirect_uri", `At most ${MAX_REDIRECT_URIS} redirect_uris are allowed.`);
      return;
    }
    if (rawUris.some((uri) => typeof uri !== "string" || !uri || uri.trim() !== uri)) {
      sendRegisterError(req, res, 400, "invalid_redirect_uri", "Each redirect_uri must be a non-empty trimmed string.");
      return;
    }
    const redirectUris = Array.from(new Set(rawUris));
    if (redirectUris.some((uri) => !isAllowedRedirectUri(uri))) {
      sendRegisterError(req, res, 400, "invalid_redirect_uri", "redirect_uris must use https:// or http://localhost|127.0.0.1 (no fragments or credentials).");
      return;
    }
    const requestedAuthMethod = body.token_endpoint_auth_method;
    if (requestedAuthMethod !== undefined && requestedAuthMethod !== "none") {
      sendRegisterError(req, res, 400, "invalid_client_metadata", "Only public clients (token_endpoint_auth_method=none) are supported.");
      return;
    }
    if (state.clients.length >= Math.max(1, maxClients)) {
      const victimIdx = state.clients.findIndex((c) => !clientHasActiveTokens(c.client_id, now));
      if (victimIdx === -1) {
        sendRegisterError(req, res, 429, "temporarily_unavailable", "Client registry is full and all clients hold active tokens.");
        return;
      }
      state.clients.splice(victimIdx, 1);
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
    state.clients.push(client);
    save();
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

  function parseAuthorizeFields(params) {
    const codeChallenge = String(params.get("code_challenge") || "");
    const codeChallengeMethod = String(params.get("code_challenge_method") || "S256");
    return {
      clientId: String(params.get("client_id") || ""),
      redirectUri: String(params.get("redirect_uri") || ""),
      responseType: String(params.get("response_type") || ""),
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
      const requestOrigin = originOf(`${String(req.headers["x-forwarded-proto"] || "http").split(",")[0].trim()}://${req.headers.host || ""}`);
      const fallbackExpected = requestOrigin ? `${requestOrigin}/mcp` : "";
      if (provided !== expected && provided !== fallbackExpected) {
        return { error: { status: 400, error: "invalid_target", description: "resource does not match this MCP server." } };
      }
    }
    return { client };
  }

  function sendAuthorizeError(req, res, status, error, description) {
    if (wantsJson(req)) {
      sendJson(req, res, status, { error, error_description: description });
      return;
    }
    const title = status === 429 ? "请求过于频繁" : "授权失败";
    sendHtml(req, res, status, renderErrorPage(title, description));
  }

  function requestOriginAllowed(req) {
    const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
    if (secFetchSite === "cross-site") return false;
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    const allowed = new Set();
    const issuerOrigin = originOf(getIssuer(req));
    if (issuerOrigin) allowed.add(issuerOrigin);
    const host = String(req.headers.host || "").trim();
    if (host) {
      const fwd = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
      let proto = fwd === "http" || fwd === "https" ? fwd : null;
      if (!proto && (req.headers["cf-ray"] || req.headers["cf-visitor"])) proto = "https";
      if (!proto) proto = "http";
      const reqOrigin = originOf(`${proto}://${host}`);
      if (reqOrigin) allowed.add(reqOrigin);
    }
    return allowed.has(String(origin));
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
    const fields = parseAuthorizeFields(params);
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
    } else if (req.headers.origin !== undefined || String(req.headers["sec-fetch-site"] || "").toLowerCase() === "cross-site") {
      sendAuthorizeError(req, res, 403, "access_denied", "Missing CSRF token.");
      return;
    }

    if (Date.now() < lockoutUntil) {
      sendAuthorizeError(req, res, 429, "temporarily_unavailable", "Too many failed authorization attempts, please try again later.");
      return;
    }

    const credential =
      params.get("password") ||
      params.get("token") ||
      params.get("pin") ||
      "";
    if (!verifyPassword(credential)) {
      const now = Date.now();
      authFailures.push(now);
      while (authFailures.length && authFailures[0] <= now - FAIL_WINDOW_MS) authFailures.shift();
      if (authFailures.length > FAIL_LIMIT) {
        authFailures.length = 0;
        lockoutUntil = now + FAIL_WINDOW_MS;
        sendAuthorizeError(req, res, 429, "temporarily_unavailable", "Too many failed authorization attempts, please try again later.");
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

    pruneCodes();
    const code = `astra_ac_${crypto.randomBytes(32).toString("base64url")}`;
    codes.set(code, {
      clientId: validated.client.client_id,
      redirectUri: fields.redirectUri,
      codeChallenge: fields.codeChallenge,
      codeChallengeMethod: fields.codeChallengeMethod,
      scope: SCOPE,
      resource: fields.resource,
      expiresAt: Date.now() + codeTtlMs,
      fp: currentFingerprint()
    });
    const issuer = stripTrailingSlash(getIssuer(req));
    const dest = new URL(fields.redirectUri);
    dest.searchParams.set("code", code);
    dest.searchParams.set("iss", issuer);
    if (fields.state) dest.searchParams.set("state", fields.state);
    onLog("OAuth 授权", validated.client.client_id);
    res.writeHead(302, {
      Location: dest.toString(),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer"
    });
    res.end();
  }

  async function handleToken(req, res) {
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
      const record = codes.get(code);
      if (!record) {
        sendJson(req, res, 400, { error: "invalid_grant", error_description: "Authorization code is invalid or expired." });
        return;
      }
      if (record.expiresAt <= Date.now() || record.fp !== currentFingerprint()) {
        codes.delete(code);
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
      codes.delete(code);
      onLog("OAuth 令牌签发", record.clientId);
      sendJson(req, res, 200, issueTokens(record.clientId, record.scope || SCOPE));
      return;
    }

    if (grantType === "refresh_token") {
      const clientId = String(params.get("client_id") || "");
      const refreshToken = String(params.get("refresh_token") || "");
      const hash = sha256hex(refreshToken);
      const entry = state.refreshTokens[hash];
      if (!entry || entry.exp <= Date.now() || entry.fp !== currentFingerprint()) {
        if (entry) delete state.refreshTokens[hash];
        sendJson(req, res, 400, { error: "invalid_grant", error_description: "Invalid or expired refresh_token." });
        return;
      }
      if (!clientId || entry.client_id !== clientId || !findClient(clientId)) {
        sendJson(req, res, 400, { error: "invalid_grant", error_description: "Client mismatch." });
        return;
      }
      delete state.refreshTokens[hash];
      onLog("OAuth 令牌刷新", clientId);
      sendJson(req, res, 200, issueTokens(clientId, entry.scope || SCOPE));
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
      if (!isRead) {
        sendJson(req, res, 405, { error: "invalid_request" }, { Allow: "GET, HEAD" });
        return true;
      }
      sendJson(req, res, 200, protectedResourceMetadata(req));
      return true;
    }

    if (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/openid-configuration") {
      if (!isRead) {
        sendJson(req, res, 405, { error: "invalid_request" }, { Allow: "GET, HEAD" });
        return true;
      }
      sendJson(req, res, 200, oauthMetadata(req));
      return true;
    }

    if (p === "/oauth/register") {
      if (method !== "POST") {
        sendJson(req, res, 405, { error: "invalid_request" }, { Allow: "POST" });
        return true;
      }
      await handleRegister(req, res);
      return true;
    }

    if (p === "/oauth/authorize") {
      if (method === "GET" || method === "HEAD") {
        await handleAuthorizeGet(req, res, url);
        return true;
      }
      if (method === "POST") {
        await handleAuthorizePost(req, res);
        return true;
      }
      sendJson(req, res, 405, { error: "invalid_request" }, { Allow: "GET, POST" });
      return true;
    }

    if (p === "/oauth/token") {
      if (method !== "POST") {
        sendJson(req, res, 405, { error: "invalid_request" }, { Allow: "POST" });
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
    oauthMetadata
  };
}
