import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { createBridgeServer } from "../src/server.mjs";
import { createToolQueue } from "../src/tool-queue.mjs";
import { createFakeDoroBin } from "./helpers/fake-doro.mjs";

test("cancel queued jobs without releasing active work or blocking later reads", async () => {
  const schedule = createToolQueue();
  const gate = Promise.withResolvers();
  const active = schedule(true, () => gate.promise);
  const controller = new AbortController();
  const cancelled = schedule(false, () => assert.fail(), controller.signal);
  const next = schedule(true, () => 42);
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(await next, 42);
  gate.resolve();
  await active;
});

test("a waiting writer blocks later readers even with free slots", async () => {
  const schedule = createToolQueue();
  const gate = Promise.withResolvers();
  const order = [];
  const read = schedule(true, () => gate.promise);
  const write = schedule(false, () => {
    order.push("write");
    throw new Error("failed");
  });
  const next = schedule(true, () => order.push("read"));
  assert.deepEqual(order, []);
  gate.resolve();
  await Promise.all([read, assert.rejects(write, /failed/), next]);
  assert.deepEqual(order, ["write", "read"]);
});

test("tool queue enforces four concurrent readers and FIFO writers", async () => {
  const schedule = createToolQueue();
  const started = [];
  const mkJob = (id, readOnly) => {
    const gate = Promise.withResolvers();
    return {
      id,
      release: gate.resolve,
      start: () =>
        schedule(readOnly, () => {
          started.push(id);
          return gate.promise;
        })
    };
  };
  const reads = [1, 2, 3, 4, 5, 6].map((n) => mkJob(`r${n}`, true));
  const writes = [1, 2].map((n) => mkJob(`w${n}`, false));
  const pendingReads = reads.map((job) => job.start());
  const ids = (jobs) => jobs.map((job) => job.id);

  assert.deepEqual(started, ids(reads.slice(0, 4)));
  for (let i = 0; i < reads.length - 4; i++) {
    reads[i].release();
    await pendingReads[i];
    await nextTurn();
    assert.deepEqual(started, ids(reads.slice(0, i + 5)));
  }

  const pendingWrites = writes.map((job) => job.start());
  const lateRead = mkJob("rLate", true);
  const pendingLate = lateRead.start();

  for (let i = reads.length - 4; i < reads.length; i++) {
    assert.deepEqual(started, ids(reads));
    reads[i].release();
    await pendingReads[i];
    await nextTurn();
  }

  for (const [i, job] of writes.entries()) {
    assert.deepEqual(started, ids([...reads, ...writes.slice(0, i + 1)]));
    job.release();
    await pendingWrites[i];
    await nextTurn();
  }

  assert.deepEqual(started, ids([...reads, ...writes, lateRead]));
  lateRead.release();
  await pendingLate;
});

async function client(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astra-queue-"));
  const repo = path.join(root, "repo");
  const bridgeRoot = path.join(root, "bridge");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(bridgeRoot, { recursive: true });
  const fakeDoro = createFakeDoroBin(path.join(root, "bin"), { dialect: "cap" });
  const configure = (mode) =>
    fs.writeFileSync(path.join(bridgeRoot, "projects.json"), JSON.stringify({ demo: { root: repo, mode } }));
  configure("direct");

  const server = createBridgeServer({
    bridgeRoot,
    nodeId: "queue",
    doroBin: fakeDoro,
    authMode: "none"
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    fs.writeFileSync(path.join(repo, "release"), "");
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  let id = 0;
  async function call(name, args, signal) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++id,
        method: name ? "tools/call" : "tools/list",
        params: name ? { name, arguments: args } : {}
      })
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  }

  const writeCode = `
    fs.appendFileSync(path.join(cwd, "effects"), inputs.id);
    if (inputs.id === "slow") await delay(1400);
    if (inputs.id === "hold") {
      while (!fs.existsSync(path.join(cwd, "release"))) await delay(10);
    }
    if (inputs.id === "bad") throw new Error("expected failure");
    return { id: inputs.id };
  `;

  return {
    call,
    repo,
    configure,
    server,
    runWrite: (tag, timeoutMs, signal) =>
      call(
        "run_code",
        {
          project: "demo",
          code: writeCode,
          inputs: { id: tag },
          ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {})
        },
        signal
      )
  };
}

test("MCP discovery stays fixed at two tools and run_code serializes writes while errors stay isolated", async (t) => {
  const { call, runWrite } = await client(t);
  const before = await call();
  assert.deepEqual(
    before.tools.map((tool) => tool.name),
    ["list_projects", "run_code"]
  );
  const ok = await runWrite("ok");
  assert.equal(ok.isError, false, ok.content[0].text);
  assert.deepEqual(ok.structuredContent.result, { id: "ok" });

  const bad = await runWrite("bad");
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /expected failure/);

  assert.deepEqual(await call(), before);
});

test("MCP queued run_code honors revoked direct mode at dispatch", async (t) => {
  const { repo, runWrite, configure, call } = await client(t);
  const first = runWrite("hold");
  const effects = path.join(repo, "effects");
  for (let i = 0; i < 500 && !fs.existsSync(effects); i++) await delay(10);
  assert.equal(fs.readFileSync(effects, "utf8"), "hold");
  const second = runWrite("late");
  await delay(200);
  configure("readonly");
  fs.writeFileSync(path.join(repo, "release"), "");
  assert.equal((await first).isError, false);
  const secondRes = await second;
  assert.equal(secondRes.isError, true);
  assert.match(secondRes.content[0].text, /readonly/);
  assert.equal(fs.readFileSync(effects, "utf8"), "hold");
  configure("direct");
  assert.equal((await call("list_projects", {})).isError, false);
});

test("closing a queued HTTP call prevents its run_code side effect", async (t) => {
  const { repo, server, runWrite } = await client(t);
  const first = runWrite("hold");
  const effects = path.join(repo, "effects");
  for (let i = 0; i < 500 && !fs.existsSync(effects); i++) await delay(10);
  assert.equal(fs.readFileSync(effects, "utf8"), "hold");
  const controller = new AbortController();
  const closed = new Promise((resolve) =>
    server.once("request", (req, res) => {
      res.once("close", resolve);
      req.once("end", () => setImmediate(() => controller.abort()));
    })
  );
  await assert.rejects(runWrite("late", 3000, controller.signal), { name: "AbortError" });
  await closed;
  fs.writeFileSync(path.join(repo, "release"), "");
  assert.equal((await first).isError, false);
  assert.equal((await runWrite("next")).isError, false);
  assert.equal(fs.readFileSync(effects, "utf8"), "holdnext");
});

test("run_code timeout returns timedOut error without corrupting subsequent calls", async (t) => {
  const { repo, runWrite } = await client(t);
  const reply = await runWrite("slow", 1000);
  assert.equal(reply.isError, true);
  assert.equal(reply.structuredContent.timedOut, true);
  assert.match(reply.structuredContent.error, /1000ms/);
  assert.equal(fs.readFileSync(path.join(repo, "effects"), "utf8"), "slow");
  const after = await runWrite("after");
  assert.equal(after.isError, false);
  assert.equal(fs.readFileSync(path.join(repo, "effects"), "utf8"), "slowafter");
});
