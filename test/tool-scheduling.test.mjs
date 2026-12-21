import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { createBridgeServer } from "../src/server.mjs";
import { createToolQueue } from "../src/tool-queue.mjs";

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
  const write = schedule(false, () => { order.push("write"); throw new Error("failed"); });
  const next = schedule(true, () => order.push("read"));
  assert.deepEqual(order, []);
  gate.resolve();
  await Promise.all([read, assert.rejects(write, /failed/), next]);
  assert.deepEqual(order, ["write", "read"]);
});

test("built-in lazy SDK declarations match callable methods", async () => {
  const dir = new URL("../sdks/global/", import.meta.url);
  for (const file of fs.readdirSync(dir).filter(name => name.endsWith(".mjs"))) {
    const { meta, createSdk } = await import(new URL(file, dir));
    const instance = createSdk({ bridgeRoot: process.cwd(), project: { id: "demo", root: process.cwd() } });
    assert.deepEqual(Object.keys(meta.functions).sort(), Object.keys(instance).filter(k => typeof instance[k] === "function").sort(), file);
  }
});

test("built-in query metadata limits reads to four and gives queued writes priority", async () => {
  const queries = {
    git: ["status", "diff", "show", "blame", "log", "branches"],
    npm: ["listScripts"], pnpm: ["listScripts", "listWorkspaces"],
    cargo: ["info"], go: ["info"], python: ["info"],
    http: ["probePort"], worktree: ["list"]
  };
  const schedule = createToolQueue();
  const started = [];
  const reads = [], writes = [];
  for (const [name, methods] of Object.entries(queries)) {
    const { meta } = await import(`../sdks/global/${name}.mjs`);
    for (const method of methods) assert.ok(meta.functions[method], `${name}.${method}`);
    for (const [method, spec] of Object.entries(meta.functions)) {
      const id = `${name}.${method}`;
      if (!methods.includes(method)) assert.notEqual(spec.readOnly, true, id);
      const gate = Promise.withResolvers();
      const job = { id, release: gate.resolve, start: () => schedule(spec.readOnly === true, () => {
        started.push(id);
        return gate.promise;
      }) };
      (methods.includes(method) ? reads : writes).push(job);
    }
  }
  const pending = reads.map(job => job.start());
  const ids = jobs => jobs.map(job => job.id);
  assert.deepEqual(started, ids(reads.slice(0, 4)));
  for (let i = 0; i < reads.length - 4; i++) {
    reads[i].release();
    await pending[i];
    await nextTurn();
    assert.deepEqual(started, ids(reads.slice(0, i + 5)));
  }
  const writers = writes.map(job => job.start());
  const late = reads[0].start();
  for (let i = reads.length - 4; i < reads.length; i++) {
    assert.deepEqual(started, ids(reads));
    reads[i].release();
    await pending[i];
    await nextTurn();
  }
  for (const [i, job] of writes.entries()) {
    assert.deepEqual(started, ids([...reads, ...writes.slice(0, i + 1)]));
    job.release();
    await writers[i];
    await nextTurn();
  }
  await late;
  assert.deepEqual(started, ids([...reads, ...writes, reads[0]]));
});

async function client(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astra-queue-"));
  const dir = path.join(root, "sdks", "global");
  fs.mkdirSync(dir, { recursive: true });
  const configure = mode => fs.writeFileSync(path.join(root, "projects.json"), JSON.stringify({
    demo: { root, mode, sdks: ["probe", "unused"] }
  }));
  configure("direct");
  fs.writeFileSync(path.join(dir, "hidden.mjs"), 'throw Error("not granted");');
  fs.writeFileSync(path.join(dir, "unused.mjs"),
    'export const meta = { lazy: true, functions: { fail: {} } }; export function createSdk() { throw Error("unused"); }');
  fs.writeFileSync(path.join(dir, "probe.mjs"),
    `import fs from "node:fs";
    import { setTimeout as delay } from "node:timers/promises";
    export const meta = { lazy: true, functions: { read: { readOnly: true }, write: {}, events: {} } };
    export function createSdk() {
      const events = [];
      let active = 0, peak = 0;
      return {
        async read(id) {
          events.push("start" + id);
          peak = Math.max(peak, ++active);
          await delay(40);
          active--;
          events.push("end" + id);
          return id;
        },
        async write(id) {
          events.push("write" + id);
          fs.appendFileSync("effects", id);
          if (id === "slow") await delay(1300);
          if (id === "hold") while (!fs.existsSync("release")) await delay(10);
          await delay(20);
          events.push("done" + id);
          if (id === "bad") throw Error("expected failure");
        },
        events() { return { peak, events }; }
      };
    }`);
  const server = createBridgeServer({ bridgeRoot: root, nodeId: "queue", authMode: "none" });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    fs.writeFileSync(path.join(root, "release"), "");
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  let id = 0;
  async function call(name, script, timeoutMs, signal) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
      method: "POST", signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: name ? "tools/call" : "tools/list",
        params: name ? { name, arguments: { project: "demo", script, timeoutMs } } : {} })
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  }
  return { call, root, configure, server, exec: (script, timeout) => call("exec_verify", script, timeout) };
}

