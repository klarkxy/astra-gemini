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
  const runtime = fs.readFileSync("packaging/windows/runtime.ps1", "utf8");
  const fixture = path.join(dir, "runtime.ps1");
  fs.writeFileSync(fixture, runtime);
  function run(mode = "", search = "", options = "") {
    const env = { ...process.env, ASTRA_MODE: mode, ASTRA_TEST_ROOT: dir, NODE_OPTIONS: options };
    for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
    env.Path = search;
    return spawnSync(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
      `$ErrorActionPreference = 'Stop'
      [Console]::OutputEncoding = [Text.Encoding]::UTF8
      . (Join-Path $env:ASTRA_TEST_ROOT 'runtime.ps1')
      $before = $env:NODE_OPTIONS
      try {
        $NodeExe = Initialize-AstraRuntime $env:ASTRA_TEST_ROOT
        if ($before -cne $env:NODE_OPTIONS) { throw 'parent options changed' }
        @($NodeExe, $env:ASTRA_MODE, (Get-Command node.exe).Source, $env:ASTRA_CLOUDFLARED, (Test-AstraGit)) | ConvertTo-Json -Compress
      } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`
    ], { cwd: root, encoding: "utf8", env, timeout: 15000 });
  }
  const source = run("", path.dirname(process.execPath));
  assert.equal(source.status, 0, source.stderr);
  assert.equal(JSON.parse(source.stdout)[1], "source");
  assert.equal(JSON.parse(run("Source", path.dirname(process.execPath)).stdout)[1], "source");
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
  for (const options of ["--allow-net", "--invalid-user-option"]) {
    const result = run("portable", "", options);
    assert.equal(result.status, 0, result.stderr);
  }
  // Inject failures into the isolated probe itself, independent of inherited NODE_OPTIONS.
  for (const script of ["Object.defineProperty(process.versions, 'node', {value:'24.0.0'})",
    "Object.defineProperty(process, 'allowedNodeEnvironmentFlags', {value:new Set()})", "console.error('fixture diagnostic'); process.exit(7)"]) {
    fs.writeFileSync(fixture, runtime.replace('$check = "', () => '$check = "' + script + '; '));
    const result = run("portable");
    assert.equal(result.status, 1);
    if (script.includes('exit(7)')) assert.match(result.stderr, /exit 7.*fixture diagnostic/);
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
  const post = (action, body) => fetch(base + "/api/tunnel/" + action, { method: "POST", body: JSON.stringify(body) }).then(r => r.json());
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

  assert.ok((await post("config", { mode: "named", token: "fixture-a", publicUrl: "https://old.invalid" })).ok);
  const stale = post("start");
  await waitForCheck(3);
  assert.ok((await post("config", { mode: "quick", token: "fixture-b", publicUrl: "" })).ok);
  const fresh = post("start");
  await waitForCheck(4);
  const result = await stale;
  assert.equal(result.ok, false);
  assert.match(result.error, /配置.*重试/);
  assert.ok(checks[2].killed);
  await post("stop");
  assert.match((await fresh).error, /取消/);
});

test("late version callbacks cannot publish a superseded tunnel", async () => {
  const config = { mode: "named", token: "fixture-a", publicUrl: "https://old.invalid" };
  const probes = [];
  const launches = [];
  const manager = createTunnelManager(3939, () => config, {
    execFileFn(file, args, options, done) { probes.push(done); },
    spawnFn(file, args, options) {
      launches.push({ quick: args.includes("--url"), named: Boolean(options.env?.TUNNEL_TOKEN) });
      return { on() {}, kill() {} };
    },
    fetchFn: null
  });
  try {
    const old = [manager.start(), manager.start()];
    assert.equal(probes.length, 1);
    Object.assign(config, { mode: "quick", token: "fixture-b", publicUrl: "" });
    probes[0](null);
    for (const result of await Promise.all(old)) assert.match(result.error, /配置.*重试/);
    assert.equal(manager.status().publicUrl, null);
    assert.deepEqual(launches, []);
    const superseded = [manager.start(), manager.start()];
    manager.invalidateConfig();
    const retry = manager.start();
    probes[1](null);
    for (const result of await Promise.all(superseded)) assert.match(result.error, /配置.*重试/);
    const joined = manager.start();
    assert.equal(probes.length, 3);
    assert.deepEqual(launches, []);
    probes[2](null);
    for (const result of await Promise.all([retry, joined])) assert.equal(result.ok, true);
    assert.deepEqual(launches, [{ quick: true, named: false }]);
  } finally { manager.stop(); }
});

test("hung Git returns unavailable within two seconds and leaves no probe process", {
  skip: process.platform !== "win32"
}, t => {
  const dir = fs.mkdtempSync(path.join(root, ".git-probe-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const pidFile = path.join(dir, "pid");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `
    $ErrorActionPreference = 'Stop'
    . ./packaging/windows/runtime.ps1
    Add-Type -OutputAssembly (Join-Path $env:TEST_BIN 'git.exe') -OutputType ConsoleApplication -TypeDefinition @'
using System;
public class GitProbe {
  public static void Main(string[] args) {
    if (args.Length != 1 || args[0] != "--version") Environment.Exit(2);
    System.IO.File.WriteAllText(Environment.GetEnvironmentVariable("TEST_PID"), System.Diagnostics.Process.GetCurrentProcess().Id.ToString());
    System.Threading.Thread.Sleep(4000);
  }
}
'@
    $env:Path = $env:TEST_BIN
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $available = Test-AstraGit
    $elapsed = $watch.ElapsedMilliseconds
    $probe = [int][IO.File]::ReadAllText($env:TEST_PID)
    $alive = [bool](Get-Process -Id $probe -ErrorAction SilentlyContinue)
    @($available, $elapsed, $alive) | ConvertTo-Json -Compress
  `], { cwd: root, env: { ...process.env, TEST_BIN: dir, TEST_PID: pidFile }, encoding: "utf8", timeout: 20000 });
  assert.equal(result.status, 0, result.stderr);
  const [available, elapsed, alive] = JSON.parse(result.stdout);
  assert.ok(elapsed < 2000, `Git probe took ${elapsed}ms`);
  assert.equal(available, false);
  assert.equal(alive, false);
  assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0), { code: "ESRCH" });
});
