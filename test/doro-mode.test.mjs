import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createBridgeServer } from "../src/server.mjs";
import { createDoroRunner, MAX_RUN_CODE_TIMEOUT_MS, probeDoro, probeDoroAsync, resolveDoroBinary } from "../src/doro-runner.mjs";
import { checkEnvironmentAsync } from "../src/tunnel.mjs";
import { DEFAULT_DENY_PATTERNS } from "../src/registry.mjs";
import { createFakeDoroBin, readFakeDoroLog } from "./helpers/fake-doro.mjs";

function listenOn(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

async function mcpPost(baseUrl, body, { token = "", headers = {} } = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    body: JSON.stringify(body)
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

test("probeDoro detects cap dialect, preset dialect, and missing binary", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "astra-doro-probe-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const capBin = createFakeDoroBin(path.join(tmp, "cap"), {
    name: "doro-cap",
    dialect: "cap",
    version: "doro 0.2.0-cap"
  });
  const presetBin = createFakeDoroBin(path.join(tmp, "preset"), {
    name: "doro-preset",
    dialect: "preset",
    version: "doro 0.1.0-preset"
  });
  const missingBin = path.join(tmp, "missing", process.platform === "win32" ? "no-doro.exe" : "no-doro");

  const capProbe = probeDoro(capBin, { force: true });
  assert.equal(capProbe.available, true, capProbe.error);
  assert.equal(capProbe.dialect, "cap");
  assert.equal(capProbe.version, "doro 0.2.0-cap");

  const presetProbe = probeDoro(presetBin, { force: true });
  assert.equal(presetProbe.available, true, presetProbe.error);
  assert.equal(presetProbe.dialect, "preset");
  assert.equal(presetProbe.version, "doro 0.1.0-preset");

  const missingProbe = probeDoro(missingBin, { force: true });
  assert.equal(missingProbe.available, false);
  assert.equal(missingProbe.dialect, "unknown");
  assert.ok(missingProbe.error);
});

