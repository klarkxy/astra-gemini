import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createTunnelManager } from "../src/tunnel.mjs";

const root = path.resolve(import.meta.dirname, "..");

test("missing cloudflared reports a repair action before quick or named startup", (t) => {
  const previous = process.env.ASTRA_CLOUDFLARED;
  t.after(() => {
    if (previous === undefined) delete process.env.ASTRA_CLOUDFLARED;
    else process.env.ASTRA_CLOUDFLARED = previous;
  });
  process.env.ASTRA_CLOUDFLARED = path.join(root, "test", "missing-cloudflared.exe");
  for (const mode of ["quick", "named"]) {
    const manager = createTunnelManager(3939, () => ({ mode, token: "fixture" }));
    const result = manager.start();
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
