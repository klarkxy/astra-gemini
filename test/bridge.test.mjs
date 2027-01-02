import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBridgeServer } from "../src/server.mjs";
import { PROTOCOL_VERSION } from "../src/tree.mjs";
import { acceptWebSocketUpgrade, connectWebSocket, MiniWebSocket } from "../src/ws.mjs";
import { loadIdentity } from "../src/identity.mjs";
import { openChannel } from "../src/secure-channel.mjs";
import { createRendezvousServer } from "../src/rendezvous.mjs";
import { createUpnpManager } from "../src/upnp.mjs";
import { writeSecretFile } from "../src/secure-file.mjs";
import { getProject } from "../src/registry.mjs";
import { createFakeDoroBin } from "./helpers/fake-doro.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function initTempProjectDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".env"), "SECRET_KEY=topsecret\n", "utf8");
  fs.writeFileSync(path.join(dir, "app.js"), "export const answer = 41;\n", "utf8");
  fs.writeFileSync(path.join(dir, "sample.py"), "def add(a, b):\n    return a + b\n", "utf8");
}

function makeTempBridgeRoot(tmpBase, name) {
  const dir = path.join(tmpBase, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function listenOn(server) {
  return new Promise((r) => server.listen(0, "127.0.0.1", r));
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function rpc(baseUrl, token, method, params = {}, signal) {
  const res = await fetch(`${baseUrl}/mcp`, {
    signal,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
}

function rawGzipPost(port, token, payloadObj) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payloadObj), "utf8");
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept-Encoding": "gzip",
          Authorization: `Bearer ${token}`,
          "Content-Length": body.length
        }
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const rawBuf = Buffer.concat(chunks);
          const enc = res.headers["content-encoding"] || "";
          const decoded = enc === "gzip" ? zlib.gunzipSync(rawBuf).toString("utf8") : rawBuf.toString("utf8");
          resolve({ status: res.statusCode, encoding: enc, headers: res.headers, wireBytes: rawBuf.length, json: JSON.parse(decoded) });
        });
      }
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

async function waitUntil(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 80));
  }
  return false;
}

async function adminPost(baseUrl, apiPath, body, adminKey) {
  const res = await fetch(`${baseUrl}${apiPath}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Astra-Admin": adminKey },
    body: JSON.stringify(body)
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function rawHttpRequest(port, reqPath, { method = "POST", headers = {}, body = "" } = {}) {
  return new Promise((resolve, reject) => {
    const buf = Buffer.from(body, "utf8");
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          "Content-Length": buf.length,
          ...headers
        }
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const rawBuf = Buffer.concat(chunks);
          const enc = res.headers["content-encoding"] || "";
          const text = enc === "gzip" ? zlib.gunzipSync(rawBuf).toString("utf8") : rawBuf.toString("utf8");
          resolve({ status: res.statusCode, headers: res.headers, rawBytes: rawBuf.length, text });
        });
      }
    );
    req.on("error", reject);
    if (buf.length > 0) req.write(buf);
    req.end();
  });
}

test("Astra Gemini single-node: GUI firewall, /api/status doro, /api/doro/*, list_projects + run_code, legacy config tolerance, gzip", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-single-"));
  const demoRepo = path.join(tmpBase, "demo-repo");
  const roRepo = path.join(tmpBase, "ro-repo");
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge-root");
  const fakeDoro = createFakeDoroBin(path.join(tmpBase, "bin"), { dialect: "cap" });

  initTempProjectDir(demoRepo);
  initTempProjectDir(roRepo);

  // Include legacy sdks/allowedScripts fields to confirm backward-compatible loading
  const projectsConfig = path.join(bridgeState, "projects.json");
  fs.writeFileSync(
    projectsConfig,
    JSON.stringify(
      {
        demo: { root: demoRepo, mode: "direct", sdks: ["git"], allowedScripts: ["test"] },
        readonlyDemo: { root: roRepo, mode: "readonly", sdks: ["fs_read"] }
      },
      null,
      2
    ),
    "utf8"
  );

  const token = "test-secret-token-v1";
  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    projectsConfigPath: projectsConfig,
    nodeId: "local-pc",
    doroBin: fakeDoro,
    authMode: "bearer",
    authToken: token
  });

  await listenOn(server);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${baseUrl}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.version, "0.1.0");

    assert.equal((await fetch(`${baseUrl}/ui`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/ui`, { headers: { "cf-connecting-ip": "1.2.3.4" } })).status, 403);
    assert.equal((await rpc(baseUrl, "", "tools/list")).status, 401);

    const status = await fetch(`${baseUrl}/api/status`, {
      headers: { "X-Astra-Admin": token }
    }).then((r) => r.json());
    assert.equal(status.ok, true);
    assert.equal(status.doro.probe.available, true);
    assert.equal(status.doro.probe.dialect, "cap");
    assert.deepEqual(status.doro.workers, []);

    const probed = await adminPost(baseUrl, "/api/doro/probe", {}, token);
    assert.equal(probed.status, 200);
    assert.equal(probed.body.probe.available, true);

    const listed = await rpc(baseUrl, token, "tools/call", { name: "list_projects", arguments: {} });
    assert.equal(listed.status, 200);
    const projects = JSON.parse(listed.body.result.content[0].text);
    assert.equal(projects.length, 2);
    assert.equal(projects.find((p) => p.project === "demo").mode, "direct");
    assert.equal(projects.find((p) => p.project === "readonlyDemo").mode, "readonly");

    const roRes = await rpc(baseUrl, token, "tools/call", {
      name: "run_code",
      arguments: { project: "readonlyDemo", code: "return 1;" }
    });
    assert.equal(roRes.body.result.isError, true);
    assert.match(roRes.body.result.content[0].text, /readonly/);

    // Large run_code payload (> 4096B) compresses cleanly with gzip
    const gzRes = await rawGzipPost(port, token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "run_code",
        arguments: {
          project: "demo",
          session: "s1",
          inputs: { multiplier: 2 },
          code: 'return { answer: 21 * inputs.multiplier, blob: "AstraGeminiLine-0123456789\\n".repeat(400) };'
        }
      }
    });
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.encoding, "gzip");
    assert.equal(gzRes.json.result.structuredContent.ok, true);
    assert.equal(gzRes.json.result.structuredContent.result.answer, 42);
    assert.ok(gzRes.wireBytes < gzRes.json.result.structuredContent.result.blob.length / 3);

    const doroStatus = await fetch(`${baseUrl}/api/doro/status`, {
      headers: { "X-Astra-Admin": token }
    }).then((r) => r.json());
    assert.equal(doroStatus.workers.length, 1);
    assert.equal(doroStatus.workers[0].project, "demo");

    const reset = await adminPost(baseUrl, "/api/doro/reset", { project: "demo" }, token);
    assert.equal(reset.status, 200);
    assert.equal(reset.body.resetCount, 1);
    assert.deepEqual(reset.body.workers, []);
  } finally {
    await closeServer(server);
    fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5 });
  }
});

