import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { createBridgeServer } from "../src/server.mjs";
import { createTunnelManager } from "../src/tunnel.mjs";

const root = path.resolve(import.meta.dirname, "..");

test("missing cloudflared reports a repair action before quick or named startup", async (t) => {
  const previous = process.env.ASTRA_CLOUDFLARED;
  t.after(() => {
    if (previous === undefined) delete process.env.ASTRA_CLOUDFLARED;
    else process.env.ASTRA_CLOUDFLARED = previous;
  });
  process.env.ASTRA_CLOUDFLARED = path.join(root, "test", "missing-cloudflared.exe");
  for (const mode of ["quick", "named"]) {
    const manager = createTunnelManager(3939, () => ({ mode, token: "fixture" }));
    const result = await manager.start();
    assert.equal(result.ok, false);
    assert.equal(manager.status().running, false);
    assert.match(result.error, /cloudflared.*修复/);
    assert.equal(manager.status().lastError, result.error);
  }
});

test("Windows runtime selects bundled Node without PATH, preserves data mode and rejects invalid workers", {
  skip: process.platform !== "win32"
}, (t) => {
  const dir = fs.mkdtempSync(path.join(root, "astra 便携-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "runtime");
  const exe = path.join(bin, "node.exe");
  const shell = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  function run(mode = "", search = "", options = "") {
    const env = { ...process.env, ASTRA_MODE: mode, ASTRA_TEST_ROOT: dir, NODE_OPTIONS: options };
    for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
    env.Path = search;
    return spawnSync(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
      `$ErrorActionPreference = 'Stop'
      [Console]::OutputEncoding = [Text.Encoding]::UTF8
      . ./packaging/windows/runtime.ps1
      try {
        $NodeExe = Initialize-AstraRuntime $env:ASTRA_TEST_ROOT
        @($NodeExe, $env:ASTRA_MODE, (Get-Command node.exe).Source, $env:ASTRA_CLOUDFLARED, (Test-AstraGit)) | ConvertTo-Json -Compress
      } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`
    ], { cwd: root, encoding: "utf8", env, timeout: 15000 });
  }
  const source = run("", path.dirname(process.execPath));
  assert.equal(source.status, 0, source.stderr);
  assert.equal(JSON.parse(source.stdout)[1], "source");
  assert.match(run("source").stderr, /node.exe/);
  fs.mkdirSync(bin);
  assert.match(run("installed", path.dirname(process.execPath)).stderr, /node.exe/);
  fs.copyFileSync(process.execPath, exe);
  for (const mode of ["", "installed"]) {
    const result = run(mode);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [exe, mode || "portable", exe, path.join(bin, "cloudflared.exe"), false]);
  }
  // Two PATH entries can both provide git.exe. Stand in for --version with Node.
  fs.copyFileSync(exe, path.join(dir, "git.exe"));
  fs.copyFileSync(exe, path.join(bin, "git.exe"));
  const withGit = run("portable", dir);
  assert.equal(withGit.status, 0, withGit.stderr);
  assert.equal(JSON.parse(withGit.stdout)[4], true);
  const preload = path.join(dir, "simulate.cjs");
  for (const script of ["Object.defineProperty(process.versions, 'node', {value:'24.0.0'})",
    "Object.defineProperty(process, 'allowedNodeEnvironmentFlags', {value:new Set()})", "process.exit(7)"]) {
    fs.writeFileSync(preload, script);
    const result = run("portable", "", '--require="' + preload + '"');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Node.js >= 25.*--allow-net/);
  }
});

test("hung cloudflared check keeps health responsive, joins starts and cancels on stop", async t => {
  const dir = fs.mkdtempSync(path.join(root, ".tunnel-check-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.ASTRA_CLOUDFLARED;
  process.env.ASTRA_CLOUDFLARED = path.join(dir, "isolated-cloudflared");
  t.after(() => {
    if (previous === undefined) delete process.env.ASTRA_CLOUDFLARED;
    else process.env.ASTRA_CLOUDFLARED = previous;
  });
  const checks = [];
  const server = createBridgeServer({ bridgeRoot: dir, authMode: "none", tunnelDeps: {
    execFileFn(file, args, options, callback) {
      assert.deepEqual(args, ["--version"]);
      const proc = execFile(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], options, callback);
      checks.push(proc);
      return proc;
    }
  } });
  t.after(() => server.close());
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const post = action => fetch(base + "/api/tunnel/" + action, { method: "POST" }).then(r => r.json());
  const waitForCheck = async count => {
    for (let i = 0; i < 100 && checks.length < count; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(checks.length, count);
  };
  const first = post("start");
  await waitForCheck(1);
  const second = post("start");
  const health = await fetch(base + "/health", { signal: AbortSignal.timeout(1500) });
  assert.equal((await health.json()).ok, true);
  assert.equal(checks[0].exitCode, null);
  const results = await Promise.all([first, second]);
  assert.equal(checks.length, 1);
  for (const result of results) {
    assert.equal(result.running, false);
    assert.match(result.error, /超时/);
  }
  assert.ok(checks[0].killed);
  const retry = post("start");
  await waitForCheck(2);
  assert.equal((await post("stop")).running, false);
  assert.match((await retry).error, /取消/);
  assert.ok(checks[1].killed);
});