test("MCP discovery stays fixed and SDK reads respect the four-reader limit and FIFO writes", async t => {
  const { call, exec } = await client(t);
  const before = await call();
  assert.deepEqual(before.tools.map(tool => tool.name), ["list_projects", "pull_snapshot", "apply_patch", "list_sdks", "exec_verify"]);
  assert.deepEqual((await call("list_sdks")).structuredContent.sdks.map(s => s.name), ["probe", "unused"]);
  const reply = await exec(`const p = sdk.probe;
    const batch = await Promise.allSettled([...[1,2,3,4,5].map(p.read), p.write("bad"), p.write("ok"), p.read(6)]);
    return { ...await p.events(), failure: batch[5].reason.message, last: batch[7].value, hidden: typeof sdk.hidden };`);
  assert.equal(reply.isError, false, reply.content[0].text);
  const { peak, events, failure, last, hidden } = reply.structuredContent.result;
  assert.equal(peak, 4);
  assert.equal(hidden, "undefined");
  assert.equal(failure, "expected failure");
  assert.equal(last, 6);
  assert.deepEqual(events.slice(-6), ["writebad", "donebad", "writeok", "doneok", "start6", "end6"]);
  assert.equal((await exec('await sdk.probe.write("bad")')).isError, true);
  assert.deepEqual(await call(), before);
});

test("MCP queued verification honors revoked grants at dispatch", async t => {
  const { root, exec, configure, call } = await client(t);
  const first = exec('await sdk.probe.write("hold")');
  const effects = path.join(root, "effects");
  for (let i = 0; i < 500 && !fs.existsSync(effects); i++) await delay(10);
  assert.equal(fs.readFileSync(effects, "utf8"), "hold");
  const second = exec('await sdk.probe.write("late")');
  await delay(200);
  configure("readonly");
  fs.writeFileSync(path.join(root, "release"), "");
  assert.equal((await first).isError, false);
  assert.match((await second).content[0].text, /readonly/);
  assert.equal(fs.readFileSync(effects, "utf8"), "hold");
  configure("direct");
  assert.equal((await call("list_sdks")).isError, false);
});

test("closing a queued HTTP call prevents its SDK side effect", async t => {
  const { root, server, exec, call } = await client(t);
  const first = exec('await sdk.probe.write("hold")');
  const effects = path.join(root, "effects");
  for (let i = 0; i < 500 && !fs.existsSync(effects); i++) await delay(10);
  assert.equal(fs.readFileSync(effects, "utf8"), "hold");
  const controller = new AbortController();
  const closed = new Promise(resolve => server.once("request", (req, res) => {
    res.once("close", resolve);
    req.once("end", () => setImmediate(() => controller.abort()));
  }));
  await assert.rejects(call("exec_verify", 'await sdk.probe.write("late")', 3000, controller.signal), { name: "AbortError" });
  await closed;
  fs.writeFileSync(path.join(root, "release"), "");
  assert.equal((await first).isError, false);
  assert.equal((await exec('await sdk.probe.write("next")')).isError, false);
  assert.equal(fs.readFileSync(effects, "utf8"), "holdnext");
});

test("sandbox timeout drops pending writes", async t => {
  const { root, exec } = await client(t);
  const reply = await exec('await Promise.all([sdk.probe.write("slow"), sdk.probe.write("late")])', 1000);
  assert.equal(reply.structuredContent.timedOut, true);
  assert.match(reply.structuredContent.error, /1000ms/);
  assert.equal(fs.readFileSync(path.join(root, "effects"), "utf8"), "slow");
});
