import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createOAuthServer, extractCredentialFromInput } from "../src/oauth.mjs";
import { createBridgeServer } from "../src/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeTempBridgeRoot(tmpBase, name) {
  const dir = path.join(tmpBase, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(path.join(REPO_ROOT, "src"), path.join(dir, "src"), "junction");
  fs.writeFileSync(path.join(dir, "projects.json"), "{}", "utf8");
  return dir;
}

function listenOn(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

function pkcePair() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
  return { verifier, challenge };
}

async function registerClient(base, body, extraHeaders = {}) {
  const res = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...extraHeaders },
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}

function authorizeQuery(params) {
  return new URLSearchParams(params).toString();
}

async function getAuthorize(base, params, extraHeaders = {}) {
  const res = await fetch(`${base}/oauth/authorize?${authorizeQuery(params)}`, {
    headers: extraHeaders,
    redirect: "manual"
  });
  const text = await res.text();
  const csrfMatch = /name="csrf" value="([^"]+)"/.exec(text);
  return { status: res.status, headers: res.headers, text, csrf: csrfMatch ? csrfMatch[1] : "" };
}

async function postAuthorize(base, fields, extraHeaders = {}) {
  const res = await fetch(`${base}/oauth/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...extraHeaders },
    body: new URLSearchParams(fields),
    redirect: "manual"
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, location: res.headers.get("location") };
}

async function postToken(base, fields, extraHeaders = {}) {
  const res = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...extraHeaders },
    body: new URLSearchParams(fields)
  });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}

async function mcpPost(base, token, reqPath = "/mcp") {
  const res = await fetch(`${base}${reqPath}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
  });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}

async function issueAuthCode(base, { clientId, redirectUri, clientToken, state = "state-xyz" }) {
  const { verifier, challenge } = pkcePair();
  const authParams = {
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state
  };
  const getAuth = await getAuthorize(base, authParams);
  assert.equal(getAuth.status, 200);
  assert.ok(getAuth.csrf);
  const okAuth = await postAuthorize(base, { ...authParams, csrf: getAuth.csrf, password: clientToken });
  assert.equal(okAuth.status, 302);
  const location = new URL(okAuth.location);
  const code = location.searchParams.get("code");
  assert.ok(code);
  return { code, verifier, challenge, location };
}

test("extractCredentialFromInput extracts secret from raw token, query params, hash fragment, and /mcp/<secret> URLs", () => {
  assert.equal(extractCredentialFromInput("  plain-token  "), "plain-token");
  assert.equal(extractCredentialFromInput("https://astra.example.com/mcp?secret-key=tok-q1"), "tok-q1");
  assert.equal(extractCredentialFromInput("https://astra.example.com/mcp?token=tok-q2"), "tok-q2");
  assert.equal(extractCredentialFromInput("https://astra.example.com/ui#k=tok-hash"), "tok-hash");
  assert.equal(extractCredentialFromInput("https://astra.example.com/mcp/tok-path-123"), "tok-path-123");
  assert.equal(extractCredentialFromInput(""), "");
});