for (const fault of ["before send", "after send", "before reply"]) {
  test(`direct write fault ${fault}`, async (t) => {
    const sent = fault !== "before send";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-direct-write-"));
    const rootDir = path.join(dir, "root");
    const leafDir = path.join(dir, "leaf");
    const fakeDoro = createFakeDoroBin(path.join(dir, "bin"), { dialect: "cap" });
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(leafDir, { recursive: true });
    fs.writeFileSync(path.join(leafDir, "projects.json"), JSON.stringify({ demo: { root: dir, mode: "direct" } }));

    const root = createBridgeServer({
      bridgeRoot: rootDir,
      nodeId: "root",
      doroBin: fakeDoro,
      authMode: "bearer",
      authToken: "client",
      joinToken: "join"
    });
    await listenOn(root);
    const candidates = [];
    const leaf = createBridgeServer({
      bridgeRoot: leafDir,
      nodeId: "leaf",
      doroBin: fakeDoro,
      authMode: "bearer",
      authToken: "leaf",
      directCandidates: candidates,
      upstream: { enabled: true, url: `ws://127.0.0.1:${root.address().port}/ws/tree`, token: "join" }
    });
    await listenOn(leaf);
    candidates.push(`ws://127.0.0.1:${leaf.address().port}/ws/direct`);
    t.after(async () => {
      await Promise.all([leaf, root].map(closeServer));
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    const url = `http://127.0.0.1:${root.address().port}`;
    assert.ok(
      await waitUntil(async () =>
        JSON.stringify((await rpc(url, "client", "tools/call", { name: "list_projects", arguments: {} })).body).includes("leaf/demo")
      )
    );
    const send = MiniWebSocket.prototype.sendJson;
    let injected = false;
    t.mock.method(MiniWebSocket.prototype, "sendJson", function (frame) {
      if (fault === "before reply" && !injected && frame.type === "rpc/response" && !this.isClient) {
        injected = true;
        this.close();
        return;
      }
      if (fault !== "before reply" && !injected && frame.type === "rpc/call" && frame.tool === "run_code" && this.isClient) {
        injected = true;
        if (sent) send.call(this, frame);
        throw new Error("injected transport failure");
      }
      return send.call(this, frame);
    });
    const reply = await rpc(url, "client", "tools/call", {
      name: "run_code",
      arguments: {
        project: "leaf/demo",
        code: 'fs.appendFileSync(path.join(cwd, "effects"), "x"); return { ok: true };'
      }
    });
    assert.ok(injected);
    const effects = path.join(dir, "effects");
    assert.ok(await waitUntil(() => fs.existsSync(effects)));
    const barrier = await rpc(`http://127.0.0.1:${leaf.address().port}`, "leaf", "tools/call", {
      name: "list_projects",
      arguments: {}
    });
    assert.equal(barrier.body.result.isError, false);
    assert.equal(fs.readFileSync(effects, "utf8"), "x");
    assert.equal(reply.body.result.isError, sent);
    if (sent) assert.match(reply.body.result.content[0].text, /结果未确认/);
    assert.equal(root.tree.getTreeStatus().directStats.relayCalls, sent ? 0 : 1);
  });
}

test("Astra Gemini 3-tier Direct-First Tunnel Upgrade (>10KB WS gzip payload) + Ticket Security", async (t) => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-direct-"));
  const leafRepo = path.join(tmpBase, "leaf-repo");
  initTempProjectDir(leafRepo);
  const fakeDoro = createFakeDoroBin(path.join(tmpBase, "bin"), { dialect: "cap" });

  const rootDir = makeTempBridgeRoot(tmpBase, "root");
  const branchDir = makeTempBridgeRoot(tmpBase, "branch");
  const leafDir = makeTempBridgeRoot(tmpBase, "leaf");

  fs.writeFileSync(path.join(rootDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(path.join(branchDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(
    path.join(leafDir, "projects.json"),
    JSON.stringify({ "leaf-app": { root: leafRepo, mode: "direct" } }, null, 2),
    "utf8"
  );

  const rootServer = createBridgeServer({
    bridgeRoot: rootDir,
    nodeId: "root",
    doroBin: fakeDoro,
    authMode: "bearer",
    authToken: "r-tok",
    joinToken: "r-join"
  });
  await listenOn(rootServer);
  const rootPort = rootServer.address().port;
  const rootUrl = `http://127.0.0.1:${rootPort}`;

  const branchServer = createBridgeServer({
    bridgeRoot: branchDir,
    nodeId: "branch",
    doroBin: fakeDoro,
    authMode: "bearer",
    authToken: "b-tok",
    joinToken: "b-join",
    upstream: { enabled: true, url: `ws://127.0.0.1:${rootPort}/ws/tree`, token: "r-join" }
  });
  await listenOn(branchServer);
  const branchPort = branchServer.address().port;

  const leafCandidates = [];
  const leafServer = createBridgeServer({
    bridgeRoot: leafDir,
    nodeId: "leaf",
    doroBin: fakeDoro,
    authMode: "bearer",
    authToken: "l-tok",
    joinToken: "l-join",
    directCandidates: leafCandidates,
    upstream: { enabled: true, url: `ws://127.0.0.1:${branchPort}/ws/tree`, token: "b-join" }
  });
  await listenOn(leafServer);
  const leafPort = leafServer.address().port;
  leafCandidates.push(`ws://127.0.0.1:${leafPort}/ws/direct`);

  try {
    await assert.rejects(
      () => connectWebSocket(`ws://127.0.0.1:${leafPort}/ws/direct`, { headers: { "X-Astra-Ticket": "fake" } }),
      /401/
    );

    const propagated = await waitUntil(async () => {
      const res = await rpc(rootUrl, "r-tok", "tools/call", { name: "list_projects", arguments: {} });
      return (JSON.parse(res.body.result.content[0].text) || []).some((p) => p.project === "branch/leaf/leaf-app" && p.online);
    });
    assert.equal(propagated, true);

    const bigCall = (
      await rpc(rootUrl, "r-tok", "tools/call", {
        name: "run_code",
        arguments: {
          project: "branch/leaf/leaf-app",
          code: 'return { payload: "AstraGeminiLine-0123456789\\n".repeat(600) };'
        }
      })
    ).body.result.structuredContent;
    assert.equal(bigCall.ok, true, bigCall.error);
    assert.ok(bigCall.result.payload.length > 10000);

    const status = rootServer.tree.getTreeStatus();
    assert.equal(status.directTunnels.length, 1);
    assert.equal(status.directStats.directCalls, 1);
    assert.equal(status.directStats.relayCalls, 0);

    await t.test("direct queue timeout never replays a write through the relay", async () => {
      const busy = rpc(`http://127.0.0.1:${leafPort}`, "l-tok", "tools/call", {
        name: "run_code",
        arguments: {
          project: "leaf-app",
          code: 'fs.writeFileSync(path.join(cwd, "busy"), ""); await delay(5500); return "done";'
        }
      });
      assert.ok(await waitUntil(() => fs.existsSync(path.join(leafRepo, "busy"))));
      const controller = new AbortController();
      const write = {
        name: "run_code",
        arguments: {
          project: "branch/leaf/leaf-app",
          code: 'fs.writeFileSync(path.join(cwd, "replayed"), ""); return "replayed";'
        }
      };
      const reply = await rpc(rootUrl, "r-tok", "tools/call", write);
      const cancelled = rpc(rootUrl, "r-tok", "tools/call", write, controller.signal);
      assert.ok(await waitUntil(() => rootServer.tree.getTreeStatus().directStats.directCalls === 3));
      controller.abort();
      await assert.rejects(cancelled, { name: "AbortError" });
      assert.equal((await busy).body.result.isError, false);
      const drained = await rpc(rootUrl, "r-tok", "tools/call", {
        name: "run_code",
        arguments: { project: "branch/leaf/leaf-app", code: 'return "drained";' }
      });
      assert.equal(drained.body.result.isError, false);
      assert.equal(fs.existsSync(path.join(leafRepo, "replayed")), false);
      assert.equal(reply.body.result.isError, true);
      assert.match(reply.body.result.content[0].text, /timeout|timed out/i);
      const after = rootServer.tree.getTreeStatus();
      assert.equal(after.directStats.directCalls, 4);
      assert.equal(after.directStats.relayCalls, 0);
      assert.equal(after.directStats.directFallbacks, 0);
      assert.equal(after.directTunnels.length, 1);
    });
  } finally {
    await Promise.all([leafServer, branchServer, rootServer].map(closeServer));
    fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("Astra Gemini 3-tier Automatic Relay Fallback and queued write cancellation after HTTP disconnect", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-fallback-"));
  const leafRepo = path.join(tmpBase, "leaf-repo");
  initTempProjectDir(leafRepo);
  const fakeDoro = createFakeDoroBin(path.join(tmpBase, "bin"), { dialect: "cap" });

  const rootDir = makeTempBridgeRoot(tmpBase, "root");
  const branchDir = makeTempBridgeRoot(tmpBase, "branch");
  const leafDir = makeTempBridgeRoot(tmpBase, "leaf");

  fs.writeFileSync(path.join(rootDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(path.join(branchDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(
    path.join(leafDir, "projects.json"),
    JSON.stringify({ "leaf-app": { root: leafRepo, mode: "direct" } }, null, 2),
    "utf8"
  );

  const rootServer = createBridgeServer({
    bridgeRoot: rootDir,
    nodeId: "root",
    doroBin: fakeDoro,
    authMode: "bearer",
    authToken: "r-tok",
    joinToken: "r-join",
    directTimeoutMs: 400
  });
  await listenOn(rootServer);
  const rootPort = rootServer.address().port;
  const rootUrl = `http://127.0.0.1:${rootPort}`;

  const branchServer = createBridgeServer({
    bridgeRoot: branchDir,
    nodeId: "branch",
    doroBin: fakeDoro,
    authMode: "bearer",
    authToken: "b-tok",
    joinToken: "b-join",
    upstream: { enabled: true, url: `ws://127.0.0.1:${rootPort}/ws/tree`, token: "r-join" }
  });
  await listenOn(branchServer);
  const branchPort = branchServer.address().port;

  const leafServer = createBridgeServer({
    bridgeRoot: leafDir,
    nodeId: "leaf",
    doroBin: fakeDoro,
    authMode: "bearer",
    authToken: "l-tok",
    joinToken: "l-join",
    directCandidates: ["ws://127.0.0.1:1/ws/direct"],
    upstream: { enabled: true, url: `ws://127.0.0.1:${branchPort}/ws/tree`, token: "b-join" }
  });
  await listenOn(leafServer);

  try {
    const propagated = await waitUntil(async () => {
      const res = await rpc(rootUrl, "r-tok", "tools/call", { name: "list_projects", arguments: {} });
      return (JSON.parse(res.body.result.content[0].text) || []).some((p) => p.project === "branch/leaf/leaf-app" && p.online);
    });
    assert.equal(propagated, true);

    const first = (
      await rpc(rootUrl, "r-tok", "tools/call", {
        name: "run_code",
        arguments: { project: "branch/leaf/leaf-app", code: 'return { ok: true, file: fs.existsSync(path.join(cwd, "app.js")) };' }
      })
    ).body.result.structuredContent;
    assert.equal(first.ok, true);
    assert.equal(first.result.file, true);

    const status = rootServer.tree.getTreeStatus();
    assert.equal(status.directTunnels.length, 0);
    assert.equal(status.directStats.directFallbacks, 1);
    assert.equal(status.directStats.relayCalls, 1);

    const leafUrl = `http://127.0.0.1:${leafServer.address().port}`;
    const busy = rpc(leafUrl, "l-tok", "tools/call", {
      name: "run_code",
      arguments: {
        project: "leaf-app",
        code: 'fs.writeFileSync(path.join(cwd, "busy"), ""); while (!fs.existsSync(path.join(cwd, "release"))) await delay(10); return "released";',
        timeout_ms: 8000
      }
    });
    try {
      assert.ok(await waitUntil(() => fs.existsSync(path.join(leafRepo, "busy"))));
      const controller = new AbortController();
      const request = rpc(
        rootUrl,
        "r-tok",
        "tools/call",
        {
          name: "run_code",
          arguments: {
            project: "branch/leaf/leaf-app",
            code: 'fs.appendFileSync(path.join(cwd, "effects"), "cancelled"); return "cancelled";'
          }
        },
        controller.signal
      );
      assert.ok(await waitUntil(() => branchServer.tree.getTreeStatus().directStats.relayCalls === 2));
      controller.abort();
      await assert.rejects(request, { name: "AbortError" });
      await new Promise((resolve) => setTimeout(resolve, 150));
    } finally {
      fs.writeFileSync(path.join(leafRepo, "release"), "");
      assert.equal((await busy).body.result.isError, false);
    }
    const next = await rpc(rootUrl, "r-tok", "tools/call", {
      name: "run_code",
      arguments: {
        project: "branch/leaf/leaf-app",
        code: 'fs.appendFileSync(path.join(cwd, "effects"), "next"); return "next";'
      }
    });
    assert.equal(next.body.result.isError, false);
    assert.equal(fs.readFileSync(path.join(leafRepo, "effects"), "utf8"), "next");
  } finally {
    await Promise.all([leafServer, branchServer, rootServer].map(closeServer));
    fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("Astra Gemini token split: join token vs client token isolation", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-tokens-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "n1",
    authMode: "bearer",
    authToken: "client-tok",
    joinToken: "join-tok"
  });
  await listenOn(server);
  const { port } = server.address();

  try {
    const mcpRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer join-tok" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    });
    assert.equal(mcpRes.status, 401);
    const wwwAuth = mcpRes.headers.get("www-authenticate") || "";
    assert.equal(wwwAuth, `Bearer resource_metadata="http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp"`);

    await assert.rejects(
      () => connectWebSocket(`ws://127.0.0.1:${port}/ws/tree`, { headers: { Authorization: "Bearer client-tok" } }),
      /401/
    );

    const ws = await connectWebSocket(`ws://127.0.0.1:${port}/ws/tree`, {
      headers: { Authorization: "Bearer join-tok" }
    });
    ws.close(1000);
  } finally {
    await closeServer(server);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Astra Gemini nodeId TOFU binding: hijack rejected, admin reset allows re-bind", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-tofu-"));
  const kidRepo = path.join(tmpBase, "kid-repo");
  initTempProjectDir(kidRepo);
  const fakeDoro = createFakeDoroBin(path.join(tmpBase, "bin"), { dialect: "cap" });
  const parentDir = makeTempBridgeRoot(tmpBase, "parent");
  const childDir = makeTempBridgeRoot(tmpBase, "child");
  fs.writeFileSync(path.join(parentDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(
    path.join(childDir, "projects.json"),
    JSON.stringify({ "kid-app": { root: kidRepo, mode: "direct" } }),
    "utf8"
  );

  const parent = createBridgeServer({
    bridgeRoot: parentDir,
    nodeId: "parent",
    doroBin: fakeDoro,
    authMode: "bearer",
    authToken: "p-tok",
    joinToken: "p-join"
  });
  await listenOn(parent);
  const parentPort = parent.address().port;
  const parentUrl = `http://127.0.0.1:${parentPort}`;

  const child = createBridgeServer({
    bridgeRoot: childDir,
    nodeId: "kid",
    doroBin: fakeDoro,
    authMode: "bearer",
    authToken: "k-tok",
    joinToken: "k-join",
    upstream: { enabled: true, url: `ws://127.0.0.1:${parentPort}/ws/tree`, token: "p-join" }
  });
  await listenOn(child);

  const kidOnline = () => (parent.tree.getTreeStatus().children || []).some((c) => c.nodeId === "kid" && c.online);

  try {
    assert.equal(await waitUntil(kidOnline), true);

    const evil = await connectWebSocket(`ws://127.0.0.1:${parentPort}/ws/tree`, {
      headers: { Authorization: "Bearer p-join" }
    });
    const closeCode = await new Promise((resolve) => {
      evil.on("close", (code) => resolve(code));
      evil.sendJson({ type: "node/register", nodeId: "kid", nodeSecret: "f".repeat(64), protocolVersion: PROTOCOL_VERSION, projects: [] });
    });
    assert.equal(closeCode, 1008);
    assert.equal(kidOnline(), true);

    const runRes = (
      await rpc(parentUrl, "p-tok", "tools/call", {
        name: "run_code",
        arguments: { project: "kid/kid-app", code: 'return fs.existsSync(path.join(cwd, "app.js"));' }
      })
    ).body.result.structuredContent;
    assert.equal(runRes.ok, true);
    assert.equal(runRes.result, true);

    const del = await fetch(`${parentUrl}/api/tree/children/kid`, {
      method: "DELETE",
      headers: { "X-Astra-Admin": "p-tok" }
    }).then((r) => r.json());
    assert.equal(del.ok, true);
    assert.equal(await waitUntil(kidOnline, 6000), true);
  } finally {
    await Promise.all([child, parent].map(closeServer));
    fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("Astra Gemini MCP auth: Bearer works, unauthenticated /mcp advertises resource_metadata, well-known metadata served", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-mcpauth-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "n1",
    authMode: "bearer",
    authToken: "client-tok",
    joinToken: "join-tok"
  });
  await listenOn(server);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const expectedChallenge = `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`;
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

    for (const p of [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/openid-configuration"
    ]) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, `${p} should be 200, got ${r.status}`);
      const json = await r.json();
      if (json.resource) assert.equal(json.resource, `${base}/mcp`);
      else assert.equal(json.issuer, base);
    }

    const ok = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer client-tok" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })
    });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).result.serverInfo.name, "astra-gemini");
  } finally {
    await closeServer(server);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Gemini schema & protocol hygiene: version echo, instructions, 2-tool explicit schemas, array structuredContent omission", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-gemini-schema-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "schema",
    authMode: "bearer",
    authToken: "schema-tok"
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const init = await rpc(base, "schema-tok", "initialize", { protocolVersion: "2025-06-18" });
    assert.equal(init.status, 200);
    assert.equal(init.body.result.protocolVersion, "2025-06-18");
    assert.equal(init.body.result.serverInfo.name, "astra-gemini");
    assert.match(init.body.result.instructions, /list_projects/);
    assert.match(init.body.result.instructions, /run_code/);

    const initDefault = await rpc(base, "schema-tok", "initialize", {});
    assert.equal(initDefault.body.result.protocolVersion, "2025-11-25");

    const initFuture = await rpc(base, "schema-tok", "initialize", { protocolVersion: "2026-09-01" });
    assert.equal(initFuture.body.result.protocolVersion, "2026-09-01");

    const postMcp = (payload, extraHeaders = {}) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer schema-tok", ...extraHeaders },
        body: JSON.stringify(payload)
      });

    // LocalMCP transport never rejects newer MCP-Protocol-Version headers
    const futureHeader = await postMcp(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { "MCP-Protocol-Version": "2026-09-01" }
    );
    assert.equal(futureHeader.status, 200);
    assert.equal((await futureHeader.json()).result.tools.length, 2);

    const listed = await rpc(base, "schema-tok", "tools/list");
    assert.equal(listed.status, 200);
    const tools = listed.body.result.tools || [];
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["list_projects", "run_code"]
    );
    const runCode = tools.find((tool) => tool.name === "run_code");
    assert.equal(runCode.annotations.destructiveHint, true);
    assert.equal(runCode.annotations.openWorldHint, true);

    const problems = [];
    const walk = (node, at) => {
      if (Array.isArray(node)) {
        node.forEach((item, i) => walk(item, `${at}[${i}]`));
        return;
      }
      if (!node || typeof node !== "object") return;
      if (node.type === "object" && !Object.prototype.hasOwnProperty.call(node, "properties")) {
        problems.push(`${at}: bare object`);
      }
      for (const key of ["$ref", "$defs"]) {
        if (Object.prototype.hasOwnProperty.call(node, key)) problems.push(`${at}: ${key}`);
      }
      for (const [k, v] of Object.entries(node)) walk(v, `${at}.${k}`);
    };
    for (const tool of tools) walk(tool.inputSchema, tool.name);
    assert.deepEqual(problems, []);

    const projects = await rpc(base, "schema-tok", "tools/call", { name: "list_projects", arguments: {} });
    assert.equal(projects.status, 200);
    assert.equal(Object.prototype.hasOwnProperty.call(projects.body.result, "structuredContent"), false);
    assert.equal(Array.isArray(JSON.parse(projects.body.result.content[0].text)), true);

    const notif = await postMcp({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notif.status, 202);
    assert.equal(await notif.text(), "");
  } finally {
    await closeServer(server);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Capability URL /mcp/<secret>: no-header access, CORS *, method hygiene, disable switch and rotation isolation", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-capurl-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");
  const initialSecret = "b".repeat(64);
  fs.writeFileSync(path.join(bridgeState, "mcp-path.txt"), initialSecret, "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "cap",
    authMode: "bearer",
    authToken: "client-tok",
    mcpPathToken: initialSecret,
    geminiFetch: async () => new Response(null, { status: 503 }),
    publicUrl: "https://astra.example.com"
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const initPayload = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } };
  const postCap = (secret, payload = initPayload, extraHeaders = {}) =>
    fetch(`${base}/mcp/${encodeURIComponent(secret)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...extraHeaders },
      body: JSON.stringify(payload)
    });

  try {
    const st0 = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "client-tok" } }).then((r) => r.json());
    assert.equal(st0.mcpPathToken, initialSecret);
    assert.equal(st0.mcpPathEnabled, true);
    assert.equal(st0.rotatable.mcpPath, true);
    assert.equal(st0.publicGeminiMcpUrl, null);
    assert.equal(st0.geminiStages.reachable, false);

    const ok = await postCap(initialSecret);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("access-control-allow-origin"), "*");
    assert.equal((await ok.json()).result.serverInfo.name, "astra-gemini");

    const wrong = await postCap("c".repeat(64));
    assert.equal(wrong.status, 404);
    assert.equal(wrong.headers.get("www-authenticate"), null);
    await wrong.text();

    const opt = await fetch(`${base}/mcp/${initialSecret}`, { method: "OPTIONS" });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get("allow"), "GET, HEAD, POST, DELETE, OPTIONS");
    assert.equal(opt.headers.get("access-control-allow-origin"), "*");

    // LocalMCP transport allows arbitrary Origin with CORS * (never 403s browser/proxy MCP clients)
    const anyOrigin = await postCap(initialSecret, initPayload, { Origin: "https://client.example.com" });
    assert.equal(anyOrigin.status, 200);
    assert.equal(anyOrigin.headers.get("access-control-allow-origin"), "*");
    await anyOrigin.text();

    const wrongOrigin = await postCap("c".repeat(64), initPayload, { Origin: "https://client.example.com" });
    assert.equal(wrongOrigin.status, 404);
    await wrongOrigin.text();

    const get = await fetch(`${base}/mcp/${initialSecret}`);
    assert.equal(get.status, 200);
    assert.equal(await get.text(), "ready");

    const wrongGet = await fetch(`${base}/mcp/${"c".repeat(64)}`);
    assert.equal(wrongGet.status, 404);
    await wrongGet.text();

    const notif = await postCap(initialSecret, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notif.status, 202);
    assert.equal(await notif.text(), "");

    const off = await adminPost(base, "/api/settings", { mcpPathEnabled: false }, "client-tok");
    assert.equal(off.status, 200);
    assert.equal((await postCap(initialSecret)).status, 404);
    const on = await adminPost(base, "/api/settings", { mcpPathEnabled: true }, "client-tok");
    assert.equal(on.status, 200);
    assert.equal((await postCap(initialSecret)).status, 200);

    const rotated = await adminPost(base, "/api/secrets/rotate", { kind: "mcpPath" }, "client-tok");
    assert.equal(rotated.status, 200);
    const newSecret = rotated.body.value;
    assert.match(newSecret, /^[0-9a-f]{64}$/);
    assert.notEqual(newSecret, initialSecret);
    assert.equal(fs.readFileSync(path.join(bridgeState, "mcp-path.txt"), "utf8"), newSecret);
    assert.equal((await postCap(initialSecret)).status, 404);
    assert.equal((await postCap(newSecret)).status, 200);
    assert.equal((await rpc(base, "client-tok", "tools/list")).status, 200);
  } finally {
    await closeServer(server);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("MCP secret-key query/header auth and Gemini URL token encoding edge cases", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-mcpedge-"));
  const initPayload = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } };
  const makeBridge = (name) => {
    const dir = makeTempBridgeRoot(tmpBase, name);
    fs.writeFileSync(path.join(dir, "projects.json"), "{}", "utf8");
    return dir;
  };
  const postInit = (url, headers = {}) =>
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(initPayload)
    });

  try {
    {
      const bridgeState = makeBridge("query-secret");
      const capSecret = "q".repeat(64);
      const server = createBridgeServer({
        bridgeRoot: bridgeState,
        nodeId: "qsec",
        authMode: "bearer",
        authToken: "custom-tok",
        mcpPathToken: capSecret
      });
      await listenOn(server);
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        // Long-lived Bearer authToken must not be accepted in URL query strings.
        const authViaQuery = await postInit(`${base}/mcp?secret-key=custom-tok`);
        assert.equal(authViaQuery.status, 401);
        await authViaQuery.text();

        // Dedicated mcpPathToken works in ?secret-key=, while authToken works via x-secret-key header.
        const capViaQuery = await postInit(`${base}/mcp?secret-key=${capSecret}`);
        assert.equal(capViaQuery.status, 200);
        assert.equal((await capViaQuery.json()).result.serverInfo.name, "astra-gemini");

        const viaHeader = await postInit(`${base}/mcp`, { "x-secret-key": "custom-tok" });
        assert.equal(viaHeader.status, 200);
        assert.equal((await viaHeader.json()).result.serverInfo.name, "astra-gemini");

        const badQuery = await postInit(`${base}/mcp?secret-key=wrong-tok`);
        assert.equal(badQuery.status, 401);
        await badQuery.text();
      } finally {
        await closeServer(server);
      }
    }

    {
      const bridgeState = makeBridge("short-token");
      const server = createBridgeServer({
        bridgeRoot: bridgeState,
        nodeId: "short",
        authMode: "bearer",
        authToken: "short-tok",
        mcpPathToken: "short",
        publicUrl: "https://short.example.com"
      });
      await listenOn(server);
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const status = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "short-tok" } }).then((r) => r.json());
        assert.equal(status.publicGeminiMcpUrl, null);
        const res = await postInit(`${base}/mcp/short`);
        assert.equal(res.status, 404);
        await res.text();
      } finally {
        await closeServer(server);
      }
    }

    {
      const bridgeState = makeBridge("special-token");
      const specialToken = "x".repeat(40) + "a/b?c%d";
      const server = createBridgeServer({
        bridgeRoot: bridgeState,
        nodeId: "special",
        authMode: "bearer",
        authToken: "special-tok",
        mcpPathToken: specialToken,
        geminiFetch: (url, init) => fetch(base + new URL(url).pathname, init),
        publicUrl: "https://special.example.com"
      });
      await listenOn(server);
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        let status;
        for (let i = 0; i < 50; i++) {
          status = await fetch(base + "/api/status", { headers: { "X-Astra-Admin": "special-tok" } }).then((r) => r.json());
          if (status.publicGeminiMcpUrl) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const encodedToken = encodeURIComponent(specialToken);
        assert.equal(status.publicGeminiMcpUrl, `https://special.example.com/mcp/${encodedToken}`);
        const res = await postInit(`${base}/mcp/${encodedToken}`);
        assert.equal(res.status, 200);
        assert.equal((await res.json()).result.serverInfo.name, "astra-gemini");
      } finally {
        await closeServer(server);
      }
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Astra Gemini public console: opt-in Host/Origin gating + admin lockout", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-pubcon-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  const projectsConfig = path.join(bridgeState, "projects.json");
  fs.writeFileSync(projectsConfig, "{}", "utf8");

  const token = "pubcon-tok";
  const pub = "https://astra.example.com";
  const pubHost = "astra.example.com";

  const raw = (port, p, method, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port, path: p, method, headers }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") })
        );
      });
      req.on("error", reject);
      req.end();
    });
  const pubGet = (port, p, extra = {}) =>
    raw(port, p, "GET", { host: pubHost, "x-forwarded-for": "1.2.3.4", ...extra });
  const pubGetJson = async (port, p, extra = {}) => {
    const r = await pubGet(port, p, extra);
    return { status: r.status, headers: r.headers, json: JSON.parse(r.body) };
  };

  const offServer = createBridgeServer({
    bridgeRoot: bridgeState,
    projectsConfigPath: projectsConfig,
    nodeId: "o",
    authMode: "bearer",
    authToken: token,
    publicUrl: pub,
    publicConsole: false
  });
  await listenOn(offServer);
  const offPort = offServer.address().port;
  try {
    const res = await pubGet(offPort, "/api/status", { "x-astra-admin": token });
    assert.equal(res.status, 403);
  } finally {
    await closeServer(offServer);
  }

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    projectsConfigPath: projectsConfig,
    nodeId: "o",
    authMode: "bearer",
    authToken: token,
    publicUrl: pub,
    publicConsole: true
  });
  await listenOn(server);
  const { port } = server.address();

  try {
    const ok = await pubGetJson(port, "/api/status", { "x-astra-admin": token });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.publicConsole, true);
    assert.equal(ok.json.publicMcpUrl, `${pub}/mcp`);

    const badHost = await raw(port, "/api/status", "GET", {
      host: "evil.example.com",
      "x-forwarded-for": "1.2.3.4",
      "x-astra-admin": token
    });
    assert.equal(badHost.status, 403);
    const badOrigin = await pubGet(port, "/api/status", { origin: "https://evil.example.com", "x-astra-admin": token });
    assert.equal(badOrigin.status, 403);
    const goodOrigin = await pubGet(port, "/api/status", { origin: pub, "x-astra-admin": token });
    assert.equal(goodOrigin.status, 200);
    const crossSite = await pubGet(port, "/api/status", { "sec-fetch-site": "cross-site", "x-astra-admin": token });
    assert.equal(crossSite.status, 403);

    const remote = await raw(port, "/remote/x/mcp", "POST", {
      host: pubHost,
      "x-forwarded-for": "1.2.3.4",
      "x-astra-admin": token
    });
    assert.equal(remote.status, 403);

    const ui = await pubGet(port, "/ui");
    assert.equal(ui.status, 200);
    assert.equal(ui.headers["x-frame-options"], "DENY");
    assert.equal(ui.headers["referrer-policy"], "no-referrer");
    assert.match(ui.headers["content-security-policy"], /frame-ancestors 'none'/);

    const noKey = await pubGetJson(port, "/api/status");
    assert.equal(noKey.status, 401);
    for (let i = 0; i < 10; i++) {
      const r = await pubGet(port, "/api/status", { "x-astra-admin": "wrong" });
      assert.equal(r.status, 401);
    }
    const stillOk = await pubGet(port, "/api/status", { "x-astra-admin": token });
    assert.equal(stillOk.status, 200);
    const eleventh = await pubGet(port, "/api/status", { "x-astra-admin": "wrong" });
    assert.equal(eleventh.status, 401);
    const locked = await pubGetJson(port, "/api/status", { "x-astra-admin": token });
    assert.equal(locked.status, 429);
    assert.equal(locked.json.code, "admin_locked");
    const localOk = await raw(port, "/api/status", "GET", { "x-astra-admin": token });
    assert.equal(localOk.status, 200);
  } finally {
    await closeServer(server);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("docker settings-init: env seeds nodeId/upstream on first boot only, LAN flags forced off", () => {
  const script = path.join(REPO_ROOT, "docker", "settings-init.mjs");
  const runInit = (dir, env = {}) =>
    spawnSync(process.execPath, [script], {
      env: { ...process.env, ASTRA_BRIDGE_ROOT: dir, ...env },
      encoding: "utf8"
    });

  const d = fs.mkdtempSync(path.join(os.tmpdir(), "astra-si1-"));
  try {
    const r1 = runInit(d, {
      ASTRA_NODE_ID: "seeded-node",
      ASTRA_UPSTREAM_URL: "wss://up.example.com/ws/tree",
      ASTRA_UPSTREAM_TOKEN: "up-tok",
      ASTRA_PUBLIC_URL: "https://pub.example.com"
    });
    assert.equal(r1.status, 0, r1.stderr);
    const s1 = JSON.parse(fs.readFileSync(path.join(d, "settings.json"), "utf8"));
    assert.equal(s1.nodeId, "seeded-node");
    assert.equal(s1.upstream.enabled, true);
    assert.equal(s1.upstream.url, "wss://up.example.com/ws/tree");
    assert.equal(s1.upstream.token, "up-tok");
    assert.equal(s1.advertiseLan, false);
    assert.equal(s1.p2p.upnp, false);
    assert.equal(s1.publicUrl, "");

    const s2in = { ...s1, nodeId: "console-renamed", publicUrl: "https://console.example.com" };
    fs.writeFileSync(path.join(d, "settings.json"), JSON.stringify(s2in), "utf8");
    const r2 = runInit(d, {
      ASTRA_NODE_ID: "other-node",
      ASTRA_UPSTREAM_URL: "wss://other.example.com/ws/tree"
    });
    assert.equal(r2.status, 0, r2.stderr);
    const s2 = JSON.parse(fs.readFileSync(path.join(d, "settings.json"), "utf8"));
    assert.equal(s2.nodeId, "console-renamed");
    assert.equal(s2.publicUrl, "https://console.example.com");
    assert.equal(s2.upstream.url, "wss://up.example.com/ws/tree");
    assert.equal(s2.advertiseLan, false);
    assert.equal(s2.p2p.upnp, false);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("Astra Gemini keepalive: parent sweeps dead children, child reconnects on silent upstream", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-keepalive-"));
  const parentDir = makeTempBridgeRoot(tmpBase, "parent");
  const leafDir = makeTempBridgeRoot(tmpBase, "leaf");
  fs.writeFileSync(path.join(parentDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(path.join(leafDir, "projects.json"), "{}", "utf8");

  const parent = createBridgeServer({
    bridgeRoot: parentDir,
    nodeId: "p",
    authMode: "bearer",
    authToken: "t",
    joinToken: "j",
    heartbeatIntervalMs: 200
  });
  await listenOn(parent);
  const parentPort = parent.address().port;

  const silentSockets = [];
  const silent = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  silent.on("upgrade", (req, socket, head) => {
    const w = acceptWebSocketUpgrade(req, socket, head);
    if (!w) return;
    silentSockets.push(w);
    w.on("message", () => {});
    w.on("close", () => {});
    w.on("error", () => {});
  });
  await listenOn(silent);
  const silentPort = silent.address().port;

  const leaf = createBridgeServer({
    bridgeRoot: leafDir,
    nodeId: "leaf",
    authMode: "bearer",
    authToken: "lt",
    joinToken: "lj",
    heartbeatIntervalMs: 200,
    upstream: { enabled: true, url: `ws://127.0.0.1:${silentPort}/ws/tree`, token: "x" }
  });
  await listenOn(leaf);

  try {
    const ghost = await connectWebSocket(`ws://127.0.0.1:${parentPort}/ws/tree`, {
      headers: { Authorization: "Bearer j" }
    });
    ghost.sendJson({ type: "node/register", nodeId: "ghost", nodeSecret: "a".repeat(64), protocolVersion: PROTOCOL_VERSION, projects: [] });
    const ghostOnline = () => (parent.tree.getTreeStatus().children || []).some((c) => c.nodeId === "ghost" && c.online);
    assert.equal(await waitUntil(ghostOnline), true);

    const ghostClosed = new Promise((resolve) => ghost.on("close", (code) => resolve(code)));
    assert.equal(await Promise.race([ghostClosed, new Promise((r) => setTimeout(() => r(0), 3000))]), 1006);
    const ghostGone = () => (parent.tree.getTreeStatus().children || []).some((c) => c.nodeId === "ghost" && !c.online);
    assert.equal(await waitUntil(ghostGone), true);

    assert.equal(await waitUntil(() => silentSockets.length >= 2, 8000), true);
  } finally {
    await closeServer(leaf);
    for (const w of silentSockets) w.terminate?.();
    silent.closeAllConnections?.();
    await closeServer(silent);
    await closeServer(parent);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Astra Gemini relay timeout: relayed run_code uses timeout_ms + hop grace", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-relayto-"));
  const leafRepo = path.join(tmpBase, "leaf-repo");
  initTempProjectDir(leafRepo);
  const fakeDoro = createFakeDoroBin(path.join(tmpBase, "bin"), { dialect: "cap" });

  const rootDir = makeTempBridgeRoot(tmpBase, "root");
  const branchDir = makeTempBridgeRoot(tmpBase, "branch");
  const leafDir = makeTempBridgeRoot(tmpBase, "leaf");

  fs.writeFileSync(path.join(rootDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(path.join(branchDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(
    path.join(leafDir, "projects.json"),
    JSON.stringify({ "leaf-app": { root: leafRepo, mode: "direct" } }, null, 2),
    "utf8"
  );

  const rootServer = createBridgeServer({
    bridgeRoot: rootDir,
    nodeId: "root",
    doroBin: fakeDoro,
    authMode: "bearer",
    authToken: "r-tok",
    joinToken: "r-join",
    relayBaseTimeoutMs: 500,
    directEnabled: false
  });
  await listenOn(rootServer);
  const rootPort = rootServer.address().port;
  const rootUrl = `http://127.0.0.1:${rootPort}`;

  const branchServer = createBridgeServer({
    bridgeRoot: branchDir,
    nodeId: "branch",
    doroBin: fakeDoro,
    authMode: "bearer",
    authToken: "b-tok",
    joinToken: "b-join",
    upstream: { enabled: true, url: `ws://127.0.0.1:${rootPort}/ws/tree`, token: "r-join" }
  });
  await listenOn(branchServer);
  const branchPort = branchServer.address().port;

  const leafServer = createBridgeServer({
    bridgeRoot: leafDir,
    nodeId: "leaf",
    doroBin: fakeDoro,
    authMode: "bearer",
    authToken: "l-tok",
    joinToken: "l-join",
    upstream: { enabled: true, url: `ws://127.0.0.1:${branchPort}/ws/tree`, token: "b-join" }
  });
  await listenOn(leafServer);

  try {
    const propagated = await waitUntil(async () => {
      const res = await rpc(rootUrl, "r-tok", "tools/call", { name: "list_projects", arguments: {} });
      return (JSON.parse(res.body.result.content[0].text) || []).some((p) => p.project === "branch/leaf/leaf-app" && p.online);
    });
    assert.equal(propagated, true);

    const res = (
      await rpc(rootUrl, "r-tok", "tools/call", {
        name: "run_code",
        arguments: {
          project: "branch/leaf/leaf-app",
          timeout_ms: 5000,
          code: 'await delay(1500); return "ok-slept";'
        }
      })
    ).body.result.structuredContent;
    assert.equal(res.ok, true, res.error);
    assert.equal(res.result, "ok-slept");
    assert.ok(rootServer.tree.getTreeStatus().directStats.relayCalls >= 1);
  } finally {
    await Promise.all([leafServer, branchServer, rootServer].map(closeServer));
    fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("Astra Gemini protocol handshake: version mismatch closed 1008, no auto-reconnect", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-proto-"));
  const parentDir = makeTempBridgeRoot(tmpBase, "parent");
  const childDir = makeTempBridgeRoot(tmpBase, "child");
  fs.writeFileSync(path.join(parentDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(path.join(childDir, "projects.json"), "{}", "utf8");

  const parent = createBridgeServer({
    bridgeRoot: parentDir,
    nodeId: "root",
    authMode: "bearer",
    authToken: "pt",
    joinToken: "pj"
  });
  await listenOn(parent);
  const parentPort = parent.address().port;
  const parentUrl = `http://127.0.0.1:${parentPort}`;

  const child = createBridgeServer({
    bridgeRoot: childDir,
    nodeId: "v99",
    authMode: "bearer",
    authToken: "ct",
    joinToken: "cj",
    protocolVersion: 99,
    upstream: { enabled: true, url: `ws://127.0.0.1:${parentPort}/ws/tree`, token: "pj" }
  });
  await listenOn(child);

  try {
    assert.equal(await waitUntil(() => /mismatch/i.test(child.tree.getTreeStatus().upstream.lastError || ""), 5000), true);
    const up = child.tree.getTreeStatus().upstream;
    assert.equal(up.connected, false);
    assert.match(up.lastError, /protocol version mismatch: parent=1 child=99/);

    await new Promise((r) => setTimeout(r, 3000));
    const st = await fetch(`${parentUrl}/api/status`, { headers: { "X-Astra-Admin": "pt" } }).then((r) => r.json());
    const rejects = (st.logs || []).filter(
      (l) => l.event === "节点被拒" && String(l.detail || "").includes("协议版本不匹配")
    );
    assert.equal(rejects.length, 1);
    assert.ok(!(st.tree.children || []).some((c) => c.nodeId === "v99"));
    assert.equal(child.tree.getTreeStatus().upstream.connected, false);
  } finally {
    await Promise.all([child, parent].map(closeServer));
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Astra Gemini revert: any .. ref rejected and grant API gone", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-badref-"));
  const demoRepo = path.join(tmpBase, "demo-repo");
  initTempProjectDir(demoRepo);
  const bridgeDir = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeDir, "projects.json"), JSON.stringify({ demo: { root: demoRepo, mode: "direct" } }), "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeDir,
    nodeId: "solo",
    authMode: "bearer",
    authToken: "t",
    joinToken: "j"
  });
  await listenOn(server);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    for (const ref of ["../x", "a/../b", "..", "../../x/y"]) {
      const res = (
        await rpc(baseUrl, "t", "tools/call", {
          name: "run_code",
          arguments: { project: ref, code: "return 1;" }
        })
      ).body;
      assert.equal(res.result.isError, true, ref);
      assert.match(res.result.content[0].text, /非法的项目路径/);
    }
    const grant = await fetch(`${baseUrl}/api/tree/children/x/grant`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Astra-Admin": "t" },
      body: JSON.stringify({ canCallTree: true })
    });
    assert.equal(grant.status, 404);
  } finally {
    await closeServer(server);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Astra Gemini nodes.json migration: legacy string bindings upgraded on registration", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-mig-"));
  const rootDir = makeTempBridgeRoot(tmpBase, "root");
  const childDir = makeTempBridgeRoot(tmpBase, "child");
  fs.writeFileSync(path.join(rootDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(path.join(childDir, "projects.json"), "{}", "utf8");

  const nodeSecret = "c".repeat(64);
  fs.writeFileSync(path.join(childDir, "settings.json"), JSON.stringify({ nodeId: "migkid", nodeSecret }), "utf8");
  const secretHash = crypto.createHash("sha256").update(nodeSecret, "utf8").digest("hex");
  fs.writeFileSync(path.join(rootDir, "nodes.json"), JSON.stringify({ migkid: secretHash }), "utf8");

  const root = createBridgeServer({
    bridgeRoot: rootDir,
    nodeId: "root",
    authMode: "bearer",
    authToken: "rt",
    joinToken: "rj",
    heartbeatIntervalMs: 200
  });
  await listenOn(root);
  const rootPort = root.address().port;

  const child = createBridgeServer({
    bridgeRoot: childDir,
    nodeId: "migkid",
    authMode: "bearer",
    authToken: "ct",
    joinToken: "cj",
    heartbeatIntervalMs: 200,
    upstream: { enabled: true, url: `ws://127.0.0.1:${rootPort}/ws/tree`, token: "rj" }
  });
  await listenOn(child);

  try {
    const online = () => (root.tree.getTreeStatus().children || []).some((c) => c.nodeId === "migkid" && c.online);
    assert.equal(await waitUntil(online), true);
    const bindings = JSON.parse(fs.readFileSync(path.join(rootDir, "nodes.json"), "utf8"));
    assert.deepEqual(bindings.migkid, { secretHash });
  } finally {
    await Promise.all([child, root].map(closeServer));
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

async function projectFixture(t, entries) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "astra-projects-"));
  const bridgeRoot = makeTempBridgeRoot(tmp, "bridge");
  const fakeDoro = createFakeDoroBin(path.join(tmp, "bin"), { dialect: "cap" });
  const file = path.join(bridgeRoot, "projects.json");
  const root = path.join(tmp, "repo");
  initTempProjectDir(root);
  const initial = Object.fromEntries(Object.entries(entries).map(([id, entry]) => [id, { root, ...entry }]));
  fs.writeFileSync(file, JSON.stringify(initial));
  let server, url;
  async function restart() {
    if (server) await closeServer(server);
    server = createBridgeServer({ bridgeRoot, projectsConfigPath: file, doroBin: fakeDoro, authMode: "none" });
    await listenOn(server);
    url = "http://127.0.0.1:" + server.address().port;
  }
  t.after(async () => {
    if (server) await closeServer(server);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });
  await restart();
  return {
    file,
    root,
    initial,
    restart,
    get tree() {
      return server.tree;
    },
    status: () => fetch(url + "/api/status").then((res) => res.json()),
    read: () => JSON.parse(fs.readFileSync(file, "utf8")),
    save: (body) =>
      fetch(url + "/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      }),
    call: async (name, args) => (await rpc(url, "", "tools/call", { name, arguments: args })).body.result
  };
}

test("legacy projects require review until mode is explicit and tolerate legacy sdks fields", async (t) => {
  const f = await projectFixture(t, {
    missing: {},
    legacyWildcard: { sdks: "*" },
    granted: { mode: "direct", sdks: ["npm"], allowedScripts: ["test"] }
  });
  const { projects: initialProjects } = await f.status();
  for (const project of ["missing", "legacyWildcard"]) {
    const row = initialProjects.find((p) => p.project === project);
    assert.equal(row.mode, "readonly");
    assert.equal(row.needsPermissionReview, true);
    assert.equal((await f.call("run_code", { project, code: "return 1;" })).isError, true);
  }
  const runGranted = await f.call("run_code", { project: "granted", code: 'return "ok";' });
  assert.equal(runGranted.isError, false);
  assert.equal(runGranted.structuredContent.result, "ok");

  assert.equal((await f.save({ project: "legacyWildcard", intent: "update", mode: "readonly" })).status, 200);
  await f.restart();
  const after = (await f.status()).projects.find((p) => p.project === "legacyWildcard");
  assert.equal(after.mode, "readonly");
  assert.equal(after.needsPermissionReview, undefined);
  assert.equal(Object.hasOwn(f.read().legacyWildcard, "sdks"), false);
});

for (const forwarded of [false, true]) {
  test("project mode grants apply on the next request via " + (forwarded ? "tree" : "local MCP"), async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "astra-grants-"));
    const root = path.join(tmp, "repo");
    initTempProjectDir(root);
    const fakeDoro = createFakeDoroBin(path.join(tmp, "bin"), { dialect: "cap" });
    const marker = path.join(root, "runs");
    const servers = [];
    t.after(async () => {
      for (const server of servers.reverse()) await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    });
    async function start(nodeId, upstream) {
      const bridgeRoot = makeTempBridgeRoot(tmp, nodeId);
      fs.writeFileSync(path.join(bridgeRoot, "projects.json"), "{}");
      const server = createBridgeServer({
        bridgeRoot,
        nodeId,
        doroBin: fakeDoro,
        authMode: "bearer",
        authToken: "client",
        joinToken: "join",
        upstream
      });
      await listenOn(server);
      servers.push(server);
      return "http://127.0.0.1:" + server.address().port;
    }
    const parent = forwarded && (await start("parent"));
    const target = await start(
      "leaf",
      parent ? { enabled: true, url: parent.replace("http:", "ws:") + "/ws/tree", token: "join" } : undefined
    );
    const project = forwarded ? "leaf/demo" : "demo";
    const call = async (name, args = {}) =>
      (await rpc(parent || target, "client", "tools/call", { name, arguments: { project, ...args } })).body.result;
    async function save(fields, intent = "update") {
      const res = await fetch(target + "/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Astra-Admin": "client" },
        body: JSON.stringify({ intent, project: "demo", ...fields })
      });
      assert.equal(res.status, 200);
    }
    await save({ root }, "create");
    if (parent) {
      assert.ok(
        await waitUntil(async () => {
          const list = await rpc(parent, "client", "tools/call", { name: "list_projects", arguments: {} });
          return JSON.parse(list.body.result.content[0].text).some((p) => p.project === project && p.online);
        })
      );
    }

    const runMarker = () => call("run_code", { code: 'fs.appendFileSync(path.join(cwd, "runs"), "x"); return "ran";' });

    // Default newly created project is readonly
    assert.equal((await runMarker()).isError, true);
    assert.equal(fs.existsSync(marker), false);

    // Promote to direct -> run_code executes immediately
    await save({ mode: "direct" });
    const ok = await runMarker();
    assert.equal(ok.isError, false);
    assert.equal(fs.readFileSync(marker, "utf8"), "x");

    // Demote back to readonly -> run_code blocked and worker reset
    await save({ mode: "readonly" });
    assert.equal((await runMarker()).isError, true);
    assert.equal(fs.readFileSync(marker, "utf8"), "x");

    // Stale expectedPermissions rejected
    const stale = await fetch(target + "/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Astra-Admin": "client" },
      body: JSON.stringify({
        intent: "update",
        project: "demo",
        mode: "direct",
        expectedPermissions: { mode: "direct" }
      })
    });
    assert.equal(stale.status, 400);
  });
}

test("project save preserves deny restrictions on description edit and clears deny on null", async (t) => {
  const f = await projectFixture(t, { demo: { mode: "readonly", deny: ["sample.py"] } });
  const res = await f.save({ project: "demo", description: "edited" });
  assert.equal(res.status, 200);
  await f.restart();
  assert.deepEqual(f.read().demo, { root: f.root, mode: "readonly", deny: ["sample.py"], description: "edited" });
  assert.deepEqual(getProject(f.file, "demo").deny, ["sample.py"]);

  assert.equal((await f.save({ project: "demo", deny: null })).status, 200);
  assert.equal(Object.hasOwn(f.read().demo, "deny"), false);
  assert.deepEqual(getProject(f.file, "demo").deny, []);
});

test("project save rejects stale create and update intents before publishing", async (t) => {
  const f = await projectFixture(t, { demo: { mode: "readonly", deny: ["sample.py"] } });
  const publish = t.mock.method(f.tree, "pushRegistrationToUpstream", () => {});
  const edit = { project: "demo", root: path.dirname(f.root), intent: "update" };
  fs.writeFileSync(f.file, "{}");
  assert.equal((await f.save(edit)).status, 400);
  assert.deepEqual(f.read(), {});
  assert.equal(publish.mock.callCount(), 0);
  const create = { ...f.initial.demo, project: "demo", intent: "create" };
  assert.equal((await f.save(create)).status, 200);
  const saved = f.read();
  assert.equal((await f.save({ ...create, mode: "direct" })).status, 400);
  assert.equal((await f.save({ ...edit, intent: null })).status, 400);
  assert.deepEqual(f.read(), saved);
  assert.equal(publish.mock.callCount(), 1);
  assert.equal((await f.save(edit)).status, 200);
  assert.deepEqual(f.read().demo, { ...saved.demo, root: edit.root });
});

test("project save follows a managed configuration symlink", async (t) => {
  const f = await projectFixture(t, { demo: { mode: "readonly", deny: ["sample.py"] } });
  const target = path.join(f.root, "managed.json");
  fs.renameSync(f.file, target);
  try {
    fs.symlinkSync(path.relative(path.dirname(f.file), target), f.file, "file");
  } catch (err) {
    if (process.platform === "win32" && err.code === "EPERM") return t.skip("Creating file symlinks requires Windows privileges");
    throw err;
  }
  assert.equal((await f.save({ project: "demo", description: "edited" })).status, 200);
  assert.ok(fs.lstatSync(f.file).isSymbolicLink());
  assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")).demo, { ...f.initial.demo, description: "edited" });
});

test("project save rejects invalid input and failed replacements without publishing", async (t) => {
  const f = await projectFixture(t, { demo: { mode: "readonly", description: "before" } });
  const before = fs.readFileSync(f.file);
  const publish = t.mock.method(f.tree, "pushRegistrationToUpstream", () => {});
  for (const patch of [
    { project: ["demo"] },
    { project: "missing" },
    { root: " " },
    { root: false },
    { mode: null },
    { mode: "invalid" },
    { description: 0 },
    { deny: [1] },
    { deny: [""] }
  ]) {
    assert.equal((await f.save({ project: "demo", ...patch })).status, 400, JSON.stringify(patch));
  }
  const dir = path.dirname(f.file);
  const names = fs.readdirSync(dir);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, "renameSync", (from, to) => {
    if (to !== f.file) return rename(from, to);
    throw Object.assign(new Error("replace failed"), { code: "EACCES" });
  });
  const res = await f.save({ project: "demo", description: "after" });
  fault.mock.restore();
  assert.equal(res.ok, false);
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.deepEqual(fs.readdirSync(dir), names);
  assert.equal((await f.status()).projects.find((p) => p.project === "demo").description, "before");
  assert.equal(publish.mock.callCount(), 0);
  assert.equal((await f.save({ project: "demo", description: "retry" })).status, 200);
  assert.equal(publish.mock.callCount(), 1);
  assert.equal(f.read().demo.description, "retry");
});