for (const dialect of ["cap", "preset"]) {
  test(`doro runner (${dialect} dialect): readonly blocked without spawn, managed config invariants, stripped env secrets, lifecycle & cleanup`, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `astra-doro-${dialect}-`));
    const repo = path.join(tmp, "workspace");
    const roRepo = path.join(tmp, "ro-workspace");
    const bridgeRoot = path.join(tmp, "bridge");
    const logFile = path.join(tmp, "fake-doro.jsonl");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(roRepo, { recursive: true });
    fs.mkdirSync(bridgeRoot, { recursive: true });

    const fakeBin = createFakeDoroBin(path.join(tmp, "bin"), {
      name: `fake-doro-${dialect}`,
      dialect,
      logFile
    });

    fs.writeFileSync(
      path.join(bridgeRoot, "projects.json"),
      JSON.stringify(
        {
          app: { root: repo, mode: "direct", deny: ["secrets/**", "*.local"] },
          ro: { root: roRepo, mode: "readonly" }
        },
        null,
        2
      )
    );

    const injectedSecrets = {
      ASTRA_TOKEN: "secret-client-token-test",
      ASTRA_ADMIN_KEY: "secret-admin-key-test",
      ASTRA_JOIN_TOKEN: "secret-join-token-test",
      ASTRA_MCP_PATH_TOKEN: "secret-mcp-path-token-test",
      TUNNEL_TOKEN: "secret-tunnel-token-test"
    };
    const savedEnv = {};
    for (const [k, v] of Object.entries(injectedSecrets)) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }

    const server = createBridgeServer({
      bridgeRoot,
      nodeId: `doro-${dialect}`,
      doroBin: fakeBin,
      authMode: "bearer",
      authToken: "test-tok",
      adminKey: "test-tok"
    });
    await listenOn(server);
    const base = `http://127.0.0.1:${server.address().port}`;
    let closed = false;

    t.after(async () => {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (!closed) {
        closed = true;
        await new Promise((resolve) => server.close(resolve));
      }
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    });

    // 1. readonly project is rejected immediately and never spawns a child process
    const roCall = await mcpPost(
      base,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "run_code", arguments: { project: "ro", code: "return 1;" } }
      },
      { token: "test-tok" }
    );
    assert.equal(roCall.status, 200);
    const roJson = JSON.parse(roCall.text).result;
    assert.equal(roJson.isError, true);
    assert.match(roJson.content[0].text, /run_code is blocked for readonly projects\./);
    assert.equal(readFakeDoroLog(logFile).length, 0);

    // 2. direct project spawns managed worker with strict config outside workspace & stripped secrets
    const r1 = await mcpPost(
      base,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "run_code",
          arguments: {
            project: "app",
            session: "main",
            inputs: { x: 20 },
            code: "session.total = (session.total || 0) + inputs.x; return { total: session.total, configPath, config, leakedSensitiveEnv };"
          }
        }
      },
      { token: "test-tok" }
    );
    assert.equal(r1.status, 200);
    const sc1 = JSON.parse(r1.text).result.structuredContent;
    assert.equal(sc1.ok, true, sc1.error);
    assert.equal(sc1.result.total, 20);
    const pid1 = sc1.pid;

    const configDir = path.join(bridgeRoot, ".doro-configs");
    assert.ok(sc1.result.configPath.startsWith(configDir), `config must live under bridgeRoot/.doro-configs: ${sc1.result.configPath}`);
    assert.ok(!sc1.result.configPath.startsWith(repo), "config must stay outside project workspace");

    const cfg = sc1.result.config;
    assert.deepEqual(cfg.workdirs, [path.resolve(repo)]);
    assert.equal(cfg.confine_workdir, true);
    assert.deepEqual(cfg.archive, { disabled: true });
    assert.equal(Object.hasOwn(cfg, "no_archive"), false);
    for (const pattern of [...DEFAULT_DENY_PATTERNS, "secrets/**", "*.local"]) {
      assert.ok(cfg.guardrails.protected_paths.includes(pattern), `missing protected_paths entry: ${pattern}`);
    }
    if (dialect === "cap") {
      assert.deepEqual(cfg.host_caps, ["fs", "exec"]);
      assert.equal(cfg.presets, undefined);
    } else {
      assert.deepEqual(cfg.presets, ["coding"]);
      assert.equal(cfg.host_caps, undefined);
    }

    // All sensitive Astra/Tunnel env vars stripped from child process
    assert.deepEqual(sc1.result.leakedSensitiveEnv, {});

    // 3. Same project reuses persistent worker (same pid, persistent session)
    const r2 = await mcpPost(
      base,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "run_code",
          arguments: {
            project: "app",
            session: "main",
            inputs: { x: 22 },
            code: "session.total = (session.total || 0) + inputs.x; return { total: session.total };"
          }
        }
      },
      { token: "test-tok" }
    );
    const sc2 = JSON.parse(r2.text).result.structuredContent;
    assert.equal(sc2.ok, true);
    assert.equal(sc2.pid, pid1);
    assert.equal(sc2.result.total, 42);

    const doroStatus1 = await fetch(`${base}/api/doro/status`, {
      headers: { "X-Astra-Admin": "test-tok" }
    }).then((r) => r.json());
    assert.equal(doroStatus1.ok, true);
    assert.equal(doroStatus1.probe.available, true);
    assert.equal(doroStatus1.probe.dialect, dialect);
    assert.equal(doroStatus1.workers.length, 1);
    assert.equal(doroStatus1.workers[0].project, "app");
    assert.equal(doroStatus1.workers[0].calls, 2);

    // 4. Changing project deny changes configHash and automatically rebuilds worker
    const updateRes = await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Astra-Admin": "test-tok" },
      body: JSON.stringify({ project: "app", intent: "update", deny: ["secrets/**", "*.local", "private.key"] })
    });
    assert.equal(updateRes.status, 200);

    const r3 = await mcpPost(
      base,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "run_code",
          arguments: { project: "app", code: "return { protectedPaths: config.guardrails.protected_paths };" }
        }
      },
      { token: "test-tok" }
    );
    const sc3 = JSON.parse(r3.text).result.structuredContent;
    assert.equal(sc3.ok, true);
    assert.notEqual(sc3.pid, pid1);
    assert.ok(sc3.result.protectedPaths.includes("private.key"));
    const pid2 = sc3.pid;

    // 5. POST /api/doro/reset resets single project and all workers
    const resetOne = await fetch(`${base}/api/doro/reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Astra-Admin": "test-tok" },
      body: JSON.stringify({ project: "app" })
    }).then((r) => r.json());
    assert.equal(resetOne.ok, true);
    assert.equal(resetOne.resetCount, 1);
    assert.deepEqual(resetOne.workers, []);

    const r4 = await mcpPost(
      base,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "run_code", arguments: { project: "app", code: "return 'restarted';" } }
      },
      { token: "test-tok" }
    );
    const sc4 = JSON.parse(r4.text).result.structuredContent;
    assert.equal(sc4.ok, true);
    assert.notEqual(sc4.pid, pid2);
    const pid3 = sc4.pid;

    const resetAll = await fetch(`${base}/api/doro/reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Astra-Admin": "test-tok" },
      body: JSON.stringify({})
    }).then((r) => r.json());
    assert.equal(resetAll.ok, true);
    assert.equal(resetAll.resetCount, 1);
    assert.deepEqual(resetAll.workers, []);

    // 6. Worker crash self-heals automatically on next call
    const rPreCrash = await mcpPost(
      base,
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "run_code", arguments: { project: "app", code: "return 'before-crash';" } }
      },
      { token: "test-tok" }
    );
    const pidBeforeCrash = JSON.parse(rPreCrash.text).result.structuredContent.pid;
    assert.notEqual(pidBeforeCrash, pid3);

    const crashed = await mcpPost(
      base,
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "run_code", arguments: { project: "app", code: "crash();" } }
      },
      { token: "test-tok" }
    );
    assert.equal(JSON.parse(crashed.text).result.isError, true);

    const healed = await mcpPost(
      base,
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "run_code", arguments: { project: "app", code: "return 'healed';" } }
      },
      { token: "test-tok" }
    );
    const healedSc = JSON.parse(healed.text).result.structuredContent;
    assert.equal(healedSc.ok, true);
    assert.equal(healedSc.result, "healed");
    assert.notEqual(healedSc.pid, pidBeforeCrash);

    // 7. server.close() shuts down worker processes and removes .doro-configs/
    assert.equal(fs.existsSync(configDir), true);
    closed = true;
    await new Promise((resolve) => server.close(resolve));
    assert.equal(fs.existsSync(configDir), false);
    assert.deepEqual(server.doro.getStatus().workers, []);
  });
}

