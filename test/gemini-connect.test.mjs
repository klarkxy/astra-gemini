import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { handleClassicStatelessRpc } from "../src/mcp-protocol.mjs";
import { createBridgeServer } from "../src/server.mjs";
import { createTunnelManager } from "../src/tunnel.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeTempBridgeRoot(tmpBase, name) {
  const dir = path.join(tmpBase, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(path.join(REPO_ROOT, "src"), path.join(dir, "src"), "junction");
  fs.writeFileSync(path.join(dir, "projects.json"), "{}", "utf8");
  return dir;
}

function listenLoopback(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

function rawHttp(port, reqPath, { method = "GET", headers = {}, body = "" } = {}) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(body, "utf8");
    const reqHeaders = { ...headers };
    if (payload.length > 0 && reqHeaders["Content-Length"] === undefined) {
      reqHeaders["Content-Length"] = payload.length;
    }
    const req = http.request(
      { hostname: "127.0.0.1", port, path: reqPath, method, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          resolve({ status: res.statusCode, headers: res.headers, rawBytes: buf.length, text: buf.toString("utf8") });
        });
      }
    );
    req.on("error", reject);
    if (payload.length > 0) req.write(payload);
    req.end();
  });
}

function openSse(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: reqPath, method: "GET", headers },
      (res) => {
        let data = "";
        let resolved = false;
        const closed = new Promise((done) => res.once("end", done));
        res.on("data", (chunk) => {
          data += chunk.toString("utf8");
          if (!resolved && data.includes(": connected")) {
            resolved = true;
            resolve({ status: res.statusCode, headers: res.headers, data, req, res, closed });
          }
        });
        res.once("end", () => {
          if (!resolved) {
            resolved = true;
            resolve({ status: res.statusCode, headers: res.headers, data, req, res, closed });
          }
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function makeFakeProc() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.kill = () => {
    if (!proc.killed) {
      proc.killed = true;
      proc.emit("close", 0);
    }
  };
  return proc;
}

async function waitUntil(fn, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

test("LocalMCP-aligned transport: CORS *, arbitrary MCP-Protocol-Version, Mcp-Session-Id SSE GET/DELETE, HEAD probe, and 2-tool surface", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-gemini25-"));
  const bridgeRoot = makeTempBridgeRoot(tmpBase, "bridge");
  const secret = "a".repeat(64);
  fs.writeFileSync(path.join(bridgeRoot, "mcp-path.txt"), secret, "utf8");

  const server = createBridgeServer({
    bridgeRoot,
    nodeId: "gemini-node",
    authMode: "bearer",
    authToken: "bearer-tok",
    mcpPathToken: secret,
    upnp: false
  });
  await listenLoopback(server);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    assert.equal(server.keepAliveTimeout, 120_000);
    assert.equal(server.headersTimeout, 125_000);

    // 1. HEAD probes return exact status codes with zero wire body bytes
    const headHealth = await rawHttp(port, "/health", { method: "HEAD" });
    assert.equal(headHealth.status, 200);
    assert.equal(headHealth.rawBytes, 0);
    assert.ok(Number(headHealth.headers["content-length"]) > 0);

    const headUnauth = await rawHttp(port, "/mcp", { method: "HEAD" });
    assert.equal(headUnauth.status, 401);
    assert.equal(headUnauth.rawBytes, 0);
    assert.equal(headUnauth.headers["access-control-allow-origin"], "*");
    assert.equal(
      headUnauth.headers["www-authenticate"],
      `Bearer resource_metadata="http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp"`
    );

    const headWrongCap = await rawHttp(port, `/mcp/${"f".repeat(64)}`, { method: "HEAD" });
    assert.equal(headWrongCap.status, 404);
    assert.equal(headWrongCap.rawBytes, 0);

    const headValidCap = await rawHttp(port, `/mcp/${secret}`, { method: "HEAD" });
    assert.equal(headValidCap.status, 200);
    assert.equal(headValidCap.rawBytes, 0);
    assert.equal(headValidCap.headers["x-accel-buffering"], "no");

    const headValidQuery = await rawHttp(port, `/mcp?secret-key=${secret}`, { method: "HEAD" });
    assert.equal(headValidQuery.status, 200);
    assert.equal(headValidQuery.rawBytes, 0);

    // 2. OPTIONS returns 204 with CORS * and /mcp allows arbitrary Origin/Host (no 403 block)
    const cap = "/mcp/" + secret;
    const opt = await rawHttp(port, "/mcp", { method: "OPTIONS", headers: { Origin: "https://any-client.example" } });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers["access-control-allow-origin"], "*");
    assert.match(opt.headers["access-control-expose-headers"] || "", /Mcp-Session-Id/);

    for (const headers of [{ Origin: "https://any-origin.example" }, { Host: "custom-proxy.example" }]) {
      const r = await rawHttp(port, cap, { method: "GET", headers });
      assert.equal(r.status, 200);
      assert.equal(r.headers["access-control-allow-origin"], "*");
      assert.equal(r.text, "ready");
    }

    // Without valid Mcp-Session-Id, GET /mcp (or GET /mcp/<secret> with Accept: text/event-stream) returns 405
    const bareGet = await rawHttp(port, "/mcp", { headers: { Authorization: "Bearer bearer-tok" } });
    assert.equal(bareGet.status, 405);
    assert.equal(bareGet.headers.allow, "POST, DELETE, OPTIONS");

    const capSseNoSid = await rawHttp(port, cap, { headers: { Accept: "text/event-stream" } });
    assert.equal(capSseNoSid.status, 405);
    assert.equal(capSseNoSid.headers.allow, "POST, DELETE, OPTIONS");

    // 3. Handshake over Bearer, Capability URL, ?secret-key=, ?key=, X-Secret-Key
    //    Accepts newer MCP-Protocol-Version (e.g. 2026-09-01), issues Mcp-Session-Id, exposes strictly 2 tools.
    for (const [url, extraHeaders] of [
      [`${base}/mcp`, { Authorization: "Bearer bearer-tok" }],
      [`${base}/mcp/${secret}`, {}],
      [`${base}/mcp?secret-key=${secret}`, {}],
      [`${base}/mcp?key=${secret}`, {}],
      [`${base}/mcp`, { "X-Secret-Key": secret }]
    ]) {
      const initRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Origin: "https://gemini.google.com",
          ...extraHeaders
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2026-09-01",
            capabilities: {},
            clientInfo: { name: "gemini-connected-apps", version: "2.0.0" }
          }
        })
      });
      assert.equal(initRes.status, 200);
      assert.equal(initRes.headers.get("access-control-allow-origin"), "*");
      assert.equal(initRes.headers.get("x-accel-buffering"), "no");
      assert.equal(initRes.headers.get("cache-control"), "no-store");
      assert.match(initRes.headers.get("access-control-expose-headers") || "", /Mcp-Session-Id/);
      const sid = initRes.headers.get("mcp-session-id");
      assert.match(sid || "", /^astra_sid_/);
      const initJson = await initRes.json();
      assert.equal(initJson.result.protocolVersion, "2026-09-01");

      const notifRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2026-09-01",
          "Mcp-Session-Id": sid,
          ...extraHeaders
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
      });
      assert.equal(notifRes.status, 202);
      assert.equal(notifRes.headers.get("mcp-session-id"), sid);
      assert.equal(await notifRes.text(), "");

      const toolsRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2026-09-01",
          "Mcp-Session-Id": sid,
          Origin: "https://developers.google.com",
          ...extraHeaders
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
      });
      assert.equal(toolsRes.status, 200);
      assert.equal(toolsRes.headers.get("mcp-session-id"), sid);
      assert.equal(toolsRes.headers.get("access-control-allow-origin"), "*");
      const toolsJson = await toolsRes.json();
      assert.deepEqual(
        toolsJson.result.tools.map((tool) => tool.name),
        ["list_projects", "run_code"]
      );
    }

    // 4. GET /mcp with valid Mcp-Session-Id + Accept: text/event-stream opens SSE, DELETE /mcp closes it
    const initForSse = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer bearer-tok" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })
    });
    const sseSid = initForSse.headers.get("mcp-session-id");
    assert.ok(sseSid);
    await initForSse.json();

    const sse = await openSse(port, "/mcp", {
      Authorization: "Bearer bearer-tok",
      Accept: "text/event-stream",
      "Mcp-Session-Id": sseSid
    });
    assert.equal(sse.status, 200);
    assert.match(sse.headers["content-type"] || "", /text\/event-stream/);
    assert.equal(sse.headers["mcp-session-id"], sseSid);
    assert.match(sse.data, /: connected/);

    const delRes = await fetch(`${base}/mcp`, {
      method: "DELETE",
      headers: { Authorization: "Bearer bearer-tok", "Mcp-Session-Id": sseSid }
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(await delRes.json(), { ok: true });
    await sse.closed;

    // Deleted session is revoked: subsequent GET /mcp with the same Mcp-Session-Id must return 405
    const reopened = await rawHttp(port, "/mcp", {
      headers: {
        Authorization: "Bearer bearer-tok",
        Accept: "text/event-stream",
        "Mcp-Session-Id": sseSid
      }
    });
    assert.equal(reopened.status, 405);
    assert.equal(reopened.headers.allow, "POST, DELETE, OPTIONS");

    // 5. Wrong query secret fails closed with 401
    const badQuery = await fetch(`${base}/mcp?secret-key=${"b".repeat(64)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
    });
    assert.equal(badQuery.status, 401);
    await badQuery.text();

    // 6. Disabling mcpPathEnabled disables both path and query secret immediately
    await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Astra-Admin": "bearer-tok" },
      body: JSON.stringify({ mcpPathEnabled: false })
    });
    assert.equal((await rawHttp(port, cap)).status, 404);
    assert.equal(
      (
        await fetch(`${base}/mcp?secret-key=${secret}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
        })
      ).status,
      401
    );
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Quick Tunnel auto-populates publicGeminiMcpUrl without hiding Overview tunnel card", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-qtunnel-"));
  const bridgeRoot = makeTempBridgeRoot(tmpBase, "bridge");
  const secret = "c".repeat(64);
  fs.writeFileSync(path.join(bridgeRoot, "mcp-path.txt"), secret, "utf8");

  const spawned = [];
  const probedUrls = [];
  const server = createBridgeServer({
    bridgeRoot,
    nodeId: "qt-node",
    geminiFetch: (url, init) => fetch(base + new URL(url).pathname, init),
    authMode: "bearer",
    authToken: "qt-tok",
    mcpPathToken: secret,
    upnp: false,
    tunnelDeps: {
      probeIntervalMs: 20,
      probeTimeoutMs: 500,
      spawnFn: (cmd, args) => {
        const proc = makeFakeProc();
        spawned.push({ cmd, args, proc });
        queueMicrotask(() => {
          proc.stderr.emit("data", Buffer.from("INF Registered tunnel connection\n"));
          proc.stderr.emit("data", Buffer.from("INF |  https://astra-quick-demo.trycloudflare.com  |\n"));
        });
        return proc;
      },
      fetchFn: async (url) => {
        probedUrls.push(url);
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, name: "astra-gemini" })
        };
      }
    }
  });
  await listenLoopback(server);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const adminHeaders = { "X-Astra-Admin": "qt-tok", "Content-Type": "application/json" };

  try {
    const stBefore = await fetch(`${base}/api/status`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(stBefore.publicMcpUrl, null);
    assert.equal(stBefore.publicGeminiMcpUrl, null);

    const startRes = await fetch(`${base}/api/tunnel/start`, { method: "POST", headers: adminHeaders }).then((r) => r.json());
    assert.equal(startRes.ok, true);
    assert.equal(spawned.length, 1);
    assert.ok(spawned[0].args.includes("--no-autoupdate"));
    assert.ok(spawned[0].args.includes(`http://127.0.0.1:${port}`));

    const ready = await waitUntil(async () => {
      const st = await fetch(`${base}/api/status`, { headers: adminHeaders }).then((r) => r.json());
      return st.tunnel?.verified === true && st.geminiStages.reachable;
    });
    assert.equal(ready, true);
    assert.deepEqual(probedUrls, ["https://astra-quick-demo.trycloudflare.com/health"]);

    const stActive = await fetch(`${base}/api/status`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(stActive.publicMcpUrl, null, "publicMcpUrl stays null so Overview tunnel controls stay visible");
    assert.equal(stActive.publicUrl, "https://astra-quick-demo.trycloudflare.com");
    assert.equal(stActive.publicGeminiMcpUrl, `https://astra-quick-demo.trycloudflare.com/mcp/${secret}`);
    assert.equal(stActive.publicConsole, false, "ephemeral Quick Tunnel never opens /ui publicly");

    const sameTunnelOrigin = await fetch(`${base}/mcp/${secret}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://astra-quick-demo.trycloudflare.com"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
    });
    assert.equal(sameTunnelOrigin.status, 200);
    await sameTunnelOrigin.text();

    await fetch(`${base}/api/tunnel/stop`, { method: "POST", headers: adminHeaders });
    const stStopped = await fetch(`${base}/api/status`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(stStopped.tunnel.running, false);
    assert.equal(stStopped.publicGeminiMcpUrl, null);
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("createTunnelManager automatically retries with --protocol http2 on QUIC failure and surfaces Quick-only 429 rate-limit errors", async () => {
  const calls = [];
  const logs = [];
  const mgr = createTunnelManager(3939, () => ({ mode: "quick" }), {
    probeIntervalMs: 20,
    probeTimeoutMs: 500,
    onLog: (ev, detail) => logs.push(`${ev}:${detail}`),
    spawnFn: (_cmd, args) => {
      const proc = makeFakeProc();
      calls.push({ args, proc });
      if (!args.includes("http2")) {
        queueMicrotask(() => {
          proc.stderr.emit("data", Buffer.from("ERR failed to dial a quic connection: quic: timeout\n"));
          proc.emit("close", 1);
        });
      } else {
        queueMicrotask(() => {
          proc.stderr.emit("data", Buffer.from("INF Registered tunnel connection\n"));
          proc.stderr.emit("data", Buffer.from("INF https://http2-recovered.trycloudflare.com\n"));
        });
      }
      return proc;
    },
    fetchFn: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, name: "astra-gemini" })
    })
  });

  try {
    mgr.start();
    const ok = await waitUntil(() => mgr.status().verified === true);
    assert.equal(ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].args.includes("http2"), false);
    assert.deepEqual(calls[1].args.slice(0, 4), ["tunnel", "--no-autoupdate", "--protocol", "http2"]);
    assert.equal(mgr.status().publicUrl, "https://http2-recovered.trycloudflare.com");
    assert.equal(mgr.status().protocol, "http2");
    assert.ok(logs.some((l) => l.includes("HTTP/2")));
  } finally {
    mgr.stop();
  }

  // In-process QUIC retry after Quick URL emission and probe exhaustion (without process close)
  const inProcCalls = [];
  const inProcMgr = createTunnelManager(3939, () => ({ mode: "quick" }), {
    probeIntervalMs: 10,
    probeTimeoutMs: 200,
    maxProbeAttempts: 2,
    spawnFn: (_cmd, args) => {
      const proc = makeFakeProc();
      inProcCalls.push({ args, proc });
      if (!args.includes("http2")) {
        queueMicrotask(() => {
          proc.stderr.emit("data", Buffer.from("2026-12-17T11:05:00.100Z INF https://stuck-quic.trycloudflare.com\n"));
        });
      } else {
        queueMicrotask(() => {
          proc.stderr.emit("data", Buffer.from("INF Registered tunnel connection\n"));
          proc.stderr.emit("data", Buffer.from("INF https://http2-inproc-recovered.trycloudflare.com\n"));
        });
      }
      return proc;
    },
    fetchFn: async (url) => {
      if (url.includes("stuck-quic")) {
        return { ok: false, status: 530, json: async () => null };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, name: "astra-gemini" })
      };
    }
  });

  try {
    inProcMgr.start();
    const probesExhausted = await waitUntil(
      () => inProcMgr.status().verifying === false && Boolean(inProcMgr.status().lastError)
    );
    assert.equal(probesExhausted, true);
    assert.equal(inProcCalls.length, 1);

    inProcCalls[0].proc.stderr.emit(
      "data",
      Buffer.from("2026-12-17T11:05:08.429Z ERR failed to dial a quic connection: quic: timeout (no recent network activity)\n")
    );

    const recovered = await waitUntil(() => inProcMgr.status().verified === true);
    assert.equal(recovered, true);
    assert.equal(inProcCalls[0].proc.killed, true);
    assert.equal(inProcCalls.length, 2);
    assert.deepEqual(inProcCalls[1].args.slice(0, 4), ["tunnel", "--no-autoupdate", "--protocol", "http2"]);
    assert.equal(inProcMgr.status().publicUrl, "https://http2-inproc-recovered.trycloudflare.com");
    assert.equal(inProcMgr.status().protocol, "http2");
  } finally {
    inProcMgr.stop();
  }

  // Quick-mode 429 error capture
  const rateLimitedMgr = createTunnelManager(3939, () => ({ mode: "quick" }), {
    spawnFn: () => {
      const proc = makeFakeProc();
      queueMicrotask(() => {
        proc.stderr.emit("data", Buffer.from("ERR failed to unmarshal quick Tunnel: 429 Too Many Requests\n"));
        proc.emit("close", 1);
      });
      return proc;
    },
    fetchFn: async () => ({ ok: false, status: 503 })
  });
  try {
    rateLimitedMgr.start();
    const exited = await waitUntil(() => !rateLimitedMgr.status().running && Boolean(rateLimitedMgr.status().lastError));
    assert.equal(exited, true);
    assert.match(rateLimitedMgr.status().lastError || "", /临时隧道触发限流 \(429\)/);
  } finally {
    rateLimitedMgr.stop();
  }

  // .429Z timestamps and :429xx metrics ports do not false-match 429 rate limiting
  const timestampMgr = createTunnelManager(3939, () => ({ mode: "quick" }), {
    spawnFn: () => {
      const proc = makeFakeProc();
      queueMicrotask(() => {
        proc.stderr.emit(
          "data",
          Buffer.from(
            "2026-12-17T11:05:04.429Z INF Starting metrics server on 127.0.0.1:42915/metrics\n" +
              "2026-12-17T11:05:05.100Z ERR dial tcp: lookup region1.v2.argotunnel.com: no such host\n"
          )
        );
        proc.emit("close", 1);
      });
      return proc;
    },
    fetchFn: async () => ({ ok: false, status: 503 })
  });
  try {
    timestampMgr.start();
    const exited = await waitUntil(() => !timestampMgr.status().running && Boolean(timestampMgr.status().lastError));
    assert.equal(exited, true);
    assert.doesNotMatch(timestampMgr.status().lastError || "", /触发限流/);
    assert.match(timestampMgr.status().lastError || "", /no such host/);
  } finally {
    timestampMgr.stop();
  }

  // Named tunnel exits never emit Quick Tunnel 429 messaging
  const namedExitMgr = createTunnelManager(
    3939,
    () => ({ mode: "named", token: "named-tok", publicUrl: "https://astra.example.com" }),
    {
      spawnFn: () => {
        const proc = makeFakeProc();
        queueMicrotask(() => {
          proc.stderr.emit("data", Buffer.from("2026-12-17T11:05:04.429Z ERR Invalid tunnel secret (status_code=429)\n"));
          proc.emit("close", 1);
        });
        return proc;
      },
      fetchFn: async () => ({ ok: false, status: 503 })
    }
  );
  try {
    namedExitMgr.start();
    const exited = await waitUntil(() => !namedExitMgr.status().running && Boolean(namedExitMgr.status().lastError));
    assert.equal(exited, true);
    assert.doesNotMatch(namedExitMgr.status().lastError || "", /临时隧道触发限流/);
    assert.match(namedExitMgr.status().lastError || "", /Invalid tunnel secret/);
  } finally {
    namedExitMgr.stop();
  }
});

test("handleClassicStatelessRpc never replays a failed tool and ignores non-notification id-less messages", async () => {
  let calls = 0;
  const registry = {
    callTool() {
      calls++;
      throw new Error("write failed");
    },
    descriptorsFor: () => [],
    getInstructions: () => ""
  };
  const fakeReq = { headers: { accept: "application/json" } };
  const fakeRes = {
    writeHead() {
      return this;
    },
    end() {}
  };
  const msg = { jsonrpc: "2.0", method: "tools/call", params: { name: "run_code" } };
  assert.equal(
    await handleClassicStatelessRpc(fakeReq, fakeRes, msg, registry, {}, { serverName: "astra-gemini", version: "0.1.0" }),
    false
  );
  await assert.rejects(
    handleClassicStatelessRpc(fakeReq, fakeRes, { ...msg, id: 0 }, registry, {}, { serverName: "astra-gemini", version: "0.1.0" }),
    /write failed/
  );
  assert.equal(calls, 1);
});

test("private stages ignore self-checks and RPC errors, redact inputs and reset on address change", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "astra-stages-"));
  const bridgeRoot = makeTempBridgeRoot(tmp, "bridge");
  const secret = "s".repeat(64);
  const cap = "/mcp/" + secret;
  const admin = { "X-Astra-Admin": "admin-test", "Content-Type": "application/json" };
  let outbound = 0;
  const server = createBridgeServer({
    bridgeRoot,
    authMode: "bearer",
    authToken: "admin-test",
    mcpPathToken: secret,
    upnp: false,
    geminiFetch: async (url, init) => {
      outbound++;
      assert.equal(init.redirect, "error");
      assert.equal(new URL(url).pathname, "/health");
      return new Response(null, { status: 200 });
    }
  });
  await listenLoopback(server);
  t.after(() => {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const { port } = server.address();
  const status = async () => JSON.parse((await rawHttp(port, "/api/status", { headers: admin })).text);
  const change = async (publicUrl) =>
    assert.equal(
      (await rawHttp(port, "/api/settings", { method: "POST", headers: admin, body: JSON.stringify({ publicUrl }) })).status,
      200
    );
  const rpc = async (method, params, reqPath = cap) =>
    JSON.parse(
      (
        await rawHttp(port, reqPath, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
        })
      ).text
    );
  await change("https://127.0.0.1");
  assert.equal((await status()).publicGeminiMcpUrl, null);
  assert.equal(outbound, 0);
  await change("https://bridge.example.com");
  await status();
  assert.equal((await status()).publicGeminiMcpUrl, null);
  assert.equal(outbound, 1, "a different service returning 200 must never receive the secret");
  for (const Host of ["bridge.example.com", "localhost:" + port]) {
    assert.equal((await rawHttp(port, cap, { headers: { Host } })).status, 200);
  }
  for (const protocolVersion of ["2025-06-18", "2025-11-25", "2026-09-01"]) {
    assert.equal((await rpc("initialize", { protocolVersion })).result.protocolVersion, protocolVersion);
    assert.equal((await rawHttp(port, cap, { method: "HEAD" })).rawBytes, 0);
    assert.equal((await rpc("tools/list")).result.tools.length, 2);
    assert.equal((await rawHttp(port, cap)).text, "ready");
  }
  assert.equal((await rpc("private-marker")).error.code, -32601);
  assert.equal((await rpc("tools/call", { name: "private-marker", arguments: { project: "private-marker" } })).result.isError, true);
  const params = { name: "list_projects", arguments: {} };
  assert.equal((await rpc("tools/call", params, "/mcp?key=" + secret)).result.isError, false);
  const st = await status();
  assert.deepEqual(st.geminiStages, { reachable: false, initialized: true, discovered: true, called: false });
  const logs = JSON.stringify(st.logs);
  assert.doesNotMatch(logs, /private-marker|s{64}|admin-test|bridge\.example/);
  assert.match(logs, /tool_error/);
  assert.equal((await rpc("tools/call", params)).result.isError, false);
  assert.equal((await status()).geminiStages.called, true);
  await change("https://new.example.com");
  assert.deepEqual((await status()).geminiStages, { reachable: false, initialized: false, discovered: false, called: false });
});

test("console applies status while remote hangs and accepts mixed-case HTTPS", async () => {
  const { pollStatus, httpsAddress } = await import("../web/src/lib/poll.ts");
  const api = { status: async () => "updated", remote: () => new Promise(() => {}) };
  assert.equal(await pollStatus(api, () => assert.fail("unexpected remote result")), "updated");
  assert.equal(httpsAddress("HtTpS://example.com/mcp/AbC"), "https://example.com/mcp/AbC");
  assert.equal(httpsAddress("http://example.com/mcp/AbC"), null);
  assert.equal(httpsAddress("https://"), null);
});