test("OAuth metadata + 401 challenge + CORS *: /mcp and all 4 well-known endpoints consistent", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-oauth-meta-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  const secret = "a".repeat(64);
  fs.writeFileSync(path.join(bridgeState, "mcp-path.txt"), secret, "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "oauth-meta",
    authMode: "bearer",
    authToken: "client-tok",
    mcpPathToken: secret,
    publicUrl: "https://astra.example.com"
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const expectedChallenge = `Bearer resource_metadata="https://astra.example.com/.well-known/oauth-protected-resource/mcp"`;
    for (const reqPath of ["/mcp", "/mcp/"]) {
      const unauth = await fetch(`${base}${reqPath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })
      });
      assert.equal(unauth.status, 401, reqPath);
      assert.equal(unauth.headers.get("www-authenticate"), expectedChallenge, reqPath);
      assert.equal(unauth.headers.get("access-control-allow-origin"), "*", reqPath);
      await unauth.text();
    }

    const headUnauth = await fetch(`${base}/mcp`, { method: "HEAD" });
    assert.equal(headUnauth.status, 401);
    assert.equal(headUnauth.headers.get("www-authenticate"), expectedChallenge);

    for (const optPath of [
      "/mcp",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-authorization-server",
      "/oauth/register",
      "/oauth/authorize",
      "/oauth/token"
    ]) {
      const opt = await fetch(`${base}${optPath}`, { method: "OPTIONS", headers: { Origin: "https://gemini.google.com" } });
      assert.equal(opt.status, 204, optPath);
      assert.equal(opt.headers.get("access-control-allow-origin"), "*", optPath);
    }

    const pr1 = await fetch(`${base}/.well-known/oauth-protected-resource`);
    const pr2 = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(pr1.status, 200);
    assert.equal(pr2.status, 200);
    assert.equal(pr1.headers.get("access-control-allow-origin"), "*");
    assert.match(pr1.headers.get("content-type") || "", /application\/json/);
    const pr1Json = await pr1.json();
    const pr2Json = await pr2.json();
    assert.deepEqual(pr1Json, pr2Json);
    assert.deepEqual(pr1Json, {
      resource: "https://astra.example.com/mcp",
      authorization_servers: ["https://astra.example.com"],
      scopes_supported: ["mcp"],
      bearer_methods_supported: ["header"]
    });

    const as1 = await fetch(`${base}/.well-known/oauth-authorization-server`);
    const as2 = await fetch(`${base}/.well-known/openid-configuration`);
    assert.equal(as1.status, 200);
    assert.equal(as2.status, 200);
    assert.equal(as1.headers.get("access-control-allow-origin"), "*");
    const as1Json = await as1.json();
    const as2Json = await as2.json();
    assert.deepEqual(as1Json, as2Json);
    assert.equal(as1Json.issuer, "https://astra.example.com");
    assert.equal(as1Json.authorization_endpoint, "https://astra.example.com/oauth/authorize");
    assert.equal(as1Json.token_endpoint, "https://astra.example.com/oauth/token");
    assert.equal(as1Json.registration_endpoint, "https://astra.example.com/oauth/register");
    assert.deepEqual(as1Json.response_types_supported, ["code"]);
    assert.deepEqual(as1Json.grant_types_supported, ["authorization_code", "refresh_token"]);
    assert.deepEqual(as1Json.code_challenge_methods_supported, ["S256"]);
    assert.deepEqual(as1Json.token_endpoint_auth_methods_supported, ["none"]);
    assert.deepEqual(as1Json.scopes_supported, ["mcp"]);

    // Existing auth paths stay intact: client Bearer token, capability URL, query secret.
    assert.equal((await mcpPost(base, "client-tok")).status, 200);
    assert.equal((await mcpPost(base, "client-tok", "/mcp/")).status, 200);
    assert.equal((await mcpPost(base, null, `/mcp/${encodeURIComponent(secret)}`)).status, 200);
    assert.equal((await mcpPost(base, null, `/mcp?secret-key=${encodeURIComponent(secret)}`)).status, 200);

    // LocalMCP-aligned /mcp does not 403 cross-origin requests; auth gates access and CORS returns *.
    const crossOriginAuth = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer client-tok",
        Origin: "https://external-client.example"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
    });
    assert.equal(crossOriginAuth.status, 200);
    assert.equal(crossOriginAuth.headers.get("access-control-allow-origin"), "*");
    await crossOriginAuth.json();
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("OAuth origin fallback derives issuer from request Host when publicUrl is not configured", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-oauth-origin-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "oauth-origin",
    authMode: "bearer",
    authToken: "origin-tok"
  });
  await listenOn(server);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const unauth = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
    });
    assert.equal(unauth.status, 401);
    assert.equal(
      unauth.headers.get("www-authenticate"),
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`
    );
    await unauth.text();

    const pr = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`).then((r) => r.json());
    assert.equal(pr.resource, `${base}/mcp`);
    assert.deepEqual(pr.authorization_servers, [base]);
    const as = await fetch(`${base}/.well-known/oauth-authorization-server`).then((r) => r.json());
    assert.equal(as.issuer, base);
    assert.equal(as.token_endpoint, `${base}/oauth/token`);
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("OAuth full flow: DCR -> authorize (password + approve/pin + URL credential) -> stateless HMAC tokens -> refresh replay revocation -> secret rotation", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-oauth-flow-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  const secret = "b".repeat(64);
  fs.writeFileSync(path.join(bridgeState, "mcp-path.txt"), secret, "utf8");
  const clientToken = "oauth-client-tok";
  fs.writeFileSync(path.join(bridgeState, "token.txt"), clientToken, "utf8");
  const redirectUri = "https://oauth-redirect.googleusercontent.com/r/astra-test";

  let server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "oauth-flow",
    authMode: "bearer",
    authToken: clientToken,
    mcpPathToken: secret
  });
  await listenOn(server);
  let base = `http://127.0.0.1:${server.address().port}`;

  try {
    // DCR validation
    for (const badBody of [
      {},
      { redirect_uris: [] },
      { redirect_uris: ["http://evil.example.com/cb"] },
      { redirect_uris: ["javascript:alert(1)"] },
      { redirect_uris: ["https://client.example.com/cb#frag"] },
      { redirect_uris: ["https://user:pass@client.example.com/cb"] },
      { redirect_uris: ["https://client.example.com/cb"], token_endpoint_auth_method: "client_secret_basic" }
    ]) {
      const bad = await registerClient(base, badBody);
      assert.equal(bad.status, 400, JSON.stringify(badBody));
    }

    const reg = await registerClient(base, {
      client_name: "Gemini Test",
      redirect_uris: [redirectUri, "http://localhost:8765/cb", redirectUri],
      token_endpoint_auth_method: "none"
    });
    assert.equal(reg.status, 201);
    const clientId = reg.body.client_id;
    assert.match(clientId, /^astra_[A-Za-z0-9_-]+$/);
    assert.deepEqual(reg.body.redirect_uris, [redirectUri, "http://localhost:8765/cb"]);
    assert.equal(reg.body.token_endpoint_auth_method, "none");
    assert.deepEqual(reg.body.grant_types, ["authorization_code", "refresh_token"]);

    const { verifier: pinVerifier, challenge: pinChallenge } = pkcePair();
    const authParams = {
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: pinChallenge,
      code_challenge_method: "S256",
      state: "state-xyz"
    };

    // GET authorize renders form only (never issues a code)
    const getAuth = await getAuthorize(base, authParams);
    assert.equal(getAuth.status, 200);
    assert.equal(getAuth.headers.get("location"), null);
    assert.match(getAuth.text, /name="password"/);
    assert.match(getAuth.text, /name="approve"/);
    assert.ok(getAuth.csrf);

    // approve=1 + valid CSRF + pin pasted as full URL extracts credential and issues astra_ac_ code
    const pinParams = {
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: pinChallenge,
      code_challenge_method: "S256",
      state: "pin-state"
    };
    const pinPage = await getAuthorize(base, pinParams);
    assert.equal(pinPage.status, 200);
    assert.ok(pinPage.csrf);
    const pinAuth = await postAuthorize(base, {
      ...pinParams,
      csrf: pinPage.csrf,
      approve: "1",
      pin: `https://astra.example.com/mcp?secret-key=${clientToken}`
    });
    assert.equal(pinAuth.status, 302);
    const pinLoc = new URL(pinAuth.location);
    const pinCode = pinLoc.searchParams.get("code");
    assert.match(pinCode || "", /^astra_ac_/);
    assert.equal(pinLoc.searchParams.get("state"), "pin-state");
    const pinTokenRes = await postToken(base, {
      grant_type: "authorization_code",
      code: pinCode,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: pinVerifier
    });
    assert.equal(pinTokenRes.status, 200);
    assert.match(pinTokenRes.body.access_token, /^astra_at_/);
    assert.match(pinTokenRes.body.refresh_token, /^astra_rt_/);

    // Invalid authorize requests never redirect and never issue codes.
    for (const badParams of [
      { ...authParams, client_id: "astra_unknown" },
      { ...authParams, redirect_uri: "https://oauth-redirect.googleusercontent.com/r/evil" },
      { ...authParams, code_challenge: "too-short" },
      { ...authParams, code_challenge_method: "plain" },
      { ...authParams, response_type: "token" },
      { ...authParams, resource: "https://other.example.com/mcp" }
    ]) {
      const badGet = await getAuthorize(base, badParams, { Accept: "application/json" });
      assert.equal(badGet.status, 400, JSON.stringify(badParams));
      assert.equal(badGet.headers.get("location"), null);
      if (badParams.resource) {
        assert.equal(JSON.parse(badGet.text).error, "invalid_target");
      }
    }

    // POST authorize without credential must not sign a code.
    const noCred = await postAuthorize(base, { ...authParams, csrf: getAuth.csrf });
    assert.equal(noCred.status, 401);
    assert.equal(noCred.location, null);

    const wrongCred = await postAuthorize(base, { ...authParams, csrf: getAuth.csrf, password: "wrong-token" });
    assert.equal(wrongCred.status, 401);
    assert.equal(wrongCred.location, null);

    // Single-use burn on failed authorization_code redemption attempts:
    for (const mutate of [
      (f) => ({ ...f, code_verifier: pkcePair().verifier }),
      (f) => ({ ...f, code_verifier: "short" }),
      (f) => ({ ...f, redirect_uri: "https://oauth-redirect.googleusercontent.com/r/other" }),
      (f) => ({ ...f, client_id: "astra_other" })
    ]) {
      const minted = await issueAuthCode(base, { clientId, redirectUri, clientToken });
      const validFields = {
        grant_type: "authorization_code",
        code: minted.code,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: minted.verifier
      };
      const badAttempt = await postToken(base, mutate(validFields));
      assert.equal(badAttempt.status, 400);
      assert.equal(badAttempt.body.error, "invalid_grant");
      const retryAfterBurn = await postToken(base, validFields);
      assert.equal(retryAfterBurn.status, 400);
      assert.equal(retryAfterBurn.body.error, "invalid_grant");
    }

    const mintedMain = await issueAuthCode(base, { clientId, redirectUri, clientToken });
    assert.equal(mintedMain.location.searchParams.get("state"), "state-xyz");
    assert.equal(mintedMain.location.searchParams.get("iss"), base);
    const tokenFields = {
      grant_type: "authorization_code",
      code: mintedMain.code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: mintedMain.verifier
    };
    const tokenRes = await postToken(base, tokenFields);
    assert.equal(tokenRes.status, 200);
    assert.equal(tokenRes.body.token_type, "Bearer");
    assert.equal(tokenRes.body.scope, "mcp");
    assert.ok(tokenRes.body.expires_in > 0);
    let accessToken = tokenRes.body.access_token;
    let refreshToken = tokenRes.body.refresh_token;
    assert.match(accessToken, /^astra_at_/);
    assert.match(refreshToken, /^astra_rt_/);

    // Successful code replay rejected.
    const replay = await postToken(base, tokenFields);
    assert.equal(replay.status, 400);
    assert.equal(replay.body.error, "invalid_grant");

    // OAuth Bearer token grants /mcp (and /mcp/) access and lists strictly 2 tools.
    const mcpOk = await mcpPost(base, accessToken);
    assert.equal(mcpOk.status, 200);
    assert.deepEqual(
      mcpOk.body.result.tools.map((tool) => tool.name),
      ["list_projects", "run_code"]
    );
    assert.equal((await mcpPost(base, accessToken, "/mcp/")).status, 200);

    // Existing Bearer client token and capability URL still work.
    assert.equal((await mcpPost(base, clientToken)).status, 200);
    assert.equal((await mcpPost(base, null, `/mcp/${encodeURIComponent(secret)}`)).status, 200);
    assert.equal((await mcpPost(base, "not-a-token")).status, 401);

    // Repeated refresh rotations keep persisted family entries bounded (1 per active family).
    const statePath = path.join(bridgeState, "oauth-state.json");
    const firstRefreshToken = refreshToken;
    for (let i = 0; i < 4; i++) {
      const refreshed = await postToken(base, {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: refreshToken
      });
      assert.equal(refreshed.status, 200);
      assert.notEqual(refreshed.body.refresh_token, refreshToken);
      assert.notEqual(refreshed.body.access_token, accessToken);
      accessToken = refreshed.body.access_token;
      refreshToken = refreshed.body.refresh_token;
    }
    assert.equal((await mcpPost(base, accessToken)).status, 200);

    // State file exists, enforces owner-only 0600 on POSIX, and stores hashes only.
    assert.equal(fs.existsSync(statePath), true);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(statePath).mode & 0o777, 0o600);
    }
    const stateRaw = fs.readFileSync(statePath, "utf8");
    const parsedState = JSON.parse(stateRaw);
    // 2 families exist (pin flow + main flow), each bounded to 1 active access/refresh hash.
    assert.equal(Object.keys(parsedState.accessTokens).length, 2);
    assert.equal(Object.keys(parsedState.refreshTokens).length, 2);
    assert.equal(stateRaw.includes(accessToken), false);
    assert.equal(stateRaw.includes(refreshToken), false);
    assert.equal(stateRaw.includes(mintedMain.code), false);
    assert.equal(stateRaw.includes(clientToken), false);

    // Persistence across restart: stateless & persisted tokens survive with the same client token.
    server.close();
    server = createBridgeServer({
      bridgeRoot: bridgeState,
      nodeId: "oauth-flow",
      authMode: "bearer",
      authToken: clientToken,
      mcpPathToken: secret
    });
    await listenOn(server);
    base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await mcpPost(base, accessToken)).status, 200);
    const refreshedAfterRestart = await postToken(base, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken
    });
    assert.equal(refreshedAfterRestart.status, 200);
    accessToken = refreshedAfterRestart.body.access_token;
    refreshToken = refreshedAfterRestart.body.refresh_token;

    // Refresh token replay cascade revocation: replaying an already-rotated refresh_token revokes the whole family.
    const replayRefresh = await postToken(base, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: firstRefreshToken
    });
    assert.equal(replayRefresh.status, 400);
    assert.equal(replayRefresh.body.error, "invalid_grant");
    assert.equal((await mcpPost(base, accessToken)).status, 401);
    const latestRefreshAfterReplay = await postToken(base, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken
    });
    assert.equal(latestRefreshAfterReplay.status, 400);
    assert.equal(latestRefreshAfterReplay.body.error, "invalid_grant");

    // Mint a fresh family and verify rotating the client token invalidates both access_token and refresh_token.
    const freshMint = await issueAuthCode(base, { clientId, redirectUri, clientToken });
    const freshTokens = await postToken(base, {
      grant_type: "authorization_code",
      code: freshMint.code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: freshMint.verifier
    });
    assert.equal(freshTokens.status, 200);
    assert.equal((await mcpPost(base, freshTokens.body.access_token)).status, 200);

    const rotated = await fetch(`${base}/api/secrets/rotate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Astra-Admin": clientToken },
      body: JSON.stringify({ kind: "client" })
    }).then((r) => r.json());
    assert.equal(rotated.ok, true);
    assert.equal((await mcpPost(base, freshTokens.body.access_token)).status, 401);
    const refreshAfterClientRotate = await postToken(base, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: freshTokens.body.refresh_token
    });
    assert.equal(refreshAfterClientRotate.status, 400);
    assert.equal(refreshAfterClientRotate.body.error, "invalid_grant");
    assert.equal((await mcpPost(base, clientToken)).status, 401);
    assert.equal((await mcpPost(base, rotated.value)).status, 200);
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("OAuth MCP session registry tracks, renews, invalidates on fingerprint change, and clears sessions", () => {
  let fp = "fp-1";
  const auth = createOAuthServer({
    getIssuer: () => "https://astra.example.com",
    verifyPassword: () => true,
    getAuthFingerprint: () => fp
  });
  const sid = auth.registerMcpSession({ name: "gemini", version: "1.0" });
  assert.match(sid, /^astra_sid_/);
  const found = auth.lookupMcpSession(sid);
  assert.equal(found?.clientName, "gemini");
  assert.equal(found?.sessionId, sid);

  // Re-registering with the same header reuses the active session ID.
  const reused = auth.registerMcpSession({ name: "gemini", version: "1.1" }, { req: { headers: { "mcp-session-id": sid } } });
  assert.equal(reused, sid);
  assert.equal(auth.lookupMcpSession(sid)?.clientVersion, "1.1");

  // Fingerprint rotation invalidates existing sessions immediately.
  fp = "fp-2";
  assert.equal(auth.lookupMcpSession(sid), null);

  const sid2 = auth.registerMcpSession({ name: "claude", version: "2.0" });
  assert.ok(auth.lookupMcpSession(sid2));
  assert.equal(auth.deleteMcpSession(sid2), true);
  assert.equal(auth.lookupMcpSession(sid2), null);
  assert.equal(auth.deleteMcpSession(sid2), false);

  const sid3 = auth.registerMcpSession({ name: "cursor", version: "3.0" });
  assert.ok(auth.lookupMcpSession(sid3));
  auth.clearMcpSessions();
  assert.equal(auth.lookupMcpSession(sid3), null);
});

test("OAuth security: XSS, CSRF/approve gating, explicit publicUrl issuer pinning, Allow header, per-IP lockout/DCR/token rate limits, and persistence failure logging", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-oauth-sec-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  const clientToken = "sec-client-tok";
  const redirectUri = "https://client.example.com/cb";

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "oauth-sec",
    authMode: "bearer",
    authToken: clientToken,
    oauthRegisterLimit: 20,
    oauthFailLimit: 3,
    oauthTokenLimit: 4
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 405 on /oauth/authorize advertises GET, HEAD, POST, OPTIONS.
    const method405 = await fetch(`${base}/oauth/authorize`, { method: "PUT" });
    assert.equal(method405.status, 405);
    assert.equal(method405.headers.get("allow"), "GET, HEAD, POST, OPTIONS");
    await method405.text();

    const xssName = `<script>alert("x")</script>`;
    const reg = await registerClient(base, { client_name: xssName, redirect_uris: [redirectUri] });
    assert.equal(reg.status, 201);
    const clientId = reg.body.client_id;
    const { verifier, challenge } = pkcePair();
    const xssState = `<img src=x onerror=alert(1)>`;
    const authParams = {
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: xssState
    };

    const page = await getAuthorize(base, authParams);
    assert.equal(page.status, 200);
    assert.equal(page.text.includes("<script>alert"), false);
    assert.equal(page.text.includes("<img src=x"), false);
    assert.ok(page.text.includes("&lt;script&gt;"));
    assert.ok(page.text.includes("&lt;img src=x"));
    assert.equal(page.headers.get("x-frame-options"), "DENY");
    assert.match(page.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);

    const headPage = await fetch(`${base}/oauth/authorize?${authorizeQuery(authParams)}`, { method: "HEAD" });
    assert.equal(headPage.status, 200);
    assert.equal((await headPage.text()).length, 0);

    // Cross-site browser POST is blocked even with correct credentials and csrf.
    const evilOrigin = await postAuthorize(
      base,
      { ...authParams, csrf: page.csrf, password: clientToken },
      { Origin: "https://evil.example.com" }
    );
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.location, null);

    const crossSite = await postAuthorize(
      base,
      { ...authParams, csrf: page.csrf, password: clientToken },
      { "Sec-Fetch-Site": "cross-site" }
    );
    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.location, null);

    // Same-origin browser POST with forged csrf token is rejected.
    const badCsrf = await postAuthorize(
      base,
      { ...authParams, csrf: "forged", password: clientToken },
      { Origin: base }
    );
    assert.equal(badCsrf.status, 403);
    assert.equal(badCsrf.location, null);

    // Missing CSRF is rejected unconditionally, even when approve=1 is supplied.
    const noCsrfWithOrigin = await postAuthorize(base, { ...authParams, password: clientToken }, { Origin: base });
    assert.equal(noCsrfWithOrigin.status, 403);
    assert.equal(noCsrfWithOrigin.location, null);

    const noCsrfWithApprove = await postAuthorize(base, { ...authParams, approve: "1", pin: clientToken }, { Origin: base });
    assert.equal(noCsrfWithApprove.status, 403);
    assert.equal(noCsrfWithApprove.location, null);

    const noCsrfHeaderless = await postAuthorize(base, { ...authParams, password: clientToken });
    assert.equal(noCsrfHeaderless.status, 403);
    assert.equal(noCsrfHeaderless.location, null);

    // Invalid redirect_uri is rejected before any redirect.
    const badRedirect = await getAuthorize(base, { ...authParams, redirect_uri: "https://evil.example.com/cb" });
    assert.equal(badRedirect.status, 400);
    assert.equal(badRedirect.headers.get("location"), null);

    // Per-IP password failure lockout: triggers on failLimit (3rd) failure for IP A without locking out IP B.
    const attackerHeaders = { "X-Forwarded-For": "198.51.100.50", Accept: "application/json" };
    const legitHeaders = { "X-Forwarded-For": "203.0.113.77", Accept: "application/json" };
    assert.equal((await postAuthorize(base, { ...authParams, csrf: page.csrf, password: "bad-1" }, attackerHeaders)).status, 401);
    assert.equal((await postAuthorize(base, { ...authParams, csrf: page.csrf, password: "bad-2" }, attackerHeaders)).status, 401);
    const thirdFail = await postAuthorize(base, { ...authParams, csrf: page.csrf, password: "bad-3" }, attackerHeaders);
    assert.equal(thirdFail.status, 429);
    assert.equal(JSON.parse(thirdFail.text).error, "temporarily_unavailable");
    assert.equal((await postAuthorize(base, { ...authParams, csrf: page.csrf, password: clientToken }, attackerHeaders)).status, 429);
    assert.equal((await postAuthorize(base, { ...authParams, csrf: page.csrf, password: "bad-a" }, legitHeaders)).status, 401);
    assert.equal((await postAuthorize(base, { ...authParams, csrf: page.csrf, password: "bad-b" }, legitHeaders)).status, 401);
    assert.equal((await postAuthorize(base, { ...authParams, csrf: page.csrf, password: clientToken }, legitHeaders)).status, 302);
    assert.equal((await postAuthorize(base, { ...authParams, csrf: page.csrf, password: "bad-c" }, legitHeaders)).status, 401);

    // /oauth/token per-IP rate limit returns 429 without affecting other IPs.
    const tokenFloodIp = { "X-Forwarded-For": "198.51.100.99" };
    for (let i = 0; i < 4; i++) {
      const r = await postToken(base, { grant_type: "refresh_token", client_id: clientId, refresh_token: "nope" }, tokenFloodIp);
      assert.equal(r.status, 400);
    }
    const throttledToken = await postToken(
      base,
      { grant_type: "refresh_token", client_id: clientId, refresh_token: "nope" },
      tokenFloodIp
    );
    assert.equal(throttledToken.status, 429);
    assert.equal(throttledToken.body.error, "temporarily_unavailable");
    const otherIpToken = await postToken(
      base,
      { grant_type: "refresh_token", client_id: clientId, refresh_token: "nope" },
      { "X-Forwarded-For": "203.0.113.88" }
    );
    assert.equal(otherIpToken.status, 400);

    // Explicit publicUrl pins resource & Origin against spoofed X-Forwarded-Proto / Host headers.
    const pinned = createBridgeServer({
      bridgeRoot: bridgeState,
      nodeId: "oauth-pinned",
      authMode: "bearer",
      authToken: clientToken,
      publicUrl: "https://astra.example.com"
    });
    await listenOn(pinned);
    const pinnedBase = `http://127.0.0.1:${pinned.address().port}`;
    try {
      const spoofedResource = await getAuthorize(
        pinnedBase,
        { ...authParams, resource: "https://spoofed.example.com/mcp" },
        { "X-Forwarded-Proto": "https", Host: "spoofed.example.com", Accept: "application/json" }
      );
      assert.equal(spoofedResource.status, 400);
      assert.equal(JSON.parse(spoofedResource.text).error, "invalid_target");

      const validResource = await getAuthorize(pinnedBase, { ...authParams, resource: "https://astra.example.com/mcp" });
      assert.equal(validResource.status, 200);

      const spoofedOriginPost = await postAuthorize(
        pinnedBase,
        { ...authParams, resource: "https://astra.example.com/mcp", csrf: validResource.csrf, password: clientToken },
        {
          "X-Forwarded-For": "198.51.100.12",
          "X-Forwarded-Proto": "https",
          Host: "spoofed.example.com",
          Origin: "https://spoofed.example.com"
        }
      );
      assert.equal(spoofedOriginPost.status, 403);
    } finally {
      pinned.close();
    }

    // Expired authorization code is rejected.
    const shortLived = createBridgeServer({
      bridgeRoot: bridgeState,
      nodeId: "oauth-sec",
      authMode: "bearer",
      authToken: clientToken,
      oauthCodeTtlMs: 10
    });
    await listenOn(shortLived);
    const shortBase = `http://127.0.0.1:${shortLived.address().port}`;
    try {
      const page2 = await getAuthorize(shortBase, authParams);
      assert.equal(page2.status, 200);
      const auth2 = await postAuthorize(shortBase, {
        ...authParams,
        csrf: page2.csrf,
        password: clientToken
      });
      assert.equal(auth2.status, 302);
      const code = new URL(auth2.location).searchParams.get("code");
      await new Promise((r) => setTimeout(r, 30));
      const expired = await postToken(shortBase, {
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier
      });
      assert.equal(expired.status, 400);
      assert.equal(expired.body.error, "invalid_grant");
    } finally {
      shortLived.close();
    }

    // Per-IP registration rate limit
    const limited = createBridgeServer({
      bridgeRoot: bridgeState,
      nodeId: "oauth-sec",
      authMode: "bearer",
      authToken: clientToken,
      oauthRegisterLimit: 2
    });
    await listenOn(limited);
    const limitedBase = `http://127.0.0.1:${limited.address().port}`;
    try {
      const ipA = { "X-Forwarded-For": "198.51.100.1" };
      const ipB = { "X-Forwarded-For": "203.0.113.2" };
      assert.equal((await registerClient(limitedBase, "{bad-json", ipA)).status, 400);
      assert.equal((await registerClient(limitedBase, { redirect_uris: ["http://evil.example.com/cb"] }, ipA)).status, 400);
      const r1 = await registerClient(limitedBase, { redirect_uris: ["https://a.example.com/cb"] }, ipA);
      const r2 = await registerClient(limitedBase, { redirect_uris: ["https://b.example.com/cb"] }, ipA);
      const r3 = await registerClient(limitedBase, { redirect_uris: ["https://c.example.com/cb"] }, ipA);
      const rOtherIp = await registerClient(limitedBase, { redirect_uris: ["https://d.example.com/cb"] }, ipB);
      assert.equal(r1.status, 201);
      assert.equal(r2.status, 201);
      assert.equal(r3.status, 429);
      assert.equal(r3.body.error, "temporarily_unavailable");
      assert.equal(rOtherIp.status, 201);
    } finally {
      limited.close();
    }

    // Persistence error handling
    const logged = [];
    const dirAsFile = path.join(tmpBase, "unwritable-dir");
    fs.mkdirSync(dirAsFile);
    const memOAuth = createOAuthServer({
      getIssuer: () => "https://astra.example.com",
      statePath: dirAsFile,
      verifyPassword: () => true,
      onLog: (event, detail) => logged.push({ event, detail })
    });
    const fakeReq = Object.assign(
      (async function* () {
        yield Buffer.from(JSON.stringify({ redirect_uris: ["https://a.example.com/cb"] }));
      })(),
      { method: "POST", headers: { "content-type": "application/json" }, socket: { remoteAddress: "127.0.0.1" } }
    );
    let capturedStatus = 0;
    let capturedBody = "";
    const fakeRes = {
      writeHead(s) {
        capturedStatus = s;
      },
      end(chunk) {
        if (chunk) capturedBody += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      }
    };
    await memOAuth.handleRequest(fakeReq, fakeRes, new URL("https://astra.example.com/oauth/register"));
    assert.equal(capturedStatus, 500);
    const capturedJson = JSON.parse(capturedBody);
    assert.equal(capturedJson.error, "server_error");
    assert.equal(capturedJson.client_id, undefined);
    assert.equal(logged.some((e) => e.event === "OAuth 状态持久化失败" && /^unwritable-dir \([A-Z0-9_]+\)$/.test(e.detail)), true);
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("AUTH_MODE=none blocks cross-origin browser requests with 403, echoes loopback Origin, and keeps OAuth authorize closed", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-oauth-none-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "oauth-none",
    authMode: "none"
  });
  await listenOn(server);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const pingPayload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });

  try {
    // Non-browser POST without Origin succeeds and never advertises wildcard CORS *
    const mcp = await mcpPost(base, null);
    assert.equal(mcp.status, 200);
    assert.equal(mcp.body.result.tools.length, 2);
    assert.equal(mcp.headers.get("access-control-allow-origin"), null);

    // Cross-origin OPTIONS & POST and Sec-Fetch-Site: cross-site are rejected with 403 without CORS *
    const evilOpt = await fetch(`${base}/mcp`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" }
    });
    assert.equal(evilOpt.status, 403);
    assert.equal(evilOpt.headers.get("access-control-allow-origin"), null);
    await evilOpt.text();

    const evilPost = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: pingPayload
    });
    assert.equal(evilPost.status, 403);
    assert.equal(evilPost.headers.get("access-control-allow-origin"), null);
    assert.match((await evilPost.json()).error, /AUTH_MODE=none/);

    const crossSitePost = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
      body: pingPayload
    });
    assert.equal(crossSitePost.status, 403);
    assert.equal(crossSitePost.headers.get("access-control-allow-origin"), null);
    await crossSitePost.text();

    // Same-origin loopback Origin succeeds and echoes exact Origin (never *)
    const loopbackOrigin = `http://127.0.0.1:${port}`;
    const localOpt = await fetch(`${base}/mcp`, {
      method: "OPTIONS",
      headers: { Origin: loopbackOrigin }
    });
    assert.equal(localOpt.status, 204);
    assert.equal(localOpt.headers.get("access-control-allow-origin"), loopbackOrigin);

    const localPost = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: loopbackOrigin },
      body: pingPayload
    });
    assert.equal(localPost.status, 200);
    assert.equal(localPost.headers.get("access-control-allow-origin"), loopbackOrigin);
    await localPost.json();

    // Different loopback port or https loopback (not matching Host or publicUrl) is rejected with 403
    const otherPortPost = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:5173" },
      body: pingPayload
    });
    assert.equal(otherPortPost.status, 403);
    assert.equal(otherPortPost.headers.get("access-control-allow-origin"), null);
    await otherPortPost.text();

    const httpsLoopbackPost = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: `https://127.0.0.1:${port}` },
      body: pingPayload
    });
    assert.equal(httpsLoopbackPost.status, 403);
    assert.equal(httpsLoopbackPost.headers.get("access-control-allow-origin"), null);
    await httpsLoopbackPost.text();

    // Forwarded loopback port (e.g. docker -p 8080:3939, where browser sends Host: localhost:8080) is accepted
    const forwardedOrigin = "http://localhost:8080";
    const fwdPost = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          headers: {
            Host: "localhost:8080",
            "Content-Type": "application/json",
            Origin: forwardedOrigin,
            "Content-Length": Buffer.byteLength(pingPayload)
          }
        },
        (res) => {
          let raw = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (raw += chunk));
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: raw }));
        }
      );
      req.on("error", reject);
      req.end(pingPayload);
    });
    assert.equal(fwdPost.status, 200);
    assert.equal(fwdPost.headers["access-control-allow-origin"], forwardedOrigin);

    const reg = await registerClient(base, { redirect_uris: ["https://client.example.com/cb"] });
    assert.equal(reg.status, 201);
    const { challenge } = pkcePair();
    const authParams = {
      client_id: reg.body.client_id,
      redirect_uri: "https://client.example.com/cb",
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s"
    };
    const page = await getAuthorize(base, authParams);
    assert.equal(page.status, 200);
    const denied = await postAuthorize(base, { ...authParams, csrf: page.csrf, password: "anything" });
    assert.equal(denied.status, 401);
    assert.equal(denied.location, null);
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("OAuth restart invariants: auth codes cannot replay across restart, access tokens survive, and pruned old refresh tokens never resurrect", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-oauth-restart-inv-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  const clientToken = "restart-inv-tok";
  const redirectUri = "https://client.example.com/cb";
  const statePath = path.join(bridgeState, "oauth-state.json");

  let server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "oauth-inv",
    authMode: "bearer",
    authToken: clientToken
  });
  await listenOn(server);
  let base = `http://127.0.0.1:${server.address().port}`;

  try {
    const reg = await registerClient(base, { client_name: "RestartTest", redirect_uris: [redirectUri] });
    assert.equal(reg.status, 201);
    const clientId = reg.body.client_id;

    // 1. Mint one authorization code to hold across restart, and one redeemed session to verify tokens across restart.
    const unredeemed = await issueAuthCode(base, { clientId, redirectUri, clientToken, state: "pre-restart" });
    const redeemed = await issueAuthCode(base, { clientId, redirectUri, clientToken, state: "active-session" });
    const tok1 = await postToken(base, {
      grant_type: "authorization_code",
      code: redeemed.code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: redeemed.verifier
    });
    assert.equal(tok1.status, 200);
    const oldRefresh = tok1.body.refresh_token;

    // Rotate once so oldRefresh is superseded.
    const tok2 = await postToken(base, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: oldRefresh
    });
    assert.equal(tok2.status, 200);
    const activeAccess = tok2.body.access_token;
    const activeRefresh = tok2.body.refresh_token;

    // Simulate usedRefreshTokens eviction pruning oldRefresh's hash from disk state.
    const diskState = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const oldRefreshHash = crypto.createHash("sha256").update(oldRefresh, "utf8").digest("hex");
    assert.ok(Object.hasOwn(diskState.usedRefreshTokens || {}, oldRefreshHash));
    delete diskState.usedRefreshTokens[oldRefreshHash];
    fs.writeFileSync(statePath, JSON.stringify(diskState, null, 2), "utf8");

    // Restart server with identical bridgeRoot & authToken.
    await new Promise((resolve) => server.close(resolve));
    server = createBridgeServer({
      bridgeRoot: bridgeState,
      nodeId: "oauth-inv",
      authMode: "bearer",
      authToken: clientToken
    });
    await listenOn(server);
    base = `http://127.0.0.1:${server.address().port}`;

    // Authorization code minted before restart MUST be rejected with invalid_grant.
    const codeAcrossRestart = await postToken(base, {
      grant_type: "authorization_code",
      code: unredeemed.code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: unredeemed.verifier
    });
    assert.equal(codeAcrossRestart.status, 400);
    assert.equal(codeAcrossRestart.body.error, "invalid_grant");

    // Active access_token survives restart.
    assert.equal((await mcpPost(base, activeAccess)).status, 200);

    // Pruned old refresh token MUST NOT resurrect even after removal from usedRefreshTokens.
    const prunedRefreshAttempt = await postToken(base, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: oldRefresh
    });
    assert.equal(prunedRefreshAttempt.status, 400);
    assert.equal(prunedRefreshAttempt.body.error, "invalid_grant");

    // Current valid refresh_token still works cleanly.
    const activeRefreshAttempt = await postToken(base, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: activeRefresh
    });
    assert.equal(activeRefreshAttempt.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Only persisted registrations consume the per-IP quota", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "astra-quota-"));
  const bridgeRoot = makeTempBridgeRoot(tmp, "bridge");
  const statePath = path.join(bridgeRoot, "oauth-state.json");
  const server = createBridgeServer({ bridgeRoot, authMode: "bearer", authToken: "quota-test", oauthRegisterLimit: 1 });
  try {
    await listenOn(server);
    const base = `http://127.0.0.1:${server.address().port}`;
    const register = () => registerClient(base, { redirect_uris: ["https://client.example.com/cb"] });
    fs.mkdirSync(statePath);
    assert.equal((await register()).status, 500);
    fs.rmdirSync(statePath);
    assert.equal((await register()).status, 201);
    assert.equal((await register()).status, 429);
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("OAuth persistence failures fail closed with rollback, and persisted state survives restart", async (t) => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-oauth-persist-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  const clientToken = "persist-client-tok";
  fs.writeFileSync(path.join(bridgeState, "token.txt"), clientToken, "utf8");
  const redirectUri = "https://client.example.com/cb";
  const statePath = path.join(bridgeState, "oauth-state.json");
  const blockWrites = () => {
    fs.rmSync(statePath, { recursive: true, force: true });
    fs.mkdirSync(statePath);
  };
  const unblockWrites = () => {
    fs.rmSync(statePath, { recursive: true, force: true });
  };

  let server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "oauth-persist",
    authMode: "bearer",
    authToken: clientToken,
    adminKey: clientToken,
    oauthMaxClients: 1
  });
  await listenOn(server);
  let base = `http://127.0.0.1:${server.address().port}`;

  try {
    const regA = await registerClient(base, { client_name: "A", redirect_uris: [redirectUri] });
    assert.equal(regA.status, 201);
    const clientA = regA.body.client_id;
    assert.equal(fs.existsSync(statePath), true);

    blockWrites();
    const regB = await registerClient(base, { client_name: "B", redirect_uris: ["https://other.example.com/cb"] });
    assert.equal(regB.status, 500);
    assert.equal(regB.body.error, "server_error");
    assert.equal(regB.body.client_id, undefined);
    unblockWrites();

    const { verifier, challenge } = pkcePair();
    const authParams = {
      client_id: clientA,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "persist"
    };
    const page1 = await getAuthorize(base, authParams);
    assert.equal(page1.status, 200);
    const auth1 = await postAuthorize(base, { ...authParams, csrf: page1.csrf, password: clientToken });
    assert.equal(auth1.status, 302);
    const code1 = new URL(auth1.location).searchParams.get("code");
    const tokenFields = {
      grant_type: "authorization_code",
      code: code1,
      client_id: clientA,
      redirect_uri: redirectUri,
      code_verifier: verifier
    };

    blockWrites();
    const failedToken = await postToken(base, tokenFields);
    assert.equal(failedToken.status, 500);
    assert.equal(failedToken.body.error, "server_error");
    assert.equal(failedToken.body.access_token, undefined);
    assert.equal(failedToken.body.refresh_token, undefined);
    unblockWrites();

    const tokenRes = await postToken(base, tokenFields);
    assert.equal(tokenRes.status, 200);
    const access1 = tokenRes.body.access_token;
    const refresh1 = tokenRes.body.refresh_token;
    assert.ok(access1);
    assert.ok(refresh1);
    assert.equal(fs.existsSync(statePath), true);
    const stateAfterToken = fs.readFileSync(statePath, "utf8");
    assert.equal(stateAfterToken.includes(access1), false);
    assert.equal(stateAfterToken.includes(refresh1), false);
    assert.ok(stateAfterToken.includes(clientA));

    const persisted = JSON.parse(stateAfterToken);
    const digest = (token) => crypto.createHash("sha256").update(token).digest("hex");
    assert.deepEqual(Object.keys(persisted.accessTokens), [digest(access1)]);
    assert.deepEqual(Object.keys(persisted.refreshTokens), [digest(tokenRes.body.refresh_token)]);
    assert.equal((await postToken(base, tokenFields)).body.error, "invalid_grant");
    const checkLogs = async () => {
      const status = await fetch(base + "/api/status", { headers: { "X-Astra-Admin": clientToken } });
      const { logs } = await status.json();
      assert.ok(logs.some(({ event }) => event === "OAuth 状态持久化失败"));
      for (const { event, detail } of logs) {
        for (const value of [tmpBase, clientToken, code1, verifier, access1, tokenRes.body.refresh_token, redirectUri]) {
          assert.equal((event + detail).includes(value), false);
        }
      }
    };
    await checkLogs();

    server.close();
    server = createBridgeServer({
      bridgeRoot: bridgeState,
      nodeId: "oauth-persist",
      authMode: "bearer",
      authToken: clientToken,
      adminKey: clientToken,
      oauthMaxClients: 1
    });
    await listenOn(server);
    base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await mcpPost(base, access1)).status, 200);
    assert.equal((await getAuthorize(base, authParams)).status, 200);

    blockWrites();
    const failedRefresh = await postToken(base, {
      grant_type: "refresh_token",
      client_id: clientA,
      refresh_token: refresh1
    });
    assert.equal(failedRefresh.status, 500);
    assert.equal(failedRefresh.body.error, "server_error");
    assert.equal(failedRefresh.body.access_token, undefined);
    assert.equal(failedRefresh.body.refresh_token, undefined);
    await checkLogs();
    unblockWrites();

    const refreshed = await postToken(base, {
      grant_type: "refresh_token",
      client_id: clientA,
      refresh_token: refresh1
    });
    assert.equal(refreshed.status, 200);
    assert.ok(refreshed.body.access_token);
    assert.ok(refreshed.body.refresh_token);
    assert.notEqual(refreshed.body.refresh_token, refresh1);

    server.close();
    server = createBridgeServer({
      bridgeRoot: bridgeState,
      nodeId: "oauth-persist",
      authMode: "bearer",
      authToken: clientToken,
      adminKey: clientToken,
      oauthMaxClients: 1
    });
    await listenOn(server);
    base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await mcpPost(base, refreshed.body.access_token)).status, 200);
    const replay = () =>
      postToken(base, {
        grant_type: "refresh_token",
        client_id: clientA,
        refresh_token: tokenRes.body.refresh_token
      });
    blockWrites();
    const failedReplay = await replay();
    assert.equal(failedReplay.status, 500);
    assert.equal(failedReplay.body.error, "server_error");
    assert.equal((await mcpPost(base, refreshed.body.access_token)).status, 401);
    const revokedRefresh = await postToken(base, {
      grant_type: "refresh_token",
      client_id: clientA,
      refresh_token: refreshed.body.refresh_token
    });
    assert.equal(revokedRefresh.status, 400);
    assert.equal(revokedRefresh.body.error, "invalid_grant");
    assert.equal((await replay()).status, 500);
    unblockWrites();
    const oldRefreshReplay = await replay();
    assert.equal(oldRefreshReplay.status, 400);
    assert.equal(oldRefreshReplay.body.error, "invalid_grant");
    assert.equal((await mcpPost(base, refreshed.body.access_token)).status, 401);
    const revoked = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.deepEqual(revoked.accessTokens, {});
    assert.deepEqual(revoked.refreshTokens, {});

    const page2 = await getAuthorize(base, authParams);
    const auth2 = await postAuthorize(base, { ...authParams, csrf: page2.csrf, password: clientToken });
    const fresh = await postToken(base, { ...tokenFields, code: new URL(auth2.location).searchParams.get("code") });
    assert.equal(fresh.status, 200);
    const active = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const expiry = active.refreshTokens[digest(fresh.body.refresh_token)].exp;
    t.mock.method(Date, "now", () => expiry);
    const expired = () =>
      postToken(base, {
        grant_type: "refresh_token",
        client_id: clientA,
        refresh_token: fresh.body.refresh_token
      });
    blockWrites();
    for (let attempt = 0; attempt < 2; attempt++) {
      const failedCleanup = await expired();
      assert.equal(failedCleanup.status, 500);
      assert.equal(failedCleanup.body.error, "server_error");
    }
    unblockWrites();
    const cleaned = await expired();
    assert.equal(cleaned.status, 400);
    assert.equal(cleaned.body.error, "invalid_grant");
    assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")).refreshTokens, {});
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
