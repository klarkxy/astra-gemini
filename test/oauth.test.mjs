import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createBridgeServer } from "../src/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeTempBridgeRoot(tmpBase, name) {
  const dir = path.join(tmpBase, name);
  fs.cpSync(path.join(REPO_ROOT, "sdks"), path.join(dir, "sdks"), { recursive: true });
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

async function registerClient(base, body) {
  const res = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function authorizeQuery(params) {
  return new URLSearchParams(params).toString();
}

async function getAuthorize(base, params) {
  const res = await fetch(`${base}/oauth/authorize?${authorizeQuery(params)}`, { redirect: "manual" });
  const text = await res.text();
  const csrfMatch = /name="csrf" value="([^"]+)"/.exec(text);
  return { status: res.status, headers: res.headers, text, csrf: csrfMatch ? csrfMatch[1] : "" };
}

async function postAuthorize(base, fields) {
  const res = await fetch(`${base}/oauth/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
    redirect: "manual"
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, location: res.headers.get("location") };
}

async function postToken(base, fields) {
  const res = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields)
  });
  return { status: res.status, body: await res.json().catch(() => null) };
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

test("OAuth metadata + 401 challenge: /mcp and /mcp/ advertise resource_metadata, all 4 well-known endpoints consistent", async () => {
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
      await unauth.text();
    }

    const headUnauth = await fetch(`${base}/mcp`, { method: "HEAD" });
    assert.equal(headUnauth.status, 401);
    assert.equal(headUnauth.headers.get("www-authenticate"), expectedChallenge);

    const pr1 = await fetch(`${base}/.well-known/oauth-protected-resource`);
    const pr2 = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(pr1.status, 200);
    assert.equal(pr2.status, 200);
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

    // CORS/OPTIONS semantics preserved on /mcp.
    const opt = await fetch(`${base}/mcp`, { method: "OPTIONS", headers: { Origin: "https://gemini.google.com" } });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get("access-control-allow-origin"), "https://gemini.google.com");
    const evilOrigin = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example.com" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
    });
    assert.equal(evilOrigin.status, 403);
    await evilOrigin.text();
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

test("OAuth full flow: DCR -> authorize -> token (PKCE S256) -> MCP, refresh rotation, persistence, replay rejection", async () => {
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

  let accessToken = "";
  let refreshToken = "";
  let clientId = "";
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
    clientId = reg.body.client_id;
    assert.match(clientId, /^astra_[A-Za-z0-9_-]+$/);
    assert.deepEqual(reg.body.redirect_uris, [redirectUri, "http://localhost:8765/cb"]);
    assert.equal(reg.body.token_endpoint_auth_method, "none");
    assert.deepEqual(reg.body.grant_types, ["authorization_code", "refresh_token"]);

    const { verifier, challenge } = pkcePair();
    const authParams = {
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "state-xyz"
    };

    // GET authorize renders form only (never issues a code)
    const getAuth = await getAuthorize(base, authParams);
    assert.equal(getAuth.status, 200);
    assert.equal(getAuth.headers.get("location"), null);
    assert.match(getAuth.text, /name="password"/);
    assert.ok(getAuth.csrf);

    // Invalid authorize requests never redirect and never issue codes.
    for (const badParams of [
      { ...authParams, client_id: "astra_unknown" },
      { ...authParams, redirect_uri: "https://oauth-redirect.googleusercontent.com/r/evil" },
      { ...authParams, code_challenge: "too-short" },
      { ...authParams, code_challenge_method: "plain" },
      { ...authParams, response_type: "token" }
    ]) {
      const badGet = await getAuthorize(base, badParams);
      assert.equal(badGet.status, 400, JSON.stringify(badParams));
      assert.equal(badGet.headers.get("location"), null);
    }

    // POST authorize without credential must not sign a code.
    const noCred = await postAuthorize(base, { ...authParams, csrf: getAuth.csrf });
    assert.equal(noCred.status, 401);
    assert.equal(noCred.location, null);

    const wrongCred = await postAuthorize(base, { ...authParams, csrf: getAuth.csrf, password: "wrong-token" });
    assert.equal(wrongCred.status, 401);
    assert.equal(wrongCred.location, null);

    const okAuth = await postAuthorize(base, { ...authParams, csrf: getAuth.csrf, password: clientToken });
    assert.equal(okAuth.status, 302);
    assert.ok(okAuth.location);
    const location = new URL(okAuth.location);
    assert.equal(`${location.origin}${location.pathname}`, redirectUri);
    const code = location.searchParams.get("code");
    assert.ok(code);
    assert.equal(location.searchParams.get("state"), "state-xyz");
    assert.equal(location.searchParams.get("iss"), base);

    // Token endpoint negative cases: wrong verifier / redirect_uri / client / malformed verifier.
    const tokenFields = {
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: verifier
    };
    const wrongVerifier = await postToken(base, { ...tokenFields, code_verifier: pkcePair().verifier });
    assert.equal(wrongVerifier.status, 400);
    assert.equal(wrongVerifier.body.error, "invalid_grant");
    const badVerifierFormat = await postToken(base, { ...tokenFields, code_verifier: "short" });
    assert.equal(badVerifierFormat.status, 400);
    const wrongRedirect = await postToken(base, { ...tokenFields, redirect_uri: "https://oauth-redirect.googleusercontent.com/r/other" });
    assert.equal(wrongRedirect.status, 400);
    const wrongClient = await postToken(base, { ...tokenFields, client_id: "astra_other" });
    assert.equal(wrongClient.status, 400);

    const tokenRes = await postToken(base, tokenFields);
    assert.equal(tokenRes.status, 200);
    assert.equal(tokenRes.body.token_type, "Bearer");
    assert.equal(tokenRes.body.scope, "mcp");
    assert.ok(tokenRes.body.expires_in > 0);
    assert.ok(tokenRes.body.access_token);
    assert.ok(tokenRes.body.refresh_token);
    accessToken = tokenRes.body.access_token;
    refreshToken = tokenRes.body.refresh_token;

    // Code replay rejected.
    const replay = await postToken(base, tokenFields);
    assert.equal(replay.status, 400);
    assert.equal(replay.body.error, "invalid_grant");

    // OAuth Bearer token grants /mcp (and /mcp/) access.
    const mcpOk = await mcpPost(base, accessToken);
    assert.equal(mcpOk.status, 200);
    assert.equal(mcpOk.body.result.tools.length, 5);
    assert.equal((await mcpPost(base, accessToken, "/mcp/")).status, 200);

    // Existing Bearer client token and capability URL still work.
    assert.equal((await mcpPost(base, clientToken)).status, 200);
    assert.equal((await mcpPost(base, null, `/mcp/${encodeURIComponent(secret)}`)).status, 200);
    assert.equal((await mcpPost(base, "not-a-token")).status, 401);

    // Refresh token rotation.
    const refreshed = await postToken(base, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken
    });
    assert.equal(refreshed.status, 200);
    assert.ok(refreshed.body.access_token);
    assert.ok(refreshed.body.refresh_token);
    assert.notEqual(refreshed.body.refresh_token, refreshToken);
    const oldRefresh = await postToken(base, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken
    });
    assert.equal(oldRefresh.status, 400);
    accessToken = refreshed.body.access_token;
    refreshToken = refreshed.body.refresh_token;

    // State file exists and stores hashes only (never raw tokens).
    const statePath = path.join(bridgeState, "oauth-state.json");
    assert.equal(fs.existsSync(statePath), true);
    const stateRaw = fs.readFileSync(statePath, "utf8");
    assert.equal(stateRaw.includes(accessToken), false);
    assert.equal(stateRaw.includes(refreshToken), false);
    assert.equal(stateRaw.includes(code), false);
    assert.equal(stateRaw.includes(clientToken), false);

    // Persistence across restart: tokens and clients survive with the same client token.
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

    // Rotating the client token invalidates previously issued OAuth tokens.
    const rotated = await fetch(`${base}/api/secrets/rotate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Astra-Admin": clientToken },
      body: JSON.stringify({ kind: "client" })
    }).then((r) => r.json());
    assert.equal(rotated.ok, true);
    assert.equal((await mcpPost(base, accessToken)).status, 401);
    assert.equal((await mcpPost(base, clientToken)).status, 401);
    assert.equal((await mcpPost(base, rotated.value)).status, 200);
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("OAuth security: XSS escaping, CSRF/Origin checks, invalid redirect, registration rate limit, code expiry", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-oauth-sec-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  const clientToken = "sec-client-tok";
  const redirectUri = "https://client.example.com/cb";

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "oauth-sec",
    authMode: "bearer",
    authToken: clientToken,
    oauthRegisterLimit: 20
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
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

    // Cross-site browser POST is blocked even with correct credentials and csrf.
    const evilOrigin = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://evil.example.com"
      },
      body: new URLSearchParams({ ...authParams, csrf: page.csrf, password: clientToken }),
      redirect: "manual"
    });
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.headers.get("location"), null);
    await evilOrigin.text();

    const crossSite = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Sec-Fetch-Site": "cross-site"
      },
      body: new URLSearchParams({ ...authParams, csrf: page.csrf, password: clientToken }),
      redirect: "manual"
    });
    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.headers.get("location"), null);
    await crossSite.text();

    // Same-origin browser POST with forged csrf token is rejected.
    const badCsrf = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: base
      },
      body: new URLSearchParams({ ...authParams, csrf: "forged", password: clientToken }),
      redirect: "manual"
    });
    assert.equal(badCsrf.status, 403);
    assert.equal(badCsrf.headers.get("location"), null);
    await badCsrf.text();

    // Missing csrf on a browser POST (Origin present) is rejected.
    const noCsrf = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: base
      },
      body: new URLSearchParams({ ...authParams, password: clientToken }),
      redirect: "manual"
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.headers.get("location"), null);
    await noCsrf.text();

    // Invalid redirect_uri is rejected before any redirect.
    const badRedirect = await getAuthorize(base, { ...authParams, redirect_uri: "https://evil.example.com/cb" });
    assert.equal(badRedirect.status, 400);
    assert.equal(badRedirect.headers.get("location"), null);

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

    // Registration rate limit returns 429.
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
      const r1 = await registerClient(limitedBase, { redirect_uris: ["https://a.example.com/cb"] });
      const r2 = await registerClient(limitedBase, { redirect_uris: ["https://b.example.com/cb"] });
      const r3 = await registerClient(limitedBase, { redirect_uris: ["https://c.example.com/cb"] });
      assert.equal(r1.status, 201);
      assert.equal(r2.status, 201);
      assert.equal(r3.status, 429);
      assert.equal(r3.body.error, "temporarily_unavailable");
    } finally {
      limited.close();
    }
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("AUTH_MODE=none stays open and OAuth authorize still fails closed without a configured credential", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-oauth-none-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "oauth-none",
    authMode: "none"
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const mcp = await mcpPost(base, null);
    assert.equal(mcp.status, 200);
    assert.equal(mcp.body.result.tools.length, 5);

    const reg = await registerClient(base, { redirect_uris: ["https://client.example.com/cb"] });
    assert.equal(reg.status, 201);
    const { verifier, challenge } = pkcePair();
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