test("MCP SDK StreamableHTTPServerTransport fallback and Modern 2026-07-28 RPC path work end-to-end", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "astra-sdk-fallback-"));
  const bridgeRoot = path.join(tmp, "bridge");
  fs.mkdirSync(bridgeRoot, { recursive: true });
  fs.writeFileSync(path.join(bridgeRoot, "projects.json"), "{}");

  const server = createBridgeServer({
    bridgeRoot,
    nodeId: "sdk-fallback",
    authMode: "bearer",
    authToken: "fb-tok"
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. JSON-RPC batch request falls through classic handler to StreamableHTTPServerTransport
  const batchRes = await mcpPost(
    base,
    [
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }
    ],
    {
      token: "fb-tok",
      headers: { Accept: "application/json, text/event-stream" }
    }
  );
  assert.equal(batchRes.status, 200, batchRes.text);
  const batchJson = JSON.parse(batchRes.text);
  assert.equal(Array.isArray(batchJson), true);
  assert.equal(batchJson.length, 2);
  const pingItem = batchJson.find((item) => item.id === 1);
  const listItem = batchJson.find((item) => item.id === 2);
  assert.deepEqual(pingItem.result, {});
  assert.deepEqual(
    listItem.result.tools.map((tool) => tool.name),
    ["list_projects", "run_code"]
  );

  // 2. Accept: text/event-stream only bypasses classic fast-path and hits SDK StreamableHTTPServerTransport
  const sseOnlyRes = await mcpPost(
    base,
    { jsonrpc: "2.0", id: 3, method: "ping" },
    {
      token: "fb-tok",
      headers: { Accept: "text/event-stream" }
    }
  );
  assert.equal(sseOnlyRes.status, 406);
  assert.match(sseOnlyRes.text, /Not Acceptable/i);

  // 3. Modern 2026-07-28 server/discover & tools/list
  const discoverRes = await mcpPost(
    base,
    {
      jsonrpc: "2.0",
      id: 4,
      method: "server/discover",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {}
        }
      }
    },
    {
      token: "fb-tok",
      headers: {
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "server/discover"
      }
    }
  );
  assert.equal(discoverRes.status, 200, discoverRes.text);
  const discoverJson = JSON.parse(discoverRes.text);
  assert.equal(discoverJson.result.resultType, "complete");
  assert.ok(discoverJson.result.supportedVersions.includes("2026-07-28"));
});