async function rpcRemote(baseUrl, target, token, method, params = {}) {
  const res = await fetch(`${baseUrl}/remote/${encodeURIComponent(target)}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function remoteStatus(node) {
  const baseUrl = typeof node === "string" ? node : node.baseUrl;
  const headers = node && node.adminKey ? { "X-Astra-Admin": node.adminKey } : {};
  return fetch(`${baseUrl}/api/remote`, { headers }).then((r) => r.json());
}

async function startRemoteNode(
  tmpBase,
  name,
  { rvUrl, rvToken, authToken, joinToken, candidates, windowMs = 800, demoRoot = null, doroBin = "", authMode = "bearer", channelIdleMs, channelPingMs, idleSweepMs }
) {
  const dir = makeTempBridgeRoot(tmpBase, name);
  const projects = demoRoot ? { demo: { root: demoRoot, mode: "direct" } } : {};
  fs.writeFileSync(path.join(dir, "projects.json"), JSON.stringify(projects, null, 2), "utf8");
  const server = createBridgeServer({
    bridgeRoot: dir,
    nodeId: name,
    doroBin,
    authMode,
    authToken,
    joinToken,
    rendezvous: { url: rvUrl, token: rvToken },
    p2pPort: 0,
    p2pCandidates: candidates,
    p2pDirectWindowMs: windowMs,
    channelIdleMs,
    channelPingMs,
    idleSweepMs,
    upnp: false,
    heartbeatIntervalMs: 200
  });
  await listenOn(server);
  return { server, dir, baseUrl: `http://127.0.0.1:${server.address().port}`, adminKey: authToken || "" };
}

async function waitRvConnected(...nodes) {
  for (const n of nodes) {
    const ok = await waitUntil(async () => (await remoteStatus(n)).rendezvous?.connected === true, 8000);
    assert.equal(ok, true, `rendezvous not connected on ${typeof n === "string" ? n : n.baseUrl}`);
  }
}

test("remote identity: ag1- address, self-signed X509 verify, mutual TLS 1.3 channel", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-ident-"));
  const dir = path.join(tmpBase, "bridge");
  fs.mkdirSync(dir, { recursive: true });
  const identity = loadIdentity(dir);
  assert.match(identity.address, /^ag1-[a-z2-7]{32}$/);
  assert.equal(loadIdentity(dir).address, identity.address);
  assert.ok(fs.existsSync(path.join(dir, "identity.json")));

  const x509 = new crypto.X509Certificate(identity.certPem);
  assert.equal(x509.verify(identity.publicKey), true);
  assert.equal(x509.subject.includes(`CN=${identity.address}`), true);

  const server = net.createServer();
  const serverChannels = [];
  server.on("connection", (sock) => {
    serverChannels.push(openChannel({ duplex: sock, role: "server", identity }));
  });
  await listenOn(server);
  const port = server.address().port;

  try {
    const cli = await openChannel({
      duplex: net.connect({ host: "127.0.0.1", port }),
      role: "client",
      identity,
      expectedPeerAddress: identity.address
    });
    const srv = await serverChannels[0];
    assert.equal(cli.peerAddress, identity.address);
    assert.equal(srv.peerAddress, identity.address);
    srv.onRequest(async ({ bodyText }) => ({
      status: 200,
      headers: { "content-type": "application/json" },
      bodyText: JSON.stringify({ ok: true, echo: bodyText })
    }));
    const res = await cli.request({ headers: { authorization: "Bearer x" }, body: '{"a":1}' });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).echo, '{"a":1}');
    cli.close();
    srv.close();

    await assert.rejects(
      openChannel({
        duplex: net.connect({ host: "127.0.0.1", port }),
        role: "client",
        identity,
        expectedPeerAddress: `ag1-${"q".repeat(32)}`
      }),
      /不匹配/
    );

    const certless = new Promise((resolve, reject) => {
      const raw = net.connect({ host: "127.0.0.1", port });
      raw.on("connect", () => {
        const s = tls.connect({
          socket: raw,
          minVersion: "TLSv1.3",
          rejectUnauthorized: false,
          ALPNProtocols: ["astra/1"],
          checkServerIdentity: () => undefined
        });
        s.on("secureConnect", () => resolve(s));
        s.on("error", reject);
      });
      raw.on("error", reject);
    });
    const tlsSock = await certless;
    await assert.rejects(serverChannels[serverChannels.length - 1], /未提供证书/);
    tlsSock.destroy();
  } finally {
    await closeServer(server);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("remote rendezvous: token gate, hello signature, welcome address", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-rv-"));
  const identity = loadIdentity(path.join(tmpBase, "node"));
  const rv = createRendezvousServer({ token: "rvt" });
  await listenOn(rv.server);
  const base = `ws://127.0.0.1:${rv.server.address().port}`;

  try {
    await assert.rejects(
      connectWebSocket(`${base}/rv`, { headers: { authorization: "Bearer wrong" } }),
      /401|Unexpected|failed/i
    );

    const ws = await connectWebSocket(`${base}/rv`, { headers: { authorization: "Bearer rvt" } });
    const welcome = await new Promise((resolve, reject) => {
      ws.on("message", (text) => {
        const msg = JSON.parse(text);
        if (msg.t === "challenge") {
          const sig = crypto.sign(null, Buffer.from(`astra-rv-v1:${msg.nonce}`), identity.privateKey);
          ws.sendJson({
            t: "hello",
            protocolVersion: PROTOCOL_VERSION,
            spki: identity.spkiDer.toString("base64"),
            sig: sig.toString("base64")
          });
        } else if (msg.t === "welcome") {
          resolve(msg);
        }
      });
      ws.on("close", (code, reason) => reject(new Error(`closed ${code} ${reason}`)));
    });
    assert.equal(welcome.address, identity.address);
    assert.equal(typeof welcome.observedIp, "string");
    ws.close(1000, "bye");

    const badSig = await connectWebSocket(`${base}/rv`, { headers: { authorization: "Bearer rvt" } });
    const closeInfo = await new Promise((resolve) => {
      badSig.on("message", (text) => {
        const msg = JSON.parse(text);
        if (msg.t === "challenge") {
          badSig.sendJson({
            t: "hello",
            protocolVersion: PROTOCOL_VERSION,
            spki: identity.spkiDer.toString("base64"),
            sig: crypto.randomBytes(64).toString("base64")
          });
        }
      });
      badSig.on("close", (code, reason) => resolve({ code, reason }));
    });
    assert.equal(closeInfo.code, 1008);
  } finally {
    rv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("remote direct: A proxies /remote/<addr>/mcp to B over P2P mutual TLS", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-direct-"));
  const fakeDoro = createFakeDoroBin(path.join(tmpBase, "bin"), { dialect: "cap" });
  const rv = createRendezvousServer({ token: "rvt" });
  await listenOn(rv.server);
  const rvUrl = `ws://127.0.0.1:${rv.server.address().port}`;
  const rvHttp = `http://127.0.0.1:${rv.server.address().port}`;

  const bRepo = path.join(tmpBase, "b-repo");
  initTempProjectDir(bRepo);
  let aCands = [];
  let bCands = [];
  const A = await startRemoteNode(tmpBase, "nodeA", {
    rvUrl,
    rvToken: "rvt",
    authToken: "tA",
    joinToken: "jA",
    doroBin: fakeDoro,
    candidates: () => aCands
  });
  const B = await startRemoteNode(tmpBase, "nodeB", {
    rvUrl,
    rvToken: "rvt",
    authToken: "tB",
    joinToken: "jB",
    doroBin: fakeDoro,
    candidates: () => bCands,
    demoRoot: bRepo
  });

  try {
    const statA = await remoteStatus(A);
    const statB = await remoteStatus(B);
    aCands = [`127.0.0.1:${statA.p2p.port}`];
    bCands = [`127.0.0.1:${statB.p2p.port}`];
    await waitRvConnected(A, B);

    const list = await rpcRemote(A.baseUrl, statB.address, "tB", "tools/list");
    assert.equal(list.status, 200);
    const names = (list.body.result.tools || []).map((t) => t.name);
    assert.deepEqual(names, ["list_projects", "run_code"]);

    const run = await rpcRemote(A.baseUrl, statB.address, "tB", "tools/call", {
      name: "run_code",
      arguments: { project: "demo", code: 'return fs.readFileSync(path.join(cwd, "app.js"), "utf8");' }
    });
    assert.equal(run.status, 200);
    assert.notEqual(run.body.result.isError, true);
    assert.match(JSON.stringify(run.body.result), /answer = 41/);

    const statA2 = await remoteStatus(A);
    assert.equal(statA2.channels.length >= 1, true);
    assert.equal(statA2.channels[0].mode, "direct");
    assert.equal(statA2.channels[0].peer, statB.address);

    const health = await fetch(`${rvHttp}/health`).then((r) => r.json());
    assert.equal(health.relayedBytes, 0);

    const [p1, p2] = await Promise.all([
      rpcRemote(A.baseUrl, statB.address, "tB", "tools/list"),
      rpcRemote(A.baseUrl, statB.address, "tB", "tools/list")
    ]);
    assert.equal(p1.status, 200);
    assert.equal(p2.status, 200);
    const statA3 = await remoteStatus(A);
    assert.equal(statA3.channels.filter((c) => c.direction === "out" && c.peer === statB.address).length, 1);

    const reverse = await rpcRemote(B.baseUrl, statA.address, "tA", "tools/list");
    assert.equal(reverse.status, 200);
    const statB2 = await remoteStatus(B);
    assert.equal(statB2.channels.filter((c) => c.direction === "out" && c.peer === statA.address).length, 1);

    const bad = await rpcRemote(A.baseUrl, statB.address, "wrong-token", "tools/list");
    assert.equal(bad.status, 401);
  } finally {
    await Promise.all([A.server, B.server].map(closeServer));
    rv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("remote relay fallback: ciphertext-only bytes over rendezvous when direct fails", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-relay-"));
  const captured = [];
  const rv = createRendezvousServer({ token: "rvt", onRelayChunk: (buf) => captured.push(Buffer.from(buf)) });
  await listenOn(rv.server);
  const rvUrl = `ws://127.0.0.1:${rv.server.address().port}`;
  const rvHttp = `http://127.0.0.1:${rv.server.address().port}`;

  const bRepo = path.join(tmpBase, "b-repo");
  initTempProjectDir(bRepo);
  const dead = ["127.0.0.1:9"];
  const A = await startRemoteNode(tmpBase, "nodeA", {
    rvUrl,
    rvToken: "rvt",
    authToken: "tA",
    joinToken: "jA",
    candidates: () => dead,
    windowMs: 600
  });
  const B = await startRemoteNode(tmpBase, "nodeB", {
    rvUrl,
    rvToken: "rvt",
    authToken: "relayTokB-7c9e2f41",
    joinToken: "jB",
    candidates: () => dead,
    windowMs: 600,
    demoRoot: bRepo
  });

  try {
    const statB = await remoteStatus(B);
    await waitRvConnected(A, B);

    const list = await rpcRemote(A.baseUrl, statB.address, "relayTokB-7c9e2f41", "tools/list");
    assert.equal(list.status, 200);

    const statA2 = await remoteStatus(A);
    assert.equal(statA2.channels.length >= 1, true);
    assert.equal(statA2.channels[0].mode, "relay");

    const ok = await waitUntil(async () => {
      const h = await fetch(`${rvHttp}/health`).then((r) => r.json());
      return h.relayedBytes > 0;
    }, 4000);
    assert.equal(ok, true);

    const blob = Buffer.concat(captured).toString("latin1");
    assert.equal(blob.includes("relayTokB-7c9e2f41"), false);
    assert.equal(blob.includes("tools/list"), false);
  } finally {
    await Promise.all([A.server, B.server].map(closeServer));
    rv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("remote aliases, unknown target 404, offline target 502", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-alias-"));
  const rv = createRendezvousServer({ token: "rvt" });
  await listenOn(rv.server);
  const rvUrl = `ws://127.0.0.1:${rv.server.address().port}`;

  const A = await startRemoteNode(tmpBase, "nodeA", {
    rvUrl,
    rvToken: "rvt",
    authToken: "tA",
    joinToken: "jA",
    candidates: () => []
  });
  const B = await startRemoteNode(tmpBase, "nodeB", {
    rvUrl,
    rvToken: "rvt",
    authToken: "tB",
    joinToken: "jB",
    candidates: () => []
  });

  try {
    const statB = await remoteStatus(B);
    await waitRvConnected(A, B);

    const add = await fetch(`${A.baseUrl}/api/remote/aliases`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Astra-Admin": "tA" },
      body: JSON.stringify({ alias: "bb", address: statB.address })
    }).then((r) => r.json());
    assert.equal(add.ok, true);
    assert.equal(add.remotes.bb, statB.address);

    const list = await rpcRemote(A.baseUrl, "bb", "tB", "tools/list");
    assert.equal(list.status, 200);

    const unknown = await rpcRemote(A.baseUrl, "nosuch", "tB", "tools/list");
    assert.equal(unknown.status, 404);

    const offline = await rpcRemote(A.baseUrl, `ag1-${"a".repeat(32)}`, "tB", "tools/list");
    assert.equal(offline.status, 502);
    assert.match(offline.body.error, /不在线/);
  } finally {
    await Promise.all([A.server, B.server].map(closeServer));
    rv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("remote remoteAllowFrom: B rejects A not on allowlist", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-allow-"));
  const rv = createRendezvousServer({ token: "rvt" });
  await listenOn(rv.server);
  const rvUrl = `ws://127.0.0.1:${rv.server.address().port}`;

  const A = await startRemoteNode(tmpBase, "nodeA", {
    rvUrl,
    rvToken: "rvt",
    authToken: "tA",
    joinToken: "jA",
    candidates: () => []
  });
  const B = await startRemoteNode(tmpBase, "nodeB", {
    rvUrl,
    rvToken: "rvt",
    authToken: "tB",
    joinToken: "jB",
    candidates: () => []
  });

  try {
    const statB = await remoteStatus(B);
    await waitRvConnected(A, B);

    const allow = await fetch(`${B.baseUrl}/api/remote/allow`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Astra-Admin": "tB" },
      body: JSON.stringify({ addresses: [`ag1-${"z".repeat(32)}`] })
    }).then((r) => r.json());
    assert.equal(allow.ok, true);

    const res = await rpcRemote(A.baseUrl, statB.address, "tB", "tools/list");
    assert.equal(res.status, 502);
    assert.match(res.body.error, /允许列表/);
  } finally {
    await Promise.all([A.server, B.server].map(closeServer));
    rv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("remote p2p preamble: garbage and unknown sid closed before TLS", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-pre-"));
  const B = await startRemoteNode(tmpBase, "nodeB", {
    rvUrl: "",
    rvToken: "",
    authToken: "tB",
    joinToken: "jB",
    candidates: () => []
  });
  try {
    const statB = await remoteStatus(B);
    const p2pPort = statB.p2p.port;
    assert.ok(p2pPort > 0);

    for (const payload of ["GARBAGE NOT A PREAMBLE\n", "ASTRA-P2P/1 deadbeefdeadbeef\n"]) {
      const closed = await new Promise((resolve) => {
        const sock = net.connect({ host: "127.0.0.1", port: p2pPort });
        const timer = setTimeout(() => {
          sock.destroy();
          resolve(false);
        }, 2500);
        sock.on("connect", () => sock.write(payload));
        sock.on("close", () => {
          clearTimeout(timer);
          resolve(true);
        });
        sock.on("error", () => {});
      });
      assert.equal(closed, true, `socket not closed for ${JSON.stringify(payload)}`);
    }
  } finally {
    await closeServer(B.server);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("upnp: fake IGD controlURL parsing, AddPortMapping fields, DeletePortMapping on stop", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-upnp-"));
  const soapCalls = [];
  const igd = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/desc.xml") {
      const port = igd.address().port;
      res.writeHead(200, { "content-type": "text/xml" }).end(
        `<?xml version="1.0"?><root><URLBase>http://127.0.0.1:${port}/</URLBase>` +
          `<device><serviceList><service>` +
          `<serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>` +
          `<controlURL>/ctl</controlURL>` +
          `</service></serviceList></device></root>`
      );
      return;
    }
    if (req.method === "POST" && req.url === "/ctl") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const action = /#(\w+)"/.exec(req.headers.soapaction || "")?.[1] || "";
        soapCalls.push({ action, text });
        let body = '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>';
        if (action === "GetExternalIPAddress") {
          body += '<u:GetExternalIPAddressResponse xmlns:u="urn:schemas-upnp-org:service:WANIPConnection:1"><NewExternalIPAddress>203.0.113.7</NewExternalIPAddress></u:GetExternalIPAddressResponse>';
        } else {
          body += `<u:${action}Response xmlns:u="urn:schemas-upnp-org:service:WANIPConnection:1"/>`;
        }
        body += "</s:Body></s:Envelope>";
        res.writeHead(200, { "content-type": "text/xml" }).end(body);
      });
      return;
    }
    res.writeHead(404).end();
  });
  await listenOn(igd);

  try {
    const mgr = createUpnpManager({
      port: 3940,
      internalIp: "192.168.1.50",
      location: `http://127.0.0.1:${igd.address().port}/desc.xml`
    });
    const st = await mgr.start();
    assert.equal(st.state, "mapped");
    assert.equal(st.externalAddr, "203.0.113.7:3940");

    const add = soapCalls.find((c) => c.action === "AddPortMapping");
    assert.ok(add);
    assert.match(add.text, /<NewExternalPort>3940<\/NewExternalPort>/);
    assert.match(add.text, /<NewInternalPort>3940<\/NewInternalPort>/);
    assert.match(add.text, /<NewProtocol>TCP<\/NewProtocol>/);
    assert.match(add.text, /<NewInternalClient>192\.168\.1\.50<\/NewInternalClient>/);
    assert.match(add.text, /astra-gemini/);
    assert.match(add.text, /<NewLeaseDuration>3600<\/NewLeaseDuration>/);

    await mgr.stop();
    assert.equal(soapCalls.some((c) => c.action === "DeletePortMapping"), true);
  } finally {
    await closeServer(igd);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("remote auth guard: authMode none node rejects remote channel requests with 403", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-authnone-"));
  const rv = createRendezvousServer({ token: "rvt" });
  await listenOn(rv.server);
  const rvUrl = `ws://127.0.0.1:${rv.server.address().port}`;
  const A = await startRemoteNode(tmpBase, "nodeA", {
    rvUrl,
    rvToken: "rvt",
    authToken: "tA",
    joinToken: "jA",
    candidates: () => []
  });
  const B = await startRemoteNode(tmpBase, "nodeB", {
    rvUrl,
    rvToken: "rvt",
    joinToken: "jB",
    candidates: () => [],
    authMode: "none"
  });
  try {
    const statB = await remoteStatus(B);
    await waitRvConnected(A, B);
    for (const token of [null, "anything"]) {
      const res = await rpcRemote(A.baseUrl, statB.address, token, "tools/list");
      assert.equal(res.status, 403);
      assert.match(res.body.error, /未启用鉴权/);
    }
  } finally {
    await Promise.all([A.server, B.server].map(closeServer));
    rv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("remote idle: channel closes after channelIdleMs despite ping/pong traffic", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-idle-"));
  const rv = createRendezvousServer({ token: "rvt" });
  await listenOn(rv.server);
  const rvUrl = `ws://127.0.0.1:${rv.server.address().port}`;
  const opts = {
    rvUrl,
    rvToken: "rvt",
    candidates: () => [],
    channelPingMs: 50,
    channelIdleMs: 400,
    idleSweepMs: 150
  };
  const A = await startRemoteNode(tmpBase, "nodeA", { ...opts, authToken: "tA", joinToken: "jA" });
  const B = await startRemoteNode(tmpBase, "nodeB", { ...opts, authToken: "tB", joinToken: "jB" });
  try {
    const statB = await remoteStatus(B);
    await waitRvConnected(A, B);
    const res = await rpcRemote(A.baseUrl, statB.address, "tB", "tools/list");
    assert.equal(res.status, 200);
    assert.equal((await remoteStatus(A)).channels.length >= 1, true);
    const closed = await waitUntil(async () => (await remoteStatus(A)).channels.length === 0, 5000);
    assert.equal(closed, true, "idle channel was not closed");
  } finally {
    await Promise.all([A.server, B.server].map(closeServer));
    rv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("rendezvous relay: duplicate role join and wrong key rejected with 403", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-dupleg-"));
  const idA = loadIdentity(path.join(tmpBase, "na"));
  const idB = loadIdentity(path.join(tmpBase, "nb"));
  const rv = createRendezvousServer({ token: "rvt" });
  await listenOn(rv.server);
  const base = `ws://127.0.0.1:${rv.server.address().port}`;

  const mkNode = async (id) => {
    const ws = await connectWebSocket(`${base}/rv`, { headers: { authorization: "Bearer rvt" } });
    const queue = [];
    const waiters = [];
    ws.on("message", (t) => {
      const m = JSON.parse(t);
      if (m.t === "challenge") {
        const sig = crypto.sign(null, Buffer.from(`astra-rv-v1:${m.nonce}`), id.privateKey);
        ws.sendJson({
          t: "hello",
          protocolVersion: PROTOCOL_VERSION,
          spki: id.spkiDer.toString("base64"),
          sig: sig.toString("base64")
        });
        return;
      }
      for (let i = 0; i < waiters.length; i++) {
        if (waiters[i](m)) {
          waiters.splice(i, 1);
          return;
        }
      }
      queue.push(m);
    });
    const next = (pred) =>
      new Promise((resolve) => {
        const i = queue.findIndex(pred);
        if (i >= 0) return resolve(queue.splice(i, 1)[0]);
        waiters.push((m) => {
          if (!pred(m)) return false;
          resolve(m);
          return true;
        });
      });
    await next((m) => m.t === "welcome");
    return { ws, next };
  };

  try {
    const nodeA = await mkNode(idA);
    const nodeB = await mkNode(idB);
    nodeA.ws.sendJson({ t: "connect", id: "c1", to: idB.address, candidates: [] });
    const incoming = await nodeB.next((m) => m.t === "incoming");
    nodeB.ws.sendJson({ t: "accept", sid: incoming.sid, candidates: [] });
    const connOk = await nodeA.next((m) => m.t === "connect-ok");

    const leg1 = await connectWebSocket(
      `${base}/rv/relay?sid=${connOk.sid}&role=a&key=${connOk.relayKey}`,
      { headers: { authorization: "Bearer rvt" } }
    );
    assert.ok(leg1);
    await assert.rejects(
      connectWebSocket(`${base}/rv/relay?sid=${connOk.sid}&role=a&key=${connOk.relayKey}`, {
        headers: { authorization: "Bearer rvt" }
      }),
      /403/
    );
    await assert.rejects(
      connectWebSocket(`${base}/rv/relay?sid=${connOk.sid}&role=b&key=badkey`, {
        headers: { authorization: "Bearer rvt" }
      }),
      /403/
    );
    leg1.close(1000, "done");
    nodeA.ws.close(1000, "done");
    nodeB.ws.close(1000, "done");
  } finally {
    rv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("admin API key: /api/* requires X-Astra-Admin, /ui exempt, client-token fallback", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-adminkey-"));
  try {
    const bridgeDir = makeTempBridgeRoot(tmpBase, "bridge");
    fs.writeFileSync(path.join(bridgeDir, "projects.json"), "{}", "utf8");
    const server = createBridgeServer({
      bridgeRoot: bridgeDir,
      nodeId: "ak",
      authMode: "bearer",
      authToken: "client-tok",
      adminKey: "admin-secret"
    });
    await listenOn(server);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const noKey = await fetch(`${base}/api/status`);
      assert.equal(noKey.status, 401);
      assert.equal((await noKey.json()).code, "admin_auth_required");
      const wrong = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "nope" } });
      assert.equal(wrong.status, 401);
      const clientTok = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "client-tok" } });
      assert.equal(clientTok.status, 401);
      const good = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "admin-secret" } });
      assert.equal(good.status, 200);
      assert.equal((await fetch(`${base}/ui`)).status, 200);
    } finally {
      await closeServer(server);
    }

    const bridge2 = makeTempBridgeRoot(tmpBase, "bridge2");
    fs.writeFileSync(path.join(bridge2, "projects.json"), "{}", "utf8");
    const server2 = createBridgeServer({
      bridgeRoot: bridge2,
      nodeId: "ak2",
      authMode: "bearer",
      authToken: "client-tok2"
    });
    await listenOn(server2);
    try {
      const res = await fetch(`http://127.0.0.1:${server2.address().port}/api/status`, {
        headers: { "X-Astra-Admin": "client-tok2" }
      });
      assert.equal(res.status, 200);
    } finally {
      await closeServer(server2);
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

function assertAclOwnerOnly(filePath) {
  if (process.platform === "win32") {
    const sys32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
    const out = spawnSync(path.join(sys32, "icacls.exe"), [filePath], { encoding: "utf8" }).stdout || "";
    const who = spawnSync(path.join(sys32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }).stdout || "";
    const firstLine = who.split(/\r?\n/).find((l) => l.trim()) || "";
    const sid = String(firstLine.split(",")[1] || "").trim().replace(/^"|"$/g, "");
    const account = String(firstLine.split(",")[0] || "").trim().replace(/^"|"$/g, "");
    assert.ok(sid || account, `无法解析当前用户 SID: ${who}`);
    const outLower = out.toLowerCase();
    assert.ok(
      outLower.includes(sid.toLowerCase()) || (account && outLower.includes(account.toLowerCase())),
      `icacls 输出未包含当前用户 ${account || sid}: ${out}`
    );
    for (const line of out.split(/\r?\n/)) {
      const ace = line.replace(filePath, "");
      assert.ok(!/authenticated users|everyone|\busers\b/i.test(ace), `ACL 中不应出现其他主体: ${line}`);
    }
  } else {
    assert.equal(fs.statSync(filePath).mode & 0o077, 0, `${filePath} 权限应仅属主可读写`);
  }
}

test("secret file ACLs: writeSecretFile + startup hardenSecretFiles restrict to owner", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-acl-"));
  try {
    const fresh = path.join(tmpBase, "fresh-secret.txt");
    writeSecretFile(fresh, "s3cr3t");
    assert.equal(fs.readFileSync(fresh, "utf8"), "s3cr3t");
    assertAclOwnerOnly(fresh);

    const bridgeDir = makeTempBridgeRoot(tmpBase, "bridge");
    fs.writeFileSync(path.join(bridgeDir, "projects.json"), "{}", "utf8");
    const server = createBridgeServer({ bridgeRoot: bridgeDir, nodeId: "acl", authMode: "none" });
    await listenOn(server);
    try {
      assertAclOwnerOnly(path.join(bridgeDir, "identity.json"));
      assertAclOwnerOnly(path.join(bridgeDir, "settings.json"));
    } finally {
      await closeServer(server);
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("secrets rotate: client/join/admin rotation updates memory + file", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-rotate-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");
  fs.writeFileSync(path.join(bridgeState, "token.txt"), "file-tok", "utf8");
  fs.writeFileSync(path.join(bridgeState, "join-token.txt"), "join-tok", "utf8");
  fs.writeFileSync(path.join(bridgeState, "admin-key.txt"), "admin-secret", "utf8");
  fs.writeFileSync(path.join(bridgeState, "mcp-path.txt"), "a".repeat(64), "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "rot",
    authMode: "bearer",
    authToken: "file-tok",
    joinToken: "join-tok",
    adminKey: "admin-secret"
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const st0 = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "admin-secret" } }).then((r) => r.json());
    assert.deepEqual(st0.rotatable, { client: true, join: true, admin: true, mcpPath: true });

    const bad = await adminPost(base, "/api/secrets/rotate", { kind: "bogus" }, "admin-secret");
    assert.equal(bad.status, 400);

    const rotClient = await adminPost(base, "/api/secrets/rotate", { kind: "client" }, "admin-secret");
    assert.equal(rotClient.status, 200);
    const newClient = rotClient.body.value;
    assert.match(newClient, /^[0-9a-f]{64}$/);
    assert.equal(fs.readFileSync(path.join(bridgeState, "token.txt"), "utf8"), newClient);
    assert.equal((await rpc(base, "file-tok", "tools/list")).status, 401);
    assert.equal((await rpc(base, newClient, "tools/list")).status, 200);

    const rotJoin = await adminPost(base, "/api/secrets/rotate", { kind: "join" }, "admin-secret");
    assert.equal(rotJoin.status, 200);
    const newJoin = rotJoin.body.value;
    assert.equal(fs.readFileSync(path.join(bridgeState, "join-token.txt"), "utf8"), newJoin);
    const st1 = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "admin-secret" } }).then((r) => r.json());
    assert.equal(st1.joinToken, newJoin);

    const rotAdmin = await adminPost(base, "/api/secrets/rotate", { kind: "admin" }, "admin-secret");
    assert.equal(rotAdmin.status, 200);
    const newAdmin = rotAdmin.body.value;
    assert.equal(fs.readFileSync(path.join(bridgeState, "admin-key.txt"), "utf8"), newAdmin);
    const oldKey = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "admin-secret" } });
    assert.equal(oldKey.status, 401);
    const newKey = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": newAdmin } });
    assert.equal(newKey.status, 200);
    const st2 = await newKey.json();
    assert.equal(JSON.stringify(st2.logs).includes(newAdmin), false);
  } finally {
    await closeServer(server);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("secrets rotate: env-pinned secret -> 409 and rotatable=false", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-pinned-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");
  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "pin",
    authMode: "bearer",
    authToken: "pinned-tok"
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const res = await adminPost(base, "/api/secrets/rotate", { kind: "client" }, "pinned-tok");
    assert.equal(res.status, 409);
    assert.match(res.body.error, /环境变量固定/);
    const st = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "pinned-tok" } }).then((r) => r.json());
    assert.deepEqual(st.rotatable, { client: false, join: false, admin: false, mcpPath: false });

    fs.writeFileSync(path.join(bridgeState, "token.txt"), "different-tok", "utf8");
    const res2 = await adminPost(base, "/api/secrets/rotate", { kind: "client" }, "pinned-tok");
    assert.equal(res2.status, 409);
  } finally {
    await closeServer(server);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("secrets rotate: admin fallback follows rotated client token", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-admfb-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");
  fs.writeFileSync(path.join(bridgeState, "token.txt"), "fb-tok", "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "fb",
    authMode: "bearer",
    authToken: "fb-tok"
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const before = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "fb-tok" } });
    assert.equal(before.status, 200);
    const rot = await adminPost(base, "/api/secrets/rotate", { kind: "client" }, "fb-tok");
    assert.equal(rot.status, 200);
    const newTok = rot.body.value;
    const oldAsAdmin = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "fb-tok" } });
    assert.equal(oldAsAdmin.status, 401);
    const newAsAdmin = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": newTok } });
    assert.equal(newAsAdmin.status, 200);
  } finally {
    await closeServer(server);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("publicConsole via POST /api/settings toggles public-Host access to /ui", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-pubset-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");

  const token = "pubset-tok";
  const pub = "https://astra.example.com";
  const prevEnv = process.env.ASTRA_PUBLIC_CONSOLE;
  delete process.env.ASTRA_PUBLIC_CONSOLE;

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "ps",
    authMode: "bearer",
    authToken: token,
    publicUrl: pub
  });
  await listenOn(server);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const pubUi = () =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: "127.0.0.1", port, path: "/ui", method: "GET", headers: { host: "astra.example.com", "x-forwarded-for": "1.2.3.4" } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        }
      );
      req.on("error", reject);
      req.end();
    });

  try {
    assert.equal(await pubUi(), 403);
    const on = await adminPost(base, "/api/settings", { publicConsole: true }, token);
    assert.equal(on.status, 200);
    assert.equal(await pubUi(), 200);
    const st = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": token } }).then((r) => r.json());
    assert.equal(st.settings.publicConsole, true);
    assert.equal(st.publicConsole, true);
    const off = await adminPost(base, "/api/settings", { publicConsole: false }, token);
    assert.equal(off.status, 200);
    assert.equal(await pubUi(), 403);
  } finally {
    if (prevEnv === undefined) delete process.env.ASTRA_PUBLIC_CONSOLE;
    else process.env.ASTRA_PUBLIC_CONSOLE = prevEnv;
    await closeServer(server);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("settings.publicUrl takes precedence over ASTRA_PUBLIC_URL env", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-puburl-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");

  const token = "envtok";
  const prevEnv = process.env.ASTRA_PUBLIC_URL;
  process.env.ASTRA_PUBLIC_URL = "https://env.example.com";

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "eu",
    authMode: "bearer",
    authToken: token
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const getStatus = () => fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": token } }).then((r) => r.json());

  try {
    const st0 = await getStatus();
    assert.equal(st0.publicMcpUrl, "https://env.example.com/mcp");

    const saved = await adminPost(base, "/api/settings", { publicUrl: "https://cfg.example.com" }, token);
    assert.equal(saved.status, 200);
    const st1 = await getStatus();
    assert.equal(st1.publicMcpUrl, "https://cfg.example.com/mcp");
  } finally {
    if (prevEnv === undefined) delete process.env.ASTRA_PUBLIC_URL;
    else process.env.ASTRA_PUBLIC_URL = prevEnv;
    await closeServer(server);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("MCP CORS * and gzip Vary header on large responses", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-vary-"));
  const repo = path.join(tmpBase, "repo");
  initTempProjectDir(repo);
  const fakeDoro = createFakeDoroBin(path.join(tmpBase, "bin"), { dialect: "cap" });
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), JSON.stringify({ demo: { root: repo, mode: "direct" } }), "utf8");
  const secret = "d".repeat(64);

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "vary-node",
    doroBin: fakeDoro,
    authMode: "bearer",
    authToken: "vary-tok",
    mcpPathToken: secret
  });
  await listenOn(server);
  const { port } = server.address();

  try {
    for (const [reqPath, authHeaders] of [
      ["/mcp", { Authorization: "Bearer vary-tok" }],
      [`/mcp/${secret}`, {}]
    ]) {
      const gzRes = await rawHttpRequest(port, reqPath, {
        headers: {
          "Content-Type": "application/json",
          Origin: "https://gemini.google.com",
          "Accept-Encoding": "gzip",
          ...authHeaders
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "run_code", arguments: { project: "demo", code: 'return "x".repeat(6000);' } }
        })
      });
      assert.equal(gzRes.status, 200);
      assert.equal(gzRes.headers["content-encoding"], "gzip");
      assert.equal(gzRes.headers["access-control-allow-origin"], "*");
      assert.equal(gzRes.headers["vary"], "Accept-Encoding");
      assert.equal(JSON.parse(gzRes.text).result.structuredContent.ok, true);

      const smallRes = await rawHttpRequest(port, reqPath, {
        headers: {
          "Content-Type": "application/json",
          Origin: "https://gemini.google.com",
          "Accept-Encoding": "gzip",
          ...authHeaders
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })
      });
      assert.equal(smallRes.status, 200);
      assert.equal(smallRes.headers["content-encoding"], undefined);
      assert.equal(smallRes.headers["access-control-allow-origin"], "*");
    }
  } finally {
    await closeServer(server);
    fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("MCP JSON-RPC 2.0 hygiene: invalid JSON -32700, notifications & client responses 202, Content-Type 415 enforcement", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-rpc-hygiene-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");
  const secret = "e".repeat(64);

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "rpc-hygiene",
    authMode: "bearer",
    authToken: "rpc-tok",
    mcpPathToken: secret
  });
  await listenOn(server);
  const { port } = server.address();

  try {
    // Malformed JSON returns 400 + -32700
    const badJson = await rawHttpRequest(port, `/mcp/${secret}`, {
      headers: { "Content-Type": "application/json" },
      body: "{not valid json"
    });
    assert.equal(badJson.status, 400);
    assert.equal(JSON.parse(badJson.text).error.code, -32700);

    // Notifications without "id" and client responses without "method" return 202
    for (const notifObj of [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 9 } },
      { jsonrpc: "2.0", id: 99, result: {} }
    ]) {
      const res = await rawHttpRequest(port, `/mcp/${secret}`, {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(notifObj)
      });
      assert.equal(res.status, 202);
      assert.equal(res.text, "");
    }

    // Explicit "id": null is treated as a normal request
    const nullIdPing = await rawHttpRequest(port, `/mcp/${secret}`, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" })
    });
    assert.equal(nullIdPing.status, 200);
    assert.deepEqual(JSON.parse(nullIdPing.text), { jsonrpc: "2.0", id: null, result: {} });

    // Non-JSON or missing Content-Type is rejected with 415 on both /mcp and /mcp/<secret>
    const validBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    for (const [reqPath, authHeaders] of [
      ["/mcp", { Authorization: "Bearer rpc-tok" }],
      [`/mcp/${secret}`, {}]
    ]) {
      for (const ctHeaders of [
        {},
        { "Content-Type": "text/plain" },
        { "Content-Type": "application/x-www-form-urlencoded" }
      ]) {
        const badCt = await rawHttpRequest(port, reqPath, {
          headers: { Origin: "https://gemini.google.com", ...authHeaders, ...ctHeaders },
          body: validBody
        });
        assert.equal(badCt.status, 415);
        assert.equal(badCt.headers["access-control-allow-origin"], "*");
      }

      const okCharset = await rawHttpRequest(port, reqPath, {
        headers: { "Content-Type": "application/json; charset=utf-8", ...authHeaders },
        body: validBody
      });
      assert.equal(okCharset.status, 200);
    }

    // Wrong capability secret returns 404 before Content-Type check; unauth /mcp returns 401 first
    const wrongCapPlain = await rawHttpRequest(port, `/mcp/${"f".repeat(64)}`, {
      headers: { "Content-Type": "text/plain" },
      body: validBody
    });
    assert.equal(wrongCapPlain.status, 404);

    const unauthPlain = await rawHttpRequest(port, "/mcp", {
      headers: { "Content-Type": "text/plain" },
      body: validBody
    });
    assert.equal(unauthPlain.status, 401);
  } finally {
    await closeServer(server);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
