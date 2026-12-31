import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createBridgeServer } from "../src/server.mjs";
import { createRendezvousServer } from "../src/rendezvous.mjs";
import { createFakeDoroBin } from "./helpers/fake-doro.mjs";

async function waitFor(check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail("Expected remote state was not reached");
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astra-remote-cancel-"));
  const fakeDoro = createFakeDoroBin(path.join(root, "bin"), { dialect: "cap" });
  const rv = createRendezvousServer({ token: "rv" });
  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await listen(rv.server);
  const servers = [];
  const release = () => fs.writeFileSync(path.join(root, "release"), "");
  t.after(async () => {
    release();
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    if (rv.server.listening) rv.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  fs.mkdirSync(path.join(root, "target"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "target", "projects.json"),
    JSON.stringify({ demo: { root, mode: "direct" } })
  );
  async function start(nodeId) {
    const bridgeRoot = path.join(root, nodeId);
    fs.mkdirSync(bridgeRoot, { recursive: true });
    const server = createBridgeServer({
      bridgeRoot,
      nodeId,
      doroBin: fakeDoro,
      authMode: "bearer",
      authToken: "client",
      rendezvous: { url: `ws://127.0.0.1:${rv.address().port}`, token: "rv" },
      p2pPort: 0,
      p2pCandidates: [],
      p2pDirectWindowMs: 30,
      upnp: false
    });
    servers.push(server);
    await listen(server);
    const url = `http://127.0.0.1:${server.address().port}`;
    const status = () => fetch(`${url}/api/remote`, { headers: { "X-Astra-Admin": "client" } }).then((r) => r.json());
    await waitFor(async () => (await status()).rendezvous.connected);
    return { url, status };
  }
  const target = await start("target");
  const proxy = await start("proxy");
  const remote = `${proxy.url}/remote/${(await target.status()).address}`;
  const writeCode = `
    fs.appendFileSync(path.join(cwd, "effects"), inputs.id);
    if (inputs.id === "hold") {
      while (!fs.existsSync(path.join(cwd, "release"))) await delay(10);
    }
    return { id: inputs.id };
  `;
  async function write(id, signal, base = remote) {
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", authorization: "Bearer client" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "run_code",
          arguments: { project: "demo", code: writeCode, inputs: { id }, timeout_ms: 15000 }
        }
      })
    });
    return response.status === 200 ? (await response.json()).result : response.status;
  }
  const effects = path.join(root, "effects");
  const active = write("hold", undefined, target.url);
  await waitFor(() => fs.existsSync(effects));
  const channel = async () => (await target.status()).channels[0];
  const received = async (before = 0) => waitFor(async () => (await channel())?.bytesIn > before);
  async function finish(expected) {
    release();
    assert.equal((await active).isError, false);
    assert.equal((await write("next", undefined, target.url)).isError, false);
    assert.equal(fs.readFileSync(effects, "utf8"), `hold${expected}next`);
  }
  return { rv, write, channel, received, finish, release };
}

test("losing the relay cancels all queued remote writes", async (t) => {
  const f = await fixture(t);
  const first = f.write("first");
  await f.received();
  const before = (await f.channel()).bytesIn;
  const second = f.write("second");
  await f.received(before);
  f.rv.close();
  await waitFor(async () => !(await f.channel()));
  assert.deepEqual(await Promise.all([first, second]), [502, 502]);
  await f.finish("");
});

test("aborting one HTTP request preserves other writes on the same channel", async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  const cancelled = assert.rejects(f.write("cancelled", controller.signal), { name: "AbortError" });
  await f.received();
  const before = (await f.channel()).bytesIn;
  const kept = f.write("kept");
  await f.received(before);
  const queued = (await f.channel()).bytesIn;
  controller.abort();
  await cancelled;
  await f.received(queued);
  f.release();
  assert.equal((await kept).isError, false);
  await f.finish("kept");
});

test("remote writes time out after four seconds in the target queue", async (t) => {
  const f = await fixture(t);
  const start = Date.now();
  const reply = await f.write("expired", AbortSignal.timeout(7000));
  assert.equal(reply.isError, true);
  assert.match(reply.content[0].text, /timeout|timed out/i);
  assert.ok(Date.now() - start >= 3900);
  await f.finish("");
});