test("real local doro integration: session persistence, inputs, workspace read, .env & workdir escape guardrails, clean shutdown", async (t) => {
  const detectedBin = resolveDoroBinary();
  const probe = probeDoro(detectedBin, { force: true });
  if (!probe.available) {
    t.skip(`local doro binary not available (${probe.error || detectedBin})`);
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "astra-real-doro-int-"));
  const repo = path.join(tmp, "repo");
  const bridgeRoot = path.join(tmp, "bridge");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(bridgeRoot, { recursive: true });
  fs.writeFileSync(path.join(repo, "note.txt"), "hello-doro-workspace\n", "utf8");
  fs.writeFileSync(path.join(repo, ".env"), "SECRET_VAL=do-not-leak\n", "utf8");
  fs.writeFileSync(path.join(tmp, "outside.txt"), "outside-workspace-secret\n", "utf8");
  fs.writeFileSync(path.join(bridgeRoot, "projects.json"), JSON.stringify({ demo: { root: repo, mode: "direct" } }));

  const server = createBridgeServer({
    bridgeRoot,
    nodeId: "real-doro",
    doroBin: probe.bin,
    authMode: "bearer",
    authToken: "real-tok"
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  let closed = false;

  t.after(async () => {
    if (!closed) {
      closed = true;
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  const run = async (id, args) => {
    const res = await mcpPost(
      base,
      { jsonrpc: "2.0", id, method: "tools/call", params: { name: "run_code", arguments: { project: "demo", ...args } } },
      { token: "real-tok" }
    );
    assert.equal(res.status, 200);
    return JSON.parse(res.text).result;
  };

  // Turn 1: inputs + workspace read + set cross-turn global variable in named session
  const t1 = await run(1, {
    session: "persisted",
    inputs: { seed: 21 },
    code: 'const fs = require("fs"); globalThis.counter = inputs.seed * 2; const f = await fs.read("note.txt"); return { counter: globalThis.counter, text: f.content.trim() };'
  });
  assert.equal(t1.isError, false, t1.content[0].text);
  assert.deepEqual(t1.structuredContent.result, { counter: 42, text: "hello-doro-workspace" });

  // Turn 2: cross-turn variable persistence in same session
  const t2 = await run(2, {
    session: "persisted",
    code: "globalThis.counter += 1; return { counter: globalThis.counter };"
  });
  assert.equal(t2.isError, false, t2.content[0].text);
  assert.deepEqual(t2.structuredContent.result, { counter: 43 });

  // Turn 3: .env blocked by protected_paths guardrail
  const tEnv = await run(3, {
    session: "persisted",
    code: 'const fs = require("fs"); return await fs.read(".env");'
  });
  assert.equal(tEnv.isError, true);
  assert.equal(tEnv.content[0].text.includes("do-not-leak"), false);
  assert.match(tEnv.content[0].text, /protected-path|guardrail|denied/i);

  // Turn 4: workspace escape blocked by confine_workdir
  const tEscape = await run(4, {
    session: "persisted",
    code: 'const fs = require("fs"); return await fs.read("../outside.txt");'
  });
  assert.equal(tEscape.isError, true);
  assert.equal(tEscape.content[0].text.includes("outside-workspace-secret"), false);
  assert.match(tEscape.content[0].text, /confine-workdir|escapes|guardrail|denied/i);

  // Clean shutdown: no lingering workers or .doro-configs/
  const configDir = path.join(bridgeRoot, ".doro-configs");
  assert.equal(fs.existsSync(configDir), true);
  closed = true;
  await new Promise((resolve) => server.close(resolve));
  assert.equal(fs.existsSync(configDir), false);
  assert.deepEqual(server.doro.getStatus().workers, []);
});

test("doro runner R1 hardening: timeout_ms clamping, async probe deduplication, and unique config instance nonces", async (t) => {
  assert.equal(MAX_RUN_CODE_TIMEOUT_MS, 600_000);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "astra-doro-r1-"));
  const repo = path.join(tmp, "workspace");
  const bridgeRoot = path.join(tmp, "bridge");
  const logFile = path.join(tmp, "fake-doro.jsonl");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(bridgeRoot, { recursive: true });

  const fakeBin = createFakeDoroBin(path.join(tmp, "bin"), {
    name: "fake-doro-r1",
    dialect: "cap",
    version: "doro 0.9.0-async",
    logFile
  });
  const missingBin = path.join(tmp, "bin", process.platform === "win32" ? "missing-doro.exe" : "missing-doro");

  let runner = null;
  t.after(async () => {
    if (runner) await runner.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  // 1. probeDoroAsync deduplicates concurrent in-flight probes for the same binary path
  const concurrentProbes = await Promise.all([
    probeDoroAsync(fakeBin),
    probeDoroAsync(fakeBin),
    probeDoroAsync(fakeBin),
    probeDoroAsync(fakeBin),
    probeDoroAsync(fakeBin)
  ]);
  for (const res of concurrentProbes) {
    assert.equal(res.available, true, res.error);
    assert.equal(res.dialect, "cap");
    assert.equal(res.version, "doro 0.9.0-async");
  }
  const versionProbeCount = readFakeDoroLog(logFile).filter((e) => e.event === "probe-version").length;
  assert.equal(versionProbeCount, 1, `expected 1 deduplicated probe spawn, got ${versionProbeCount}`);

  const missingAsync = await probeDoroAsync(missingBin, { force: true });
  assert.equal(missingAsync.available, false);

  const envAsync = await checkEnvironmentAsync({ doroBin: fakeBin });
  assert.equal(envAsync.doro.available, true);
  assert.equal(envAsync.doro.dialect, "cap");

  // 2. timeout_ms clamping (86400000 -> 600000, 0 -> default <= 600000, 200 -> 1000) & unique config nonces
  runner = createDoroRunner({
    bridgeRoot,
    doroBin: fakeBin,
    getSettings: () => ({ doro: { timeoutMs: 45_000 } })
  });

  const statusAsync = await runner.getStatusAsync();
  assert.equal(statusAsync.probe.available, true);
  assert.deepEqual(statusAsync.workers, []);

  const cfg = { id: "app", root: repo, mode: "direct", deny: [] };
  const rHuge = await runner.runCode(cfg, { code: "return { configPath };", timeout_ms: 86_400_000 });
  assert.equal(rHuge.ok, true);
  const rZero = await runner.runCode(cfg, { code: 'return "zero";', timeout_ms: 0 });
  assert.equal(rZero.ok, true);
  const rTiny = await runner.runCode(cfg, { code: 'return "tiny";', timeout_ms: 200 });
  assert.equal(rTiny.ok, true);

  const callEvents = readFakeDoroLog(logFile).filter((e) => e.event === "call");
  assert.deepEqual(
    callEvents.slice(-3).map((e) => e.timeout_ms),
    [600_000, 45_000, 1_000]
  );

  const configPath1 = rHuge.result.configPath;
  assert.match(path.basename(configPath1), /^app-[0-9a-f]{16}-[0-9a-f]{12}\.json$/);
  assert.equal(fs.existsSync(configPath1), true);

  // Resetting and respawning the same project creates a distinct config filename so old cleanup never deletes active config
  const resetRes = await runner.reset("app");
  assert.equal(resetRes.resetCount, 1);
  assert.equal(fs.existsSync(configPath1), false);

  const rAfterReset = await runner.runCode(cfg, { code: "return { configPath };" });
  assert.equal(rAfterReset.ok, true);
  const configPath2 = rAfterReset.result.configPath;
  assert.match(path.basename(configPath2), /^app-[0-9a-f]{16}-[0-9a-f]{12}\.json$/);
  assert.notEqual(configPath2, configPath1);
  assert.equal(fs.existsSync(configPath2), true);
});