test("cross-node run_code exceeding remoteQueueDeadlineMs completes once dequeued and still honors caller abort", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astra-remote-deadline-"));
  const repo = path.join(root, "repo");
  const parentRoot = path.join(root, "parent");
  const leafRoot = path.join(root, "leaf");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(parentRoot, { recursive: true });
  fs.mkdirSync(leafRoot, { recursive: true });
  const fakeDoro = createFakeDoroBin(path.join(root, "bin"), { dialect: "cap" });
  fs.writeFileSync(path.join(parentRoot, "projects.json"), "{}");
  fs.writeFileSync(path.join(leafRoot, "projects.json"), JSON.stringify({ demo: { root: repo, mode: "direct" } }));

  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const parent = createBridgeServer({
    bridgeRoot: parentRoot,
    nodeId: "parent",
    doroBin: fakeDoro,
    authMode: "bearer",
    authToken: "client",
    joinToken: "join",
    directEnabled: false
  });
  await listen(parent);
  const leaf = createBridgeServer({
    bridgeRoot: leafRoot,
    nodeId: "leaf",
    doroBin: fakeDoro,
    authMode: "bearer",
    authToken: "leaf-tok",
    remoteQueueDeadlineMs: 120,
    upstream: { enabled: true, url: `ws://127.0.0.1:${parent.address().port}/ws/tree`, token: "join" }
  });
  await listen(leaf);

  const release = () => fs.writeFileSync(path.join(repo, "release"), "");
  t.after(async () => {
    release();
    await Promise.all([leaf, parent].map((s) => new Promise((resolve) => s.close(resolve))));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const parentUrl = `http://127.0.0.1:${parent.address().port}`;
  const leafUrl = `http://127.0.0.1:${leaf.address().port}`;
  const call = async (baseUrl, token, method, params, signal) => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    });
    assert.equal(res.status, 200);
    return (await res.json()).result;
  };

  await waitFor(async () => {
    const list = await call(parentUrl, "client", "tools/call", { name: "list_projects", arguments: {} });
    return JSON.parse(list.content[0].text).some((p) => p.project === "leaf/demo" && p.online);
  });

  // 1. Queued behind an active local write longer than remoteQueueDeadlineMs (120ms) -> rejected in queue
  const holdCode = 'fs.writeFileSync(path.join(cwd, "busy"), ""); while (!fs.existsSync(path.join(cwd, "release"))) await delay(10); return "held";';
  const active = call(leafUrl, "leaf-tok", "tools/call", {
    name: "run_code",
    arguments: { project: "demo", code: holdCode }
  });
  await waitFor(() => fs.existsSync(path.join(repo, "busy")));

  const queuedTimeout = await call(parentUrl, "client", "tools/call", {
    name: "run_code",
    arguments: { project: "leaf/demo", code: 'return "should-not-run";' }
  });
  assert.equal(queuedTimeout.isError, true);
  assert.match(queuedTimeout.content[0].text, /timeout|timed out|abort/i);

  release();
  assert.equal((await active).isError, false);

  // 2. Once dequeued, executing 350ms (> 120ms remoteQueueDeadlineMs) MUST complete without premature abort
  const longRun = await call(parentUrl, "client", "tools/call", {
    name: "run_code",
    arguments: {
      project: "leaf/demo",
      code: 'await delay(350); return "ran-past-deadline";'
    }
  });
  assert.equal(longRun.isError, false, longRun.content[0].text);
  assert.equal(longRun.structuredContent.result, "ran-past-deadline");

  // 3. Real caller disconnect/abort still cancels in-flight cross-node execution
  const abortController = new AbortController();
  const inFlight = call(
    parentUrl,
    "client",
    "tools/call",
    {
      name: "run_code",
      arguments: {
        project: "leaf/demo",
        code: 'fs.writeFileSync(path.join(cwd, "started-abort"), ""); await delay(5000); return "never";'
      }
    },
    abortController.signal
  );
  await waitFor(() => fs.existsSync(path.join(repo, "started-abort")));
  abortController.abort();
  await assert.rejects(inFlight, { name: "AbortError" });
});
